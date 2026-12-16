import {
  dispatchHubNotification,
  invalidateHubCaches,
  verifyHubRole,
} from "../hub.service";
import * as hubRepo from "../hub.repository";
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
  MAX_ANNOUNCEMENTS_PAGE,
  MAX_CACHED_ANNOUNCEMENTS_PAGE,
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
  await verifyHubRole(userId, hubId, ["TEACHER", "CR"]);
  const archivedMessage =
    "Archived Course Hubs are read-only and announcements cannot be edited.";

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

  const updated = await contentRepository.updateHubAnnouncement(
    userId,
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
  await verifyHubRole(userId, hubId, ["TEACHER", "CR"]);
  const archivedMessage =
    "Archived Course Hubs are read-only and announcements cannot be deleted.";

  const deleted = await contentRepository.deleteHubAnnouncement(
    userId,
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
  const access = await verifyHubRole(userId, hubId, [
    "TEACHER",
    "CR",
    "STUDENT",
    "ADMIN",
  ]);
  if (access.role === "ADMIN") {
    const existingHub = await hubRepo.findHubStatusById(hubId);
    if (!existingHub) {
      throw new AppError("Course Hub not found.", 404);
    }
  }

  const limit = pagination?.limit
    ? Math.max(1, Math.min(MAX_ANNOUNCEMENTS_LIMIT, pagination.limit))
    : DEFAULT_ANNOUNCEMENTS_LIMIT;
  const page = pagination?.page
    ? Math.max(1, Math.min(MAX_ANNOUNCEMENTS_PAGE, pagination.page))
    : 1;

  if (page > MAX_CACHED_ANNOUNCEMENTS_PAGE) {
    return contentRepository.findAnnouncementsByHubId(hubId, { page, limit });
  }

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
    userId,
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
  await verifyHubRole(userId, hubId, ["TEACHER", "CR", "STUDENT"]);
  const archivedMessage =
    "Archived Course Hubs are read-only and comments cannot be deleted.";

  await contentRepository.deleteAnnouncementComment(
    userId,
    hubId,
    announcementId,
    commentId,
    archivedMessage,
  );

  invalidateHubCaches(hubId);
  return { success: true };
};
