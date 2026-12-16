import { Prisma } from "../../../../generated/prisma/client";
import { prisma } from "../../../lib/prisma";
import { AppError } from "../../../utils/AppError";
import { assertNoNewCloudinaryAttachments } from "../hub-attachments";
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

type StreamMemberRole = "TEACHER" | "CR" | "STUDENT";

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

const assertHubMemberRoleLocked = async (
  tx: Prisma.TransactionClient,
  userId: string,
  hubId: string,
  allowedRoles: ReadonlyArray<StreamMemberRole>,
) => {
  const member = await tx.hubMember.findUnique({
    where: { userId_hubId: { userId, hubId } },
    select: { role: true, isActive: true },
  });

  if (!member || !member.isActive) {
    throw new AppError("You are not a member of this Course Hub.", 403);
  }
  if (!allowedRoles.includes(member.role as StreamMemberRole)) {
    throw new AppError("Insufficient permissions for this action.", 403);
  }
  return member;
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
      orderBy: [{ createdAt: "asc" as const }, { id: "asc" as const }],
    },
  },
  orderBy: [{ createdAt: "asc" as const }, { id: "asc" as const }],
});

export const createHubAnnouncement = (
  userId: string,
  hubId: string,
  data: CreateAnnouncementPayload,
  archivedMessage: string,
) =>
  prisma.$transaction(async (tx) => {
    await assertActiveHubLocked(tx, hubId, archivedMessage);
    await assertHubMemberRoleLocked(tx, userId, hubId, ["TEACHER", "CR"]);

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

export const updateHubAnnouncement = (
  userId: string,
  hubId: string,
  announcementId: string,
  data: UpdateAnnouncementPayload,
  archivedMessage: string,
) =>
  prisma.$transaction(async (tx) => {
    await assertActiveHubLocked(tx, hubId, archivedMessage);
    const member = await assertHubMemberRoleLocked(tx, userId, hubId, [
      "TEACHER",
      "CR",
    ]);

    const existing = await tx.hubAnnouncement.findFirst({
      where: { id: announcementId, hubId },
      select: { id: true, creatorId: true, attachments: true },
    });
    if (!existing) {
      throw new AppError("Announcement not found", 404);
    }

    if (existing.creatorId !== userId && member.role !== "TEACHER") {
      throw new AppError("You can only edit your own announcements", 403);
    }

    assertNoNewCloudinaryAttachments(
      data.attachments,
      existing.attachments as { url?: string }[] | null,
    );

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
  userId: string,
  hubId: string,
  announcementId: string,
  archivedMessage: string,
) =>
  prisma.$transaction(async (tx) => {
    await assertActiveHubLocked(tx, hubId, archivedMessage);
    const member = await assertHubMemberRoleLocked(tx, userId, hubId, [
      "TEACHER",
      "CR",
    ]);

    const existing = await tx.hubAnnouncement.findFirst({
      where: { id: announcementId, hubId },
      select: { id: true, creatorId: true },
    });
    if (!existing) {
      throw new AppError("Announcement not found", 404);
    }

    if (existing.creatorId !== userId && member.role !== "TEACHER") {
      throw new AppError(
        "You do not have permission to delete this announcement",
        403,
      );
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
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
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
    await assertHubMemberRoleLocked(
      tx,
      userId,
      hubId,
      parentId ? ["TEACHER", "CR"] : ["TEACHER", "CR", "STUDENT"],
    );

    const existing = await tx.hubAnnouncement.findFirst({
      where: { id: announcementId, hubId },
      select: { id: true },
    });
    if (!existing) {
      throw new AppError("Announcement not found in this Course Hub.", 404);
    }

    if (parentId) {
      const parentComment = await tx.announcementComment.findFirst({
        where: { id: parentId, announcementId },
        select: { id: true, parentId: true },
      });
      if (!parentComment) {
        throw new AppError(
          "Parent comment not found for this announcement",
          404,
        );
      }
      if (parentComment.parentId) {
        throw new AppError(
          "Replies can only be made to top-level comments",
          400,
        );
      }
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

export const updateAnnouncementComment = (
  userId: string,
  hubId: string,
  announcementId: string,
  commentId: string,
  content: string,
  archivedMessage: string,
) =>
  prisma.$transaction(async (tx) => {
    await assertActiveHubLocked(tx, hubId, archivedMessage);
    await assertHubMemberRoleLocked(tx, userId, hubId, [
      "TEACHER",
      "CR",
      "STUDENT",
    ]);

    const announcement = await tx.hubAnnouncement.findFirst({
      where: { id: announcementId, hubId },
      select: { id: true },
    });
    if (!announcement) {
      throw new AppError("Announcement not found in this Course Hub.", 404);
    }

    const existing = await tx.announcementComment.findFirst({
      where: { id: commentId, announcementId },
      select: { id: true, authorId: true },
    });
    if (!existing) {
      throw new AppError("Comment not found for this announcement", 404);
    }

    if (existing.authorId !== userId) {
      throw new AppError("You can only edit your own comments", 403);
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
  userId: string,
  hubId: string,
  announcementId: string,
  commentId: string,
  archivedMessage: string,
) =>
  prisma.$transaction(async (tx) => {
    await assertActiveHubLocked(tx, hubId, archivedMessage);
    const member = await assertHubMemberRoleLocked(tx, userId, hubId, [
      "TEACHER",
      "CR",
      "STUDENT",
    ]);

    const announcement = await tx.hubAnnouncement.findFirst({
      where: { id: announcementId, hubId },
      select: { id: true },
    });
    if (!announcement) {
      throw new AppError("Announcement not found in this Course Hub.", 404);
    }

    const existing = await tx.announcementComment.findFirst({
      where: { id: commentId, announcementId },
      select: { id: true, authorId: true },
    });
    if (!existing) {
      throw new AppError("Comment not found for this announcement", 404);
    }

    if (existing.authorId !== userId && member.role !== "TEACHER") {
      throw new AppError("You can only delete your own comments", 403);
    }

    return tx.announcementComment.delete({
      where: { id: commentId },
    });
  });
