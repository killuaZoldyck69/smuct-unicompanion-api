export type NotificationPayload = {
  type: string;
  title: string;
  body: string;
  route: string;
  dedupeKey: string;
};

export type RecipientNotification = NotificationPayload & { userId: string };

export type CourseHubContext = {
  courseCode: string;
  courseName: string;
};

export type PublicNotificationItem = {
  id: string;
  type: string;
  title: string;
  body: string;
  route: string;
  readAt: Date | null;
  createdAt: Date;
};

export type NotificationPushBatch = {
  userIds: string[];
  type: string;
  title: string;
  body: string;
  route: string;
  notificationId?: string;
};

export const NOTIFICATION_LIMITS = {
  defaultPage: 1,
  maxPage: 200,
  defaultLimit: 30,
  minLimit: 1,
  maxLimit: 50,
  titleMaxLength: 180,
  bodyMaxLength: 500,
  typeMaxLength: 64,
  routeMaxLength: 300,
  dedupeKeyMaxLength: 255,
  maxHubRecipients: 500,
  maxPushTokensPerUser: 10,
  writeBatchSize: 500,
  allUsersBatchSize: 500,
  courseContextCacheTtlSeconds: 300,
  courseContextMissingTtlSeconds: 60,
} as const;

export const MAX_HUB_NOTIFICATION_RECIPIENTS =
  NOTIFICATION_LIMITS.maxHubRecipients;
export const MAX_PUSH_TOKENS_PER_USER =
  NOTIFICATION_LIMITS.maxPushTokensPerUser;
export const NOTIFICATION_WRITE_BATCH_SIZE =
  NOTIFICATION_LIMITS.writeBatchSize;
export const ALL_USERS_BATCH_SIZE = NOTIFICATION_LIMITS.allUsersBatchSize;

export const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const HUB_NOTIFICATION_TYPES = new Set([
  "HUB_ANNOUNCEMENT",
  "ASSESSMENT",
  "GRADE",
  "MATERIAL",
  "REVIEW_OPEN",
]);

export const courseContextCacheKey = (hubId: string): string =>
  `hub:${hubId}:notif-ctx`;

const SINGLE_LINE_CONTROL_CHARS_REGEX = /[\u0000-\u001F\u007F]/g;
const MULTILINE_CONTROL_CHARS_REGEX = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;

function truncateWithEllipsis(value: string, maxLength: number): string {
  if (value.length <= maxLength) return value;
  if (maxLength <= 3) return value.slice(0, Math.max(0, maxLength));
  return `${value.slice(0, maxLength - 3).trimEnd()}...`;
}

export function sanitizeNotificationSingleLine(
  value: string,
  maxLength: number,
): string {
  const collapsed = value
    .replace(SINGLE_LINE_CONTROL_CHARS_REGEX, " ")
    .replace(/\s+/g, " ")
    .trim();
  return truncateWithEllipsis(collapsed, maxLength);
}

export function sanitizeNotificationBody(
  value: string,
  maxLength: number,
): string {
  const normalized = value
    .replace(/\r\n/g, "\n")
    .replace(MULTILINE_CONTROL_CHARS_REGEX, "")
    .trim();
  return truncateWithEllipsis(normalized, maxLength);
}

export function sanitizeRecipientNotification(
  notification: RecipientNotification,
): RecipientNotification | null {
  const userId = notification.userId.trim();
  const type = sanitizeNotificationSingleLine(
    notification.type,
    NOTIFICATION_LIMITS.typeMaxLength,
  );
  const title = sanitizeNotificationSingleLine(
    notification.title,
    NOTIFICATION_LIMITS.titleMaxLength,
  );
  const body = sanitizeNotificationBody(
    notification.body,
    NOTIFICATION_LIMITS.bodyMaxLength,
  );
  const route = sanitizeNotificationSingleLine(
    notification.route,
    NOTIFICATION_LIMITS.routeMaxLength,
  );
  const dedupeKey = sanitizeNotificationSingleLine(
    notification.dedupeKey,
    NOTIFICATION_LIMITS.dedupeKeyMaxLength,
  );

  if (!userId || !type || !title || !body || !route || !dedupeKey) {
    return null;
  }

  return { userId, type, title, body, route, dedupeKey };
}

