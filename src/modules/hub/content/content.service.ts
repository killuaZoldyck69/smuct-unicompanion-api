import {
  assertActiveHub,
  dispatchHubNotification,
  invalidateHubCaches,
  verifyHubRole,
} from "../hub.service";
import { appCache } from "../../../lib/cache";
import { AppError } from "../../../utils/AppError";
import * as contentRepository from "./content.repository";
import {
  CreateAnnouncementPayload,
  UpdateAnnouncementPayload,
} from "./content.schema";
import {
  DEFAULT_ANNOUNCEMENTS_LIMIT,
  MAX_ANNOUNCEMENTS_LIMIT,
  MAX_COMMENT_LENGTH,
  sanitizePlainTextInput,
  validateAndSanitizeAnnouncementContent,
} from "./content.domain";
import { assertNoNewCloudinaryAttachments } from "../hub-attachments";
import { createHubNotifications } from "../../notification/notification.service";

const ANNOUNCEMENTS_CACHE_TTL_SECONDS = 45;

export const createAnnouncement = async (
  userId: string,
  hubId: string,
  data: CreateAnnouncementPayload,
) => {
  await verifyHubRole(userId, hubId, ["TEACHER", "CR"]);
  const archivedMessage =
    "Archived Course Hubs are read-only and cannot receive new announcements.";
  await assertActiveHub(hubId, archivedMessage);

  const sanitized = validateAndSanitizeAnnouncementContent(data.content);
  if (sanitized.error || !sanitized.cleanHtml || !sanitized.plainText) {
    throw new AppError(
      sanitized.error || "Announcement content cannot be empty.",
      400,
    );
  }

  assertNoNewCloudinaryAttachments(data.attachments);

  const announcement = await contentRepository.createHubAnnouncement(
    userId,
    hubId,
    {
      ...data,
      content: sanitized.cleanHtml,
      attachedLinkUrl: data.attachedLinkUrl?.trim() || null,
      attachedLinkTitle: data.attachedLinkTitle?.trim() || null,
    },
    archivedMessage,
  );

  invalidateHubCaches(hubId);

  dispatchHubNotification(
    createHubNotifications(hubId, userId, {
      type: "HUB_ANNOUNCEMENT",
      title: "New course hub announcement",
      body: sanitized.plainText.slice(0, 180),
      route: `/hub/${hubId}?tab=stream&fromNotification=true`,
      dedupeKey: `hub-announcement:${announcement.id}`,
    }),
    "hub.announcement_notification_failed",
    hubId,
  );

  return announcement;
};

export const updateAnnouncement = async (
  userId: string,
  hubId: string,
  announcementId: string,
  data: UpdateAnnouncementPayload,
) => {
  const member = await verifyHubRole(userId, hubId, ["TEACHER", "CR"]);
  const archivedMessage =
    "Archived Course Hubs are read-only and announcements cannot be edited.";
  await assertActiveHub(hubId, archivedMessage);

  const announcement =
    await contentRepository.findAnnouncementById(announcementId);
  if (!announcement || announcement.hubId !== hubId) {
    throw new AppError("Announcement not found", 404);
  }

  const isCreator = announcement.creatorId === userId;
  const isTeacher = member.role === "TEACHER";
  if (!isCreator && !isTeacher) {
    throw new AppError("You can only edit your own announcements", 403);
  }

  let nextContent = data.content;
  if (data.content !== undefined) {
    const sanitized = validateAndSanitizeAnnouncementContent(data.content);
    if (sanitized.error || !sanitized.cleanHtml) {
      throw new AppError(
        sanitized.error || "Announcement content cannot be empty.",
        400,
      );
    }
    nextContent = sanitized.cleanHtml;
  }

  assertNoNewCloudinaryAttachments(
    data.attachments,
    announcement.attachments as { url?: string }[] | null,
  );

  const updated = await contentRepository.updateHubAnnouncement(
    hubId,
    announcementId,
    {
      ...data,
      ...(nextContent !== undefined && { content: nextContent }),
      ...(data.attachedLinkUrl !== undefined && {
        attachedLinkUrl: data.attachedLinkUrl?.trim() || null,
      }),
      ...(data.attachedLinkTitle !== undefined && {
        attachedLinkTitle: data.attachedLinkTitle?.trim() || null,
      }),
    },
    archivedMessage,
  );

  invalidateHubCaches(hubId);
  return updated;
};

export const deleteAnnouncement = async (
  userId: string,
  hubId: string,
  announcementId: string,
) => {
  const member = await verifyHubRole(userId, hubId, ["TEACHER", "CR"]);
  const archivedMessage =
    "Archived Course Hubs are read-only and announcements cannot be deleted.";
  await assertActiveHub(hubId, archivedMessage);

  const announcement =
    await contentRepository.findAnnouncementById(announcementId);
  if (!announcement || announcement.hubId !== hubId) {
    throw new AppError("Announcement not found", 404);
  }

  const isCreator = announcement.creatorId === userId;
  const isTeacher = member.role === "TEACHER";
  if (!isCreator && !isTeacher) {
    throw new AppError(
      "You do not have permission to delete this announcement",
      403,
    );
  }

  const deleted = await contentRepository.deleteHubAnnouncement(
    hubId,
    announcementId,
    archivedMessage,
  );
  invalidateHubCaches(hubId);
  return deleted;
};

