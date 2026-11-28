import { Prisma } from "../../../../generated/prisma/client";
import { prisma } from "../../../lib/prisma";
import { AppError } from "../../../utils/AppError";
import {
  DEFAULT_ANNOUNCEMENTS_LIMIT,
  MAX_ANNOUNCEMENTS_LIMIT,
  MAX_COMMENTS_PER_ANNOUNCEMENT,
  MAX_REPLIES_PER_COMMENT,
} from "./content.domain";
import {
  CreateAnnouncementPayload,
  UpdateAnnouncementPayload,
} from "./content.schema";

const assertActiveHubLocked = async (
  tx: Prisma.TransactionClient,
  hubId: string,
  archivedMessage: string,
) => {
  const [lockedHub] = await tx.$queryRaw<
    Array<{ id: string; isArchived: boolean }>
  >`
    SELECT id, "isArchived"
    FROM "CourseHub"
    WHERE id = ${hubId}
    FOR UPDATE
  `;

  if (!lockedHub) {
    throw new AppError("Course Hub not found.", 404);
  }
  if (lockedHub.isArchived) {
    throw new AppError(archivedMessage, 400);
  }
};

const getAnnouncementCreatorSelect = (hubId: string) => ({
  id: true,
  name: true,
  image: true,
  role: true,
  hubs: {
    where: { hubId, isActive: true },
    select: { role: true },
  },
});

const getCommentsInclude = (hubId: string) => ({
  where: { parentId: null },
  take: MAX_COMMENTS_PER_ANNOUNCEMENT,
  include: {
    author: {
      select: getAnnouncementCreatorSelect(hubId),
    },
    replies: {
      take: MAX_REPLIES_PER_COMMENT,
      include: {
        author: {
          select: getAnnouncementCreatorSelect(hubId),
        },
      },
      orderBy: { createdAt: "asc" as const },
    },
  },
  orderBy: { createdAt: "asc" as const },
});

export const createHubAnnouncement = (
  userId: string,
  hubId: string,
  data: CreateAnnouncementPayload,
  archivedMessage: string,
) =>
  prisma.$transaction(async (tx) => {
    await assertActiveHubLocked(tx, hubId, archivedMessage);

    return tx.hubAnnouncement.create({
      data: {
        hubId,
        creatorId: userId,
        content: data.content,
        attachedLinkUrl: data.attachedLinkUrl || null,
        attachedLinkTitle: data.attachedLinkTitle || null,
        attachments: data.attachments
          ? (data.attachments as Prisma.InputJsonValue)
          : undefined,
        links: data.links ? (data.links as Prisma.InputJsonValue) : undefined,
      },
      include: {
        creator: {
          select: getAnnouncementCreatorSelect(hubId),
        },
        comments: getCommentsInclude(hubId),
      },
    });
  });

export const findAnnouncementById = (announcementId: string) =>
  prisma.hubAnnouncement.findUnique({
    where: { id: announcementId },
    include: {
      creator: { select: { id: true, name: true, image: true, role: true } },
    },
  });

export const updateHubAnnouncement = (
  hubId: string,
  announcementId: string,
  data: UpdateAnnouncementPayload,
  archivedMessage: string,
) =>
  prisma.$transaction(async (tx) => {
    await assertActiveHubLocked(tx, hubId, archivedMessage);

    const existing = await tx.hubAnnouncement.findFirst({
      where: { id: announcementId, hubId },
      select: { id: true },
    });
    if (!existing) {
      throw new AppError("Announcement not found", 404);
    }

    return tx.hubAnnouncement.update({
      where: { id: announcementId },
      data: {
        ...(data.content !== undefined && { content: data.content }),
        ...(data.attachedLinkUrl !== undefined && {
          attachedLinkUrl: data.attachedLinkUrl || null,
        }),
        ...(data.attachedLinkTitle !== undefined && {
          attachedLinkTitle: data.attachedLinkTitle || null,
        }),
        ...(data.attachments !== undefined && {
          attachments:
            data.attachments === null
              ? Prisma.JsonNull
              : (data.attachments as Prisma.InputJsonValue),
        }),
        ...(data.links !== undefined && {
          links:
            data.links === null
              ? Prisma.JsonNull
              : (data.links as Prisma.InputJsonValue),
        }),
      },
      include: {
        creator: {
          select: getAnnouncementCreatorSelect(hubId),
        },
        comments: getCommentsInclude(hubId),
      },
    });
  });

