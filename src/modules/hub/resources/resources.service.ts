import { appCache } from "../../../lib/cache";
import { AppError } from "../../../utils/AppError";
import * as hubRepo from "../hub.repository";
import {
  dispatchHubNotification,
  invalidateHubCaches,
  verifyHubRole,
} from "../hub.service";
import * as resourcesRepository from "./resources.repository";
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

  if (filters?.category && filters.category !== "ALL") {
    return resourcesRepository.findResourcesByHubId(hubId, filters);
  }

  const studentNoteKey =
    filters?.isStudentNote === undefined ? "all" : String(filters.isStudentNote);
  const cacheKey = `hub:${hubId}:resources:sn=${studentNoteKey}:cat=ALL`;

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
  await verifyHubRole(userId, hubId, ["TEACHER", "CR", "STUDENT"]);
  const archivedMessage =
    "Archived Course Hubs are read-only and materials cannot be deleted.";

  const deleted = await resourcesRepository.deleteResourceById(
    userId,
    hubId,
    resourceId,
    archivedMessage,
  );
  invalidateHubCaches(hubId);
  return deleted;
};