export function deduplicateRecipientNotifications(
  notifications: readonly RecipientNotification[],
): RecipientNotification[] {
  const notificationsByRecipientAndKey = new Map<
    string,
    RecipientNotification
  >();

  for (const notification of notifications) {
    const sanitized = sanitizeRecipientNotification(notification);
    if (!sanitized) continue;
    notificationsByRecipientAndKey.set(
      `${sanitized.userId}:${sanitized.dedupeKey}`,
      sanitized,
    );
  }

  return [...notificationsByRecipientAndKey.values()];
}

export function chunkNotificationItems<T>(
  items: readonly T[],
  chunkSize: number,
): T[][] {
  if (items.length === 0) return [];
  const size = Math.max(1, Math.trunc(chunkSize));
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size));
  }
  return chunks;
}

export function extractCourseHubIdFromRoute(route: string): string | null {
  const hubId = route.match(/^\/hub\/([^/?#]+)/)?.[1];
  return hubId && UUID_PATTERN.test(hubId) ? hubId : null;
}

export function withCourseHubContext<T extends { title: string; body: string }>(
  notification: T,
  course: CourseHubContext | null,
): T {
  if (!course) return notification;

  const courseCode = sanitizeNotificationSingleLine(course.courseCode, 40);
  const courseName = sanitizeNotificationSingleLine(course.courseName, 120);
  const courseLabel = [courseCode, courseName].filter(Boolean).join(" - ");
  if (!courseLabel) return notification;

  const nextTitle =
    courseCode && !notification.title.includes(courseCode)
      ? sanitizeNotificationSingleLine(
          `${notification.title} (${courseCode})`,
          NOTIFICATION_LIMITS.titleMaxLength,
        )
      : notification.title;

  const nextBody = notification.body.startsWith(courseLabel)
    ? notification.body
    : sanitizeNotificationBody(
        `${courseLabel}: ${notification.body}`,
        NOTIFICATION_LIMITS.bodyMaxLength,
      );

  return {
    ...notification,
    title: nextTitle,
    body: nextBody,
  };
}

export function normalizeNotificationPagination(
  page?: number,
  limit?: number,
): { page: number; limit: number; skip: number } {
  const normalizedPage =
    typeof page === "number" && Number.isFinite(page)
      ? Math.min(NOTIFICATION_LIMITS.maxPage, Math.max(1, Math.trunc(page)))
      : NOTIFICATION_LIMITS.defaultPage;
  const normalizedLimit =
    typeof limit === "number" && Number.isFinite(limit)
      ? Math.min(
          NOTIFICATION_LIMITS.maxLimit,
          Math.max(NOTIFICATION_LIMITS.minLimit, Math.trunc(limit)),
        )
      : NOTIFICATION_LIMITS.defaultLimit;

  return {
    page: normalizedPage,
    limit: normalizedLimit,
    skip: (normalizedPage - 1) * normalizedLimit,
  };
}

export function buildNotificationPushBatches(
  inserted: ReadonlyArray<{
    id?: string;
    userId: string;
    type: string;
    title: string;
    body: string;
    route: string;
  }>,
): NotificationPushBatch[] {
  const batches = new Map<
    string,
    {
      userIds: Set<string>;
      type: string;
      title: string;
      body: string;
      route: string;
      notificationId?: string;
    }
  >();

  for (const notif of inserted) {
    if (!notif.userId) continue;
    const key = `${notif.type}\u0000${notif.title}\u0000${notif.body}\u0000${notif.route}`;
    const existing = batches.get(key);
    if (existing) {
      existing.userIds.add(notif.userId);
      if (existing.userIds.size > 1) {
        existing.notificationId = undefined;
      }
    } else {
      batches.set(key, {
        userIds: new Set([notif.userId]),
        type: notif.type,
        title: notif.title,
        body: notif.body,
        route: notif.route,
        notificationId: notif.id,
      });
    }
  }

  return [...batches.values()].map((batch) => ({
    userIds: [...batch.userIds],
    type: batch.type,
    title: batch.title,
    body: batch.body,
    route: batch.route,
    ...(batch.userIds.size === 1 && batch.notificationId
      ? { notificationId: batch.notificationId }
      : {}),
  }));
}
