import { prisma } from "../../lib/prisma";
import { appCache } from "../../lib/cache";
import { sendPushNotifications } from "../../services/push-notification.service";

export type NotificationPayload = {
  type: string;
  title: string;
  body: string;
  route: string;
  dedupeKey: string;
};

export type RecipientNotification = NotificationPayload & { userId: string };
type CourseHubContext = { courseCode: string; courseName: string };

export const MAX_HUB_NOTIFICATION_RECIPIENTS = 500;
export const MAX_PUSH_TOKENS_PER_USER = 10;
export const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const ALL_USERS_BATCH_SIZE = 500;
const COURSE_CONTEXT_CACHE_TTL_SECONDS = 300;
const courseContextCacheKey = (hubId: string) => `hub:${hubId}:notif-ctx`;

const withCourseHubContext = <T extends { title: string; body: string }>(
  notification: T,
  course: CourseHubContext | null,
): T => {
  if (!course) return notification;

  const courseCode = course.courseCode.trim();
  const courseName = course.courseName.trim();
  const courseLabel = [courseCode, courseName].filter(Boolean).join(" - ");
  if (!courseLabel) return notification;

  return {
    ...notification,
    title:
      courseCode && !notification.title.includes(courseCode)
        ? `${notification.title} (${courseCode})`
        : notification.title,
    body: notification.body.startsWith(courseLabel)
      ? notification.body
      : `${courseLabel}: ${notification.body}`,
  } as T;
};

const findCourseHubContext = async (
  hubId: string,
): Promise<CourseHubContext | null> => {
  if (!UUID_PATTERN.test(hubId)) return null;
  const cached = appCache.get<CourseHubContext>(courseContextCacheKey(hubId));
  if (cached) return cached;

  const hub = await prisma.courseHub.findUnique({
    where: { id: hubId },
    select: { courseCode: true, courseName: true },
  });
  if (hub) {
    appCache.set(courseContextCacheKey(hubId), hub, COURSE_CONTEXT_CACHE_TTL_SECONDS);
  }
  return hub;
};

export const createNotificationsForRecipients = async (
  notifications: RecipientNotification[],
): Promise<boolean> => {
  const notificationsByRecipientAndKey = new Map<string, RecipientNotification>();
  for (const notification of notifications) {
    if (!notification.userId) continue;
    notificationsByRecipientAndKey.set(
      `${notification.userId}:${notification.dedupeKey}`,
      notification,
    );
  }
  const uniqueNotifications = [...notificationsByRecipientAndKey.values()];
  if (!uniqueNotifications.length) return true;

  let insertedNotifications: Array<{
    userId: string;
    title: string;
    body: string;
    route: string;
  }> = [];

  try {
    insertedNotifications = await prisma.notification.createManyAndReturn({
      data: uniqueNotifications,
      skipDuplicates: true,
      select: {
        userId: true,
        title: true,
        body: true,
        route: true,
      },
    });
  } catch (error) {
    // Notifications must not turn a successful feature action into an API error.
    console.error(
      JSON.stringify({
        level: "error",
        event: "notifications.create_failed",
        errorType: error instanceof Error ? error.name : "UnknownError",
      }),
    );
    return false;
  }

  if (!insertedNotifications.length) return true;

  // Dispatch push notifications to registered devices (non-blocking)
  try {
    const batches = new Map<
      string,
      { userIds: string[]; title: string; body: string; route: string }
    >();

    for (const notif of insertedNotifications) {
      const key = `${notif.title}\u0000${notif.body}\u0000${notif.route}`;
      const existing = batches.get(key);
      if (existing) {
        existing.userIds.push(notif.userId);
      } else {
        batches.set(key, {
          userIds: [notif.userId],
          title: notif.title,
          body: notif.body,
          route: notif.route,
        });
      }
    }

    for (const batch of batches.values()) {
      sendPushNotifications({
        userIds: batch.userIds,
        title: batch.title,
        body: batch.body,
        route: batch.route,
      });
    }
  } catch (error) {
    console.error(
      JSON.stringify({
        level: "error",
        event: "notifications.push_trigger_failed",
        errorType: error instanceof Error ? error.name : "UnknownError",
      }),
    );
  }

  return true;
};