export const deleteHubAnnouncement = (
  hubId: string,
  announcementId: string,
  archivedMessage: string,
) =>
  prisma.$transaction(async (tx) => {
    await assertActiveHubLocked(tx, hubId, archivedMessage);

    const existing = await tx.hubAnnouncement.findFirst({
      where: { id: announcementId, hubId },
      select: { id: true },
    });
    if (!existing) {
      throw new AppError("Announcement not found", 404);
    }

    return tx.hubAnnouncement.delete({
      where: { id: announcementId },
    });
  });

export const findAnnouncementsByHubId = async (
  hubId: string,
  pagination?: { page?: number; limit?: number },
) => {
  const limit = pagination?.limit
    ? Math.max(1, Math.min(MAX_ANNOUNCEMENTS_LIMIT, pagination.limit))
    : DEFAULT_ANNOUNCEMENTS_LIMIT;
  const page = pagination?.page ? Math.max(1, pagination.page) : 1;
  const skip = (page - 1) * limit;

  const [announcements, total] = await Promise.all([
    prisma.hubAnnouncement.findMany({
      where: { hubId },
      include: {
        creator: {
          select: getAnnouncementCreatorSelect(hubId),
        },
        comments: getCommentsInclude(hubId),
      },
      orderBy: { createdAt: "desc" },
      skip,
      take: limit,
    }),
    prisma.hubAnnouncement.count({ where: { hubId } }),
  ]);

  return {
    announcements,
    total,
    page,
    limit,
    totalPages: Math.max(1, Math.ceil(total / limit)),
  };
};

export const createAnnouncementComment = (
  userId: string,
  hubId: string,
  announcementId: string,
  content: string,
  archivedMessage: string,
  parentId?: string | null,
) =>
  prisma.$transaction(async (tx) => {
    await assertActiveHubLocked(tx, hubId, archivedMessage);

    const existing = await tx.hubAnnouncement.findFirst({
      where: { id: announcementId, hubId },
      select: { id: true },
    });
    if (!existing) {
      throw new AppError("Announcement not found in this Course Hub.", 404);
    }

    return tx.announcementComment.create({
      data: {
        announcementId,
        authorId: userId,
        content,
        parentId: parentId || null,
      },
      include: {
        author: {
          select: getAnnouncementCreatorSelect(hubId),
        },
      },
    });
  });

export const findCommentById = (commentId: string) =>
  prisma.announcementComment.findUnique({
    where: { id: commentId },
  });

export const updateAnnouncementComment = (
  hubId: string,
  announcementId: string,
  commentId: string,
  content: string,
  archivedMessage: string,
) =>
  prisma.$transaction(async (tx) => {
    await assertActiveHubLocked(tx, hubId, archivedMessage);

    const existing = await tx.announcementComment.findFirst({
      where: {
        id: commentId,
        announcementId,
        announcement: { hubId },
      },
      select: { id: true },
    });
    if (!existing) {
      throw new AppError("Comment not found for this announcement", 404);
    }

    return tx.announcementComment.update({
      where: { id: commentId },
      data: { content },
      include: {
        author: {
          select: getAnnouncementCreatorSelect(hubId),
        },
      },
    });
  });

export const deleteAnnouncementComment = (
  hubId: string,
  announcementId: string,
  commentId: string,
  archivedMessage: string,
) =>
  prisma.$transaction(async (tx) => {
    await assertActiveHubLocked(tx, hubId, archivedMessage);

    const existing = await tx.announcementComment.findFirst({
      where: {
        id: commentId,
        announcementId,
        announcement: { hubId },
      },
      select: { id: true },
    });
    if (!existing) {
      throw new AppError("Comment not found for this announcement", 404);
    }

    return tx.announcementComment.delete({
      where: { id: commentId },
    });
  });
