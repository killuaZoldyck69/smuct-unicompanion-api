import { appCache } from "../../lib/cache";
import { AppError } from "../../utils/AppError";
import { createNotifications } from "../notification/notification.service";
import {
  COMPLAINT_CATEGORIES,
  COMPLAINT_LIMITS,
  sanitizeComplaint,
  validateComplaintStatusTransition,
} from "./complaint.domain";
import * as complaintRepository from "./complaint.repository";
import {
  CreateComplaintPayload,
  UpdateComplaintPayload,
  UpdateComplaintStatusPayload,
} from "./complaint.schema";

export {
  COMPLAINT_CATEGORIES,
  COMPLAINT_LIMITS,
  sanitizeComplaint,
  validateComplaintStatusTransition,
};

export const ADMIN_COMPLAINT_STATS_CACHE_KEY = "complaints:admin-stats";
export const ADMIN_DASHBOARD_STATS_CACHE_KEY = "admin:dashboard-stats";
const ADMIN_COMPLAINT_STATS_TTL_SECONDS = 30;

export const invalidateComplaintCaches = (includeDashboard = false): void => {
  appCache.del(ADMIN_COMPLAINT_STATS_CACHE_KEY);
  if (includeDashboard) {
    appCache.del(ADMIN_DASHBOARD_STATS_CACHE_KEY);
  }
};

export const createComplaintService = async (
  userId: string,
  data: CreateComplaintPayload,
) => {
  const created = await complaintRepository.createComplaint(userId, data);
  invalidateComplaintCaches(true);
  return created;
};

export const getMyComplaintsService = async (
  userId: string,
  options?: complaintRepository.FindComplaintsQueryOptions,
) => {
  return await complaintRepository.findComplaintsByUserId(userId, options);
};

export const getMyComplaintStatsService = async (userId: string) => {
  return await complaintRepository.getComplaintStatsByUserId(userId);
};

export const getAllComplaintsService = async (
  options?: complaintRepository.FindAllComplaintsOptions,
) => {
  const result = await complaintRepository.findAllComplaints(options);
  const sanitizedItems = result.items.map((item) => sanitizeComplaint(item));

  return {
    items: sanitizedItems,
    pagination: result.pagination,
  };
};

export const getAdminComplaintStatsService = async () => {
  return await appCache.getOrSet(
    ADMIN_COMPLAINT_STATS_CACHE_KEY,
    () => complaintRepository.getAdminComplaintStats(),
    ADMIN_COMPLAINT_STATS_TTL_SECONDS,
  );
};

export const getComplaintByIdService = async (
  id: string,
  requesterId: string,
  requesterRole: string,
) => {
  const complaint = await complaintRepository.findComplaintById(id);
  if (!complaint) {
    throw new AppError("Complaint not found", 404);
  }

  if (complaint.userId !== requesterId && requesterRole !== "ADMIN") {
    throw new AppError(
      "You do not have permission to view this complaint",
      403,
    );
  }

  return sanitizeComplaint(complaint, requesterId);
};

export const updateComplaintService = async (
  id: string,
  userId: string,
  data: UpdateComplaintPayload,
) => {
  const updated = await complaintRepository.updateComplaintAtomic(
    id,
    userId,
    data,
  );
  invalidateComplaintCaches(
    data.category !== undefined || data.title !== undefined,
  );
  return updated;
};

export const updateComplaintStatusService = async (
  id: string,
  newStatus: UpdateComplaintStatusPayload["status"],
  adminRemarks?: string | null,
  actorId?: string,
) => {
  const updated = await complaintRepository.updateComplaintStatusAtomic(
    id,
    newStatus,
    adminRemarks,
  );
  invalidateComplaintCaches(false);

  if (updated.userId !== actorId) {
    void createNotifications([updated.userId], {
      type: "COMPLAINT_STATUS",
      title: "Complaint status updated",
      body: `Your complaint "${updated.title}" is now ${newStatus.toLowerCase()}.`,
      route: "/(tabs)/complaints",
      dedupeKey: `complaint:${updated.id}:status:${newStatus}:${updated.updatedAt.getTime()}`,
    }).catch((error: unknown) => {
      console.error(
        JSON.stringify({
          level: "error",
          event: "complaint.status_notification_failed",
          complaintId: updated.id,
          errorType: error instanceof Error ? error.name : "UnknownError",
        }),
      );
    });
  }

  return sanitizeComplaint(updated);
};

export const deleteComplaintService = async (
  id: string,
  userId: string,
  userRole: string,
) => {
  const deleted = await complaintRepository.softDeleteComplaintAtomic(
    id,
    userId,
    userRole,
  );
  invalidateComplaintCaches(true);
  return deleted;
};