export const createNotifications = async (
  userIds: string[],
  payload: NotificationPayload,
) =>
  createNotificationsForRecipients(
    userIds.map((userId) => ({ userId, ...payload })),
  );

export const createNotificationsForAllUsers = async (
  payload: NotificationPayload,
  excludedUserIds: string[] = [],
) => {
  try {
    let cursorId: string | undefined;

    while (true) {
      const recipients = await prisma.user.findMany({
        where: {
          isRestricted: false,
          emailVerified: true,
          ...(excludedUserIds.length ? { id: { notIn: excludedUserIds } } : {}),
        },
        select: { id: true },
        orderBy: { id: "asc" },
        take: ALL_USERS_BATCH_SIZE,
        ...(cursorId ? { cursor: { id: cursorId }, skip: 1 } : {}),
      });

      if (!recipients.length) break;

      await createNotifications(
        recipients.map(({ id }) => id),
        payload,
      );

      if (recipients.length < ALL_USERS_BATCH_SIZE) break;
      cursorId = recipients[recipients.length - 1]?.id;
    }
  } catch (error) {
    console.error(
      JSON.stringify({
        level: "error",
        event: "notifications.all_recipients_failed",
        errorType: error instanceof Error ? error.name : "UnknownError",
      }),
    );
  }
};

export const createCourseNotificationsForRecipients = async (
  hubId: string,
  notifications: RecipientNotification[],
) => {
  try {
    const course = await findCourseHubContext(hubId);
    await createNotificationsForRecipients(
      notifications.map((notification) =>
        withCourseHubContext(notification, course),
      ),
    );
  } catch (error) {
    console.error(
      JSON.stringify({
        level: "error",
        event: "notifications.course_context_failed",
        errorType: error instanceof Error ? error.name : "UnknownError",
      }),
    );
    await createNotificationsForRecipients(notifications);
  }
};

