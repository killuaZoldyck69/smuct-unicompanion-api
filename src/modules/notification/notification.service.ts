import { appCache } from "../../lib/cache";
import { sendPushNotifications } from "../../services/push-notification.service";
import {
  ALL_USERS_BATCH_SIZE,
  buildNotificationPushBatches,
  chunkNotificationItems,
  courseContextCacheKey,
  CourseHubContext,
  deduplicateRecipientNotifications,
  extractCourseHubIdFromRoute,
  HUB_NOTIFICATION_TYPES,
  MAX_HUB_NOTIFICATION_RECIPIENTS,
  MAX_PUSH_TOKENS_PER_USER,
  normalizeNotificationPagination,
  NOTIFICATION_LIMITS,
  NOTIFICATION_WRITE_BATCH_SIZE,
  NotificationPayload,
  PublicNotificationItem,
  RecipientNotification,
  UUID_PATTERN,
  withCourseHubContext,
} from "./notification.domain";
import * as notificationRepository from "./notification.repository";

export type { NotificationPayload, RecipientNotification };
export {
  MAX_HUB_NOTIFICATION_RECIPIENTS,
  MAX_PUSH_TOKENS_PER_USER,
  NOTIFICATION_LIMITS,
  UUID_PATTERN,
};

type CachedCourseHubContext = {
  found: boolean;
  ctx: CourseHubContext | null;
};

const logNotificationError = (event: string, error: unknown): void => {
  console.error(
    JSON.stringify({
      level: "error",
      event,
      errorType: error instanceof Error ? error.name : "UnknownError",
    }),
  );
};

const cacheCourseHubContext = (
  hubId: string,
  ctx: CourseHubContext | null,
): void => {
  const ttl = ctx
    ? NOTIFICATION_LIMITS.courseContextCacheTtlSeconds
    : NOTIFICATION_LIMITS.courseContextMissingTtlSeconds;
  appCache.set<CachedCourseHubContext>(
    courseContextCacheKey(hubId),
    { found: Boolean(ctx), ctx },
    ttl,
  );
};

const findCourseHubContext = async (
  hubId: string,
): Promise<CourseHubContext | null> => {
  if (!UUID_PATTERN.test(hubId)) return null;
  const key = courseContextCacheKey(hubId);

  const cached = appCache.get<CachedCourseHubContext>(key);
  if (cached) return cached.ctx;

  const entry = await appCache.getOrSet<CachedCourseHubContext>(
    key,
    async () => {
      const hub = await notificationRepository.findCourseHubContextById(hubId);
      return { found: Boolean(hub), ctx: hub };
    },
    NOTIFICATION_LIMITS.courseContextCacheTtlSeconds,
  );

  if (!entry.found) {
    cacheCourseHubContext(hubId, null);
  }
  return entry.ctx;
};

export const createNotificationsForRecipients = async (
  notifications: RecipientNotification[],
): Promise<boolean> => {
  const uniqueNotifications = deduplicateRecipientNotifications(notifications);
  if (!uniqueNotifications.length) return true;

  const insertedNotifications: notificationRepository.InsertedNotificationPushRow[] =
    [];

  try {
    for (const chunk of chunkNotificationItems(
      uniqueNotifications,
      NOTIFICATION_WRITE_BATCH_SIZE,
    )) {
      const inserted =
        await notificationRepository.insertNotificationsBatch(chunk);
      insertedNotifications.push(...inserted);
    }
  } catch (error) {
    // Notifications must not turn a successful feature action into an API error.
    logNotificationError("notifications.create_failed", error);
    return false;
  }

  if (!insertedNotifications.length) return true;

  try {
    for (const batch of buildNotificationPushBatches(insertedNotifications)) {
      sendPushNotifications({
        userIds: batch.userIds,
        title: batch.title,
        body: batch.body,
        route: batch.route,
        data: {
          type: batch.type,
          ...(batch.notificationId
            ? { notificationId: batch.notificationId }
            : {}),
        },
      });
    }
  } catch (error) {
    logNotificationError("notifications.push_trigger_failed", error);
  }

  return true;
};

export const createNotifications = (
  userIds: string[],
  payload: NotificationPayload,
): Promise<boolean> =>
  createNotificationsForRecipients(
    userIds.map((userId) => ({ userId, ...payload })),
  );

export const createNotificationsForAllUsers = async (
  payload: NotificationPayload,
  excludedUserIds: string[] = [],
): Promise<void> => {
  try {
    let cursorId: string | undefined;

    while (true) {
      const recipients =
        await notificationRepository.findActiveEligibleUserIdsBatch(
          excludedUserIds,
          ALL_USERS_BATCH_SIZE,
          cursorId,
        );

      if (!recipients.length) break;

      await createNotifications(
        recipients.map(({ id }) => id),
        payload,
      );

      if (recipients.length < ALL_USERS_BATCH_SIZE) break;
      cursorId = recipients[recipients.length - 1]?.id;
    }
  } catch (error) {
    logNotificationError("notifications.all_recipients_failed", error);
  }
};

