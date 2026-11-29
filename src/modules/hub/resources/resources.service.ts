import { appCache } from "../../../lib/cache";
import { AppError } from "../../../utils/AppError";
import {
  assertActiveHub,
  dispatchHubNotification,
  invalidateHubCaches,
  verifyHubRole,
} from "../hub.service";
import * as resourcesRepository from "./resources.repository";
import { canRoleDeleteResource } from "./resources.domain";
import { CreateResourcePayload } from "./resources.schema";
import {
  assertNoNewCloudinaryAttachments,
  assertNoNewCloudinaryUrl,
} from "../hub-attachments";
import { createHubNotifications } from "../../notification/notification.service";

const RESOURCES_CACHE_TTL_SECONDS = 45;

export const createResourceService = async (
  userId: string,
  hubId: string,
  data: CreateResourcePayload,
) => {
  const member = await verifyHubRole(userId, hubId, [
    "TEACHER",
    "CR",
    "STUDENT",
  ]);
  const archivedMessage =
    "Archived Course Hubs are read-only and cannot receive new materials.";
  await assertActiveHub(hubId, archivedMessage);

  // Official materials can only be uploaded by active Teacher or CR
  if (!data.isStudentNote && !["TEACHER", "CR"].includes(member.role)) {
    throw new AppError(
      "Only Teachers and CRs can upload official course materials. As a student, please post under Student Shared Resources.",
      403,
    );
  }

  assertNoNewCloudinaryUrl(data.driveUrl);
  assertNoNewCloudinaryAttachments(data.attachments);

  const resource = await resourcesRepository.createResource(
    userId,
    hubId,
    data,
    archivedMessage,
  );
  invalidateHubCaches(hubId);

  dispatchHubNotification(
    createHubNotifications(hubId, userId, {
      type: "MATERIAL",
      title: data.isStudentNote
        ? "New student-shared material"
        : "New course material",
      body: resource.title,
      route: data.isStudentNote
        ? `/hub/${hubId}?tab=materials&section=student&fromNotification=true`
        : `/hub/${hubId}?tab=materials&fromNotification=true`,
      dedupeKey: `resource:${resource.id}`,
    }),
    "hub.resource_notification_failed",
    hubId,
  );

  return resource;
};

export const getResourcesService = async (
  userId: string,
  hubId: string,
  filters?: { isStudentNote?: boolean; category?: string },
) => {
  await verifyHubRole(userId, hubId, ["TEACHER", "CR", "STUDENT", "ADMIN"]);
  const studentNoteKey =
    filters?.isStudentNote === undefined ? "all" : String(filters.isStudentNote);
  const categoryKey =
    filters?.category && filters.category !== "ALL" ? filters.category : "ALL";
  const cacheKey = `hub:${hubId}:resources:sn=${studentNoteKey}:cat=${categoryKey}`;

  return appCache.getOrSet(
    cacheKey,
    () => resourcesRepository.findResourcesByHubId(hubId, filters),
    RESOURCES_CACHE_TTL_SECONDS,
  );
};

export const deleteResourceService = async (
  userId: string,
  hubId: string,
  resourceId: string,
) => {
  const member = await verifyHubRole(userId, hubId, [
    "TEACHER",
    "CR",
    "STUDENT",
  ]);
  const archivedMessage =
    "Archived Course Hubs are read-only and materials cannot be deleted.";
  await assertActiveHub(hubId, archivedMessage);

  const resource = await resourcesRepository.findResourceById(resourceId);
  if (!resource || resource.hubId !== hubId) {
    throw new AppError("Resource not found", 404);
  }

  if (
    !canRoleDeleteResource({
      role: member.role,
      userId,
      uploaderId: resource.uploaderId,
      isStudentNote: resource.isStudentNote,
    })
  ) {
    throw new AppError("You do not have permission to delete this resource", 403);
  }

  const deleted = await resourcesRepository.deleteResourceById(
    hubId,
    resourceId,
    archivedMessage,
  );
  invalidateHubCaches(hubId);
  return deleted;
};
