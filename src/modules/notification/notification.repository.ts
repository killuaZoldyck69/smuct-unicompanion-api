import { prisma } from "../../lib/prisma";
import {
  CourseHubContext,
  MAX_HUB_NOTIFICATION_RECIPIENTS,
  MAX_PUSH_TOKENS_PER_USER,
  PublicNotificationItem,
  RecipientNotification,
} from "./notification.domain";

export const notificationPublicSelect = {
  id: true,
  type: true,
  title: true,
  body: true,
  route: true,
  readAt: true,
  createdAt: true,
} as const;

export const pushTokenPublicSelect = {
  id: true,
  platform: true,
  createdAt: true,
  updatedAt: true,
} as const;

export type InsertedNotificationPushRow = {
  id: string;
  userId: string;
  type: string;
  title: string;
  body: string;
  route: string;
};

export const insertNotificationsBatch = (
  notifications: RecipientNotification[],
): Promise<InsertedNotificationPushRow[]> =>
  prisma.notification.createManyAndReturn({
    data: notifications,
    skipDuplicates: true,
    select: {
      id: true,
      userId: true,
      type: true,
      title: true,
      body: true,
      route: true,
    },
  });

export const findActiveEligibleUserIdsBatch = (
  excludedUserIds: string[],
  take: number,
  cursorId?: string,
): Promise<Array<{ id: string }>> =>
  prisma.user.findMany({
    where: {
      isRestricted: false,
      emailVerified: true,
      ...(excludedUserIds.length ? { id: { notIn: excludedUserIds } } : {}),
    },
    select: { id: true },
    orderBy: { id: "asc" },
    take,
    ...(cursorId ? { cursor: { id: cursorId }, skip: 1 } : {}),
  });

export const findActiveEligibleHubMemberUserIds = (
  hubId: string,
  actorId: string,
  recipientRoles?: Array<"TEACHER" | "CR" | "STUDENT">,
  take: number = MAX_HUB_NOTIFICATION_RECIPIENTS,
): Promise<Array<{ userId: string }>> =>
  prisma.hubMember.findMany({
    where: {
      hubId,
      isActive: true,
      userId: { not: actorId },
      user: {
        isRestricted: false,
        emailVerified: true,
      },
      ...(recipientRoles?.length ? { role: { in: recipientRoles } } : {}),
    },
    select: { userId: true },
    orderBy: { id: "asc" },
    take,
  });

export const findCourseHubContextById = (
  hubId: string,
): Promise<CourseHubContext | null> =>
  prisma.courseHub.findUnique({
    where: { id: hubId },
    select: { courseCode: true, courseName: true },
  });

export const findCourseHubContextsByIds = (
  hubIds: string[],
): Promise<Array<CourseHubContext & { id: string }>> =>
  prisma.courseHub.findMany({
    where: { id: { in: hubIds } },
    select: { id: true, courseCode: true, courseName: true },
  });

export const findUserNotificationsPage = async (
  userId: string,
  skip: number,
  limit: number,
  page: number,
): Promise<{
  items: PublicNotificationItem[];
  total: number;
  unreadCount: number;
}> => {
  const [items, unreadCount] = await Promise.all([
    prisma.notification.findMany({
      where: { userId },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      skip,
      take: limit,
      select: notificationPublicSelect,
    }),
    prisma.notification.count({ where: { userId, readAt: null } }),
  ]);

  const total =
    page === 1 && items.length < limit
      ? items.length
      : await prisma.notification.count({ where: { userId } });

  return { items, total, unreadCount };
};

export const countUnreadNotifications = (userId: string): Promise<number> =>
  prisma.notification.count({ where: { userId, readAt: null } });

export const markNotificationReadById = async (
  userId: string,
  id: string,
): Promise<PublicNotificationItem | null> => {
  await prisma.notification.updateMany({
    where: { id, userId, readAt: null },
    data: { readAt: new Date() },
  });
  return prisma.notification.findFirst({
    where: { id, userId },
    select: notificationPublicSelect,
  });
};

export const markAllNotificationsReadForUser = async (
  userId: string,
): Promise<number> => {
  const result = await prisma.notification.updateMany({
    where: { userId, readAt: null },
    data: { readAt: new Date() },
  });
  return result.count;
};

export const upsertAndPrunePushToken = (
  userId: string,
  token: string,
  platform: string,
  maxTokens: number = MAX_PUSH_TOKENS_PER_USER,
) =>
  prisma.$transaction(async (tx) => {
    const upserted = await tx.pushToken.upsert({
      where: { token },
      update: { userId, platform, updatedAt: new Date() },
      create: { userId, token, platform },
      select: pushTokenPublicSelect,
    });

    const overflow = await tx.pushToken.findMany({
      where: { userId },
      orderBy: [{ updatedAt: "desc" }, { id: "desc" }],
      skip: maxTokens,
      select: { id: true },
    });

    if (overflow.length > 0) {
      await tx.pushToken.deleteMany({
        where: { id: { in: overflow.map((row) => row.id) } },
      });
    }

    return upserted;
  });

export const deletePushTokensForUser = (userId: string, token?: string) =>
  prisma.pushToken.deleteMany({
    where: token ? { userId, token } : { userId },
  });