export const createCourseNotificationsForRecipients = async (
  hubId: string,
  notifications: RecipientNotification[],
): Promise<void> => {
  try {
    const course = await findCourseHubContext(hubId);
    await createNotificationsForRecipients(
      notifications.map((notification) =>
        withCourseHubContext(notification, course),
      ),
    );
  } catch (error) {
    logNotificationError("notifications.course_context_failed", error);
    await createNotificationsForRecipients(notifications);
  }
};

export const createHubNotifications = async (
  hubId: string,
  actorId: string,
  payload: Omit<NotificationPayload, "dedupeKey"> & { dedupeKey: string },
  recipientRoles?: Array<"TEACHER" | "CR" | "STUDENT">,
): Promise<void> => {
  try {
    const [members, course] = await Promise.all([
      notificationRepository.findActiveEligibleHubMemberUserIds(
        hubId,
        actorId,
        recipientRoles,
        MAX_HUB_NOTIFICATION_RECIPIENTS,
      ),
      findCourseHubContext(hubId).catch((error: unknown) => {
        logNotificationError("notifications.course_context_failed", error);
        return null;
      }),
    ]);

    if (members.length === MAX_HUB_NOTIFICATION_RECIPIENTS) {
      console.warn(
        JSON.stringify({
          level: "warn",
          event: "notifications.hub_recipients_capped",
          hubId,
          cap: MAX_HUB_NOTIFICATION_RECIPIENTS,
        }),
      );
    }

    await createNotificationsForRecipients(
      members.map((member) =>
        withCourseHubContext({ ...payload, userId: member.userId }, course),
      ),
    );
  } catch (error) {
    logNotificationError("notifications.hub_recipients_failed", error);
  }
};

const attachCourseHubContext = async <
  T extends Pick<PublicNotificationItem, "type" | "route" | "title" | "body">,
>(
  notifications: T[],
): Promise<T[]> => {
  const hubIds = [
    ...new Set(
      notifications
        .filter((notification) =>
          HUB_NOTIFICATION_TYPES.has(notification.type),
        )
        .map((notification) => extractCourseHubIdFromRoute(notification.route))
        .filter((hubId): hubId is string => hubId !== null),
    ),
  ];
  if (!hubIds.length) return notifications;

  try {
    const hubsById = new Map<string, CourseHubContext | null>();
    const missingHubIds: string[] = [];

    for (const hubId of hubIds) {
      const cached = appCache.get<CachedCourseHubContext>(
        courseContextCacheKey(hubId),
      );
      if (cached) {
        hubsById.set(hubId, cached.ctx);
      } else {
        missingHubIds.push(hubId);
      }
    }

    if (missingHubIds.length > 0) {
      const hubs =
        await notificationRepository.findCourseHubContextsByIds(missingHubIds);
      const foundIds = new Set<string>();
      for (const hub of hubs) {
        const ctx: CourseHubContext = {
          courseCode: hub.courseCode,
          courseName: hub.courseName,
        };
        foundIds.add(hub.id);
        hubsById.set(hub.id, ctx);
        cacheCourseHubContext(hub.id, ctx);
      }
      for (const missingHubId of missingHubIds) {
        if (!foundIds.has(missingHubId)) {
          hubsById.set(missingHubId, null);
          cacheCourseHubContext(missingHubId, null);
        }
      }
    }

    return notifications.map((notification) => {
      const hubId = extractCourseHubIdFromRoute(notification.route);
      return hubId
        ? withCourseHubContext(notification, hubsById.get(hubId) ?? null)
        : notification;
    });
  } catch (error) {
    logNotificationError("notifications.course_context_failed", error);
    return notifications;
  }
};

export const getNotifications = async (
  userId: string,
  page?: number,
  limit?: number,
) => {
  const normalized = normalizeNotificationPagination(page, limit);
  const { items, total, unreadCount } =
    await notificationRepository.findUserNotificationsPage(
      userId,
      normalized.skip,
      normalized.limit,
      normalized.page,
    );
  const itemsWithCourseContext = await attachCourseHubContext(items);

  return {
    items: itemsWithCourseContext,
    pagination: {
      page: normalized.page,
      limit: normalized.limit,
      total,
      totalPages: Math.ceil(total / normalized.limit),
      hasMore: normalized.skip + items.length < total,
    },
    unreadCount,
  };
};

export const getUnreadNotificationCount = (userId: string): Promise<number> =>
  notificationRepository.countUnreadNotifications(userId);

export const markNotificationRead = (
  userId: string,
  id: string,
): Promise<PublicNotificationItem | null> =>
  notificationRepository.markNotificationReadById(userId, id);

export const markAllNotificationsRead = (userId: string): Promise<number> =>
  notificationRepository.markAllNotificationsReadForUser(userId);

export const registerPushToken = (
  userId: string,
  token: string,
  platform = "android",
) =>
  notificationRepository.upsertAndPrunePushToken(
    userId,
    token,
    platform,
    MAX_PUSH_TOKENS_PER_USER,
  );

export const unregisterPushToken = (userId: string, token?: string) =>
  notificationRepository.deletePushTokensForUser(userId, token);