export const getAnnouncements = async (
  userId: string,
  hubId: string,
  pagination?: { page?: number; limit?: number },
) => {
  await verifyHubRole(userId, hubId, ["TEACHER", "CR", "STUDENT", "ADMIN"]);
  const limit = pagination?.limit
    ? Math.max(1, Math.min(MAX_ANNOUNCEMENTS_LIMIT, pagination.limit))
    : DEFAULT_ANNOUNCEMENTS_LIMIT;
  const page = pagination?.page ? Math.max(1, pagination.page) : 1;
  const cacheKey = `hub:${hubId}:announcements:p=${page}:l=${limit}`;

  return appCache.getOrSet(
    cacheKey,
    () => contentRepository.findAnnouncementsByHubId(hubId, { page, limit }),
    ANNOUNCEMENTS_CACHE_TTL_SECONDS,
  );
};

export const commentOnAnnouncement = async (
  userId: string,
  hubId: string,
  announcementId: string,
  content: string,
  parentId?: string | null,
) => {
  if (parentId) {
    await verifyHubRole(userId, hubId, ["TEACHER", "CR"]);
  } else {
    await verifyHubRole(userId, hubId, ["TEACHER", "CR", "STUDENT"]);
  }

  const archivedMessage =
    "Archived Course Hubs are read-only and comments are disabled.";
  await assertActiveHub(hubId, archivedMessage);

  const announcement =
    await contentRepository.findAnnouncementById(announcementId);
  if (!announcement || announcement.hubId !== hubId) {
    throw new AppError("Announcement not found in this Course Hub.", 404);
  }

  const cleanComment = sanitizePlainTextInput(
    content,
    MAX_COMMENT_LENGTH,
    "Comment",
  );
  if (cleanComment.error || !cleanComment.cleanText) {
    throw new AppError(
      cleanComment.error || "Comment content cannot be empty.",
      400,
    );
  }

  if (parentId) {
    const parentComment = await contentRepository.findCommentById(parentId);
    if (!parentComment || parentComment.announcementId !== announcementId) {
      throw new AppError("Parent comment not found for this announcement", 404);
    }

    if (parentComment.parentId) {
      throw new AppError("Replies can only be made to top-level comments", 400);
    }
  }

  const comment = await contentRepository.createAnnouncementComment(
    userId,
    hubId,
    announcementId,
    cleanComment.cleanText,
    archivedMessage,
    parentId,
  );

  invalidateHubCaches(hubId);
  return comment;
};

export const editAnnouncementComment = async (
  userId: string,
  hubId: string,
  announcementId: string,
  commentId: string,
  content: string,
) => {
  await verifyHubRole(userId, hubId, ["TEACHER", "CR", "STUDENT"]);
  const archivedMessage =
    "Archived Course Hubs are read-only and comments cannot be edited.";
  await assertActiveHub(hubId, archivedMessage);

  const announcement =
    await contentRepository.findAnnouncementById(announcementId);
  if (!announcement || announcement.hubId !== hubId) {
    throw new AppError("Announcement not found in this Course Hub.", 404);
  }

  const comment = await contentRepository.findCommentById(commentId);
  if (!comment || comment.announcementId !== announcementId) {
    throw new AppError("Comment not found for this announcement", 404);
  }

  if (comment.authorId !== userId) {
    throw new AppError("You can only edit your own comments", 403);
  }

  const cleanComment = sanitizePlainTextInput(
    content,
    MAX_COMMENT_LENGTH,
    "Comment",
  );
  if (cleanComment.error || !cleanComment.cleanText) {
    throw new AppError(
      cleanComment.error || "Comment content cannot be empty.",
      400,
    );
  }

  const updated = await contentRepository.updateAnnouncementComment(
    hubId,
    announcementId,
    commentId,
    cleanComment.cleanText,
    archivedMessage,
  );

  invalidateHubCaches(hubId);
  return updated;
};

export const removeAnnouncementComment = async (
  userId: string,
  hubId: string,
  announcementId: string,
  commentId: string,
) => {
  const member = await verifyHubRole(userId, hubId, ["TEACHER", "CR", "STUDENT"]);
  const archivedMessage =
    "Archived Course Hubs are read-only and comments cannot be deleted.";
  await assertActiveHub(hubId, archivedMessage);

  const announcement =
    await contentRepository.findAnnouncementById(announcementId);
  if (!announcement || announcement.hubId !== hubId) {
    throw new AppError("Announcement not found in this Course Hub.", 404);
  }

  const comment = await contentRepository.findCommentById(commentId);
  if (!comment || comment.announcementId !== announcementId) {
    throw new AppError("Comment not found for this announcement", 404);
  }

  const isAuthor = comment.authorId === userId;
  const isTeacher = member.role === "TEACHER";
  if (!isAuthor && !isTeacher) {
    throw new AppError("You can only delete your own comments", 403);
  }

  await contentRepository.deleteAnnouncementComment(
    hubId,
    announcementId,
    commentId,
    archivedMessage,
  );

  invalidateHubCaches(hubId);
  return { success: true };
};