export const createHubNotifications = async (
  hubId: string,
  actorId: string,
  payload: Omit<NotificationPayload, "dedupeKey"> & { dedupeKey: string },
  recipientRoles?: Array<"TEACHER" | "CR" | "STUDENT">,
) => {
  try {
    const [members, course] = await Promise.all([
      prisma.hubMember.findMany({
        where: {
          hubId,
          isActive: true,
          userId: { not: actorId },
          ...(recipientRoles?.length ? { role: { in: recipientRoles } } : {}),
        },
        select: { userId: true },
        orderBy: { id: "asc" },
        take: MAX_HUB_NOTIFICATION_RECIPIENTS,
      }),
      findCourseHubContext(hubId).catch((error: unknown) => {
        console.error(
          JSON.stringify({
            level: "error",
            event: "notifications.course_context_failed",
            errorType: error instanceof Error ? error.name : "UnknownError",
          }),
        );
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
    console.error(
      JSON.stringify({
        level: "error",
        event: "notifications.hub_recipients_failed",
        errorType: error instanceof Error ? error.name : "UnknownError",
      }),
    );
  }
};

const attachCourseHubContext = async <
  T extends { type: string; route: string; title: string; body: string },
>(notifications: T[]) => {
  const hubNotificationTypes = new Set([
    "HUB_ANNOUNCEMENT",
    "ASSESSMENT",
    "GRADE",
    "MATERIAL",
    "REVIEW_OPEN",
  ]);
  const hubIds = [
    ...new Set(
      notifications
        .filter((notification) => hubNotificationTypes.has(notification.type))
        .map((notification) => notification.route.match(/^\/hub\/([^/?#]+)/)?.[1])
        .filter((hubId): hubId is string => Boolean(hubId && UUID_PATTERN.test(hubId))),
    ),
  ];
  if (!hubIds.length) return notifications;

  try {
    const hubsById = new Map<string, CourseHubContext>();
    const missingHubIds: string[] = [];

    for (const hubId of hubIds) {
      const cached = appCache.get<CourseHubContext>(courseContextCacheKey(hubId));
      if (cached) {
        hubsById.set(hubId, cached);
      } else {
        missingHubIds.push(hubId);
      }
    }

    if (missingHubIds.length > 0) {
      const hubs = await prisma.courseHub.findMany({
        where: { id: { in: missingHubIds } },
        select: { id: true, courseCode: true, courseName: true },
      });
      for (const hub of hubs) {
        const ctx: CourseHubContext = {
          courseCode: hub.courseCode,
          courseName: hub.courseName,
        };
        hubsById.set(hub.id, ctx);
        appCache.set(
          courseContextCacheKey(hub.id),
          ctx,
          COURSE_CONTEXT_CACHE_TTL_SECONDS,
        );
      }
    }

    return notifications.map((notification) => {
      const hubId = notification.route.match(/^\/hub\/([^/?#]+)/)?.[1];
      return hubId && UUID_PATTERN.test(hubId)
        ? withCourseHubContext(notification, hubsById.get(hubId) ?? null)
        : notification;
    });
  } catch (error) {
    console.error(
      JSON.stringify({
        level: "error",
        event: "notifications.course_context_failed",
        errorType: error instanceof Error ? error.name : "UnknownError",
      }),
    );
    return notifications;
  }
};

export const getNotifications = async (
  userId: string,
  page = 1,
  limit = 30,
) => {
  const skip = (page - 1) * limit;
  const [items, total, unreadCount] = await Promise.all([
    prisma.notification.findMany({
      where: { userId },
      orderBy: { createdAt: "desc" },
      skip,
      take: limit,
    }),
    prisma.notification.count({ where: { userId } }),
    prisma.notification.count({ where: { userId, readAt: null } }),
  ]);
  const itemsWithCourseContext = await attachCourseHubContext(items);

  return {
    items: itemsWithCourseContext,
    pagination: {
      page,
      limit,
      total,
      totalPages: Math.ceil(total / limit),
      hasMore: skip + items.length < total,
    },
    unreadCount,
  };
};

export const getUnreadNotificationCount = (userId: string) =>
  prisma.notification.count({ where: { userId, readAt: null } });

export const markNotificationRead = async (userId: string, id: string) => {
  await prisma.notification.updateMany({
    where: { id, userId, readAt: null },
    data: { readAt: new Date() },
  });
  return prisma.notification.findFirst({ where: { id, userId } });
};

export const markAllNotificationsRead = async (userId: string) => {
  const result = await prisma.notification.updateMany({
    where: { userId, readAt: null },
    data: { readAt: new Date() },
  });
  return result.count;
};

export const registerPushToken = async (
  userId: string,
  token: string,
  platform = "android",
) => {
  return prisma.$transaction(async (tx) => {
    const upserted = await tx.pushToken.upsert({
      where: { token },
      update: { userId, platform, updatedAt: new Date() },
      create: { userId, token, platform },
    });

    const overflow = await tx.pushToken.findMany({
      where: { userId },
      orderBy: [{ updatedAt: "desc" }, { id: "desc" }],
      skip: MAX_PUSH_TOKENS_PER_USER,
      select: { id: true },
    });

    if (overflow.length > 0) {
      await tx.pushToken.deleteMany({
        where: { id: { in: overflow.map((row) => row.id) } },
      });
    }

    return upserted;
  });
};

export const unregisterPushToken = async (userId: string, token?: string) => {
  if (!token) {
    return prisma.pushToken.deleteMany({ where: { userId } });
  }
  return prisma.pushToken.deleteMany({
    where: { userId, token },
  });
};
