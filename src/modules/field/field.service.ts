import { appCache } from "../../lib/cache";
import { AppError } from "../../utils/AppError";
import { createNotifications } from "../notification/notification.service";
import {
  FIELD_ADMIN_COUNTS_CACHE_KEY,
  FIELD_LIMITS,
  FIELD_SETTINGS_CACHE_KEY,
  normalizeFieldPagination,
  resolveScheduleDateWindow,
  truncateNotificationPurpose,
  validateScheduleDateRange,
  type FieldBookingCounts,
} from "./field.domain";
import * as fieldRepository from "./field.repository";
import type {
  BookFieldPayload,
  GetAllBookingsQuery,
  GetMyBookingsQuery,
  GetScheduleQuery,
  UpdateFieldSettingsPayload,
} from "./field.schema";

export const invalidateFieldSettingsCache = (): void => {
  appCache.del(FIELD_SETTINGS_CACHE_KEY);
};

export const invalidateFieldAdminCountsCache = (): void => {
  appCache.del(FIELD_ADMIN_COUNTS_CACHE_KEY);
};

export const getFieldSettingsService = async () => {
  return appCache.getOrSet(
    FIELD_SETTINGS_CACHE_KEY,
    () => fieldRepository.getOrCreateFieldSettingsInDb(),
    FIELD_LIMITS.settingsCacheTtlSeconds,
  );
};

export const updateFieldSettingsService = async (
  data: UpdateFieldSettingsPayload,
) => {
  const updated = await fieldRepository.updateFieldSettingsInDb(data);
  invalidateFieldSettingsCache();
  appCache.set(
    FIELD_SETTINGS_CACHE_KEY,
    updated,
    FIELD_LIMITS.settingsCacheTtlSeconds,
  );
  return updated;
};

export const bookFieldService = async (
  userId: string,
  data: BookFieldPayload,
) => {
  const booking = await fieldRepository.createFieldBookingAtomicInDb(
    userId,
    data,
  );
  invalidateFieldAdminCountsCache();
  return booking;
};

export const getMyBookingsService = async (
  userId: string,
  query?: GetMyBookingsQuery,
) => {
  const { page, limit, skip } = normalizeFieldPagination(
    query?.page,
    query?.limit,
  );

  const { items, total } = await fieldRepository.findBookingsByUserId(
    userId,
    { status: query?.status },
    skip,
    limit,
  );

  const totalPages = Math.ceil(total / limit) || 1;

  return {
    data: items,
    meta: {
      page,
      limit,
      total,
      totalPages,
      hasMore: page < totalPages,
    },
  };
};

export const getFieldBookingCountsService =
  async (): Promise<FieldBookingCounts> => {
    return appCache.getOrSet(
      FIELD_ADMIN_COUNTS_CACHE_KEY,
      () => fieldRepository.findBookingStatusCounts(),
      FIELD_LIMITS.adminCountsCacheTtlSeconds,
    );
  };

export const getAllBookingsService = async (query?: GetAllBookingsQuery) => {
  const { page, limit, skip } = normalizeFieldPagination(
    query?.page,
    query?.limit,
  );

  const [{ items, total }, counts] = await Promise.all([
    fieldRepository.findAllBookings(
      {
        status: query?.status,
        search: query?.search,
        startDate: query?.startDate,
        endDate: query?.endDate,
      },
      skip,
      limit,
    ),
    getFieldBookingCountsService(),
  ]);

  const totalPages = Math.ceil(total / limit) || 1;

  return {
    data: items,
    meta: {
      page,
      limit,
      total,
      totalPages,
      hasMore: page < totalPages,
      counts,
    },
  };
};

export const getApprovedScheduleService = async (query?: GetScheduleQuery) => {
  const window = resolveScheduleDateWindow(query);
  const rangeCheck = validateScheduleDateRange(window.startUtc, window.endUtc);
  if (!rangeCheck.valid) {
    throw new AppError(rangeCheck.message, 400);
  }

  const rawLimit = query?.limit ?? FIELD_LIMITS.scheduleDefaultLimit;
  const limit = Math.min(
    Math.max(1, Math.trunc(rawLimit)),
    FIELD_LIMITS.scheduleMaxLimit,
  );

  return fieldRepository.findApprovedSchedule(window, limit);
};

export const updateBookingStatusService = async (
  id: string,
  status: "APPROVED" | "REJECTED",
  actorId?: string,
) => {
  const result = await fieldRepository.updateBookingStatusAtomicInDb(
    id,
    status,
  );

  if (result.changed) {
    invalidateFieldAdminCountsCache();

    if (result.booking.userId !== actorId) {
      const safePurpose = truncateNotificationPurpose(result.booking.purpose);
      void createNotifications([result.booking.userId], {
        type: "BOOKING_STATUS",
        title: `Field booking ${status.toLowerCase()}`,
        body: `Your field booking for ${safePurpose} was ${status.toLowerCase()}.`,
        route: "/(tabs)/field-booking",
        dedupeKey: `field-booking:${result.booking.id}:${status}:${result.booking.updatedAt.getTime()}`,
      }).catch((err: unknown) => {
        console.error(
          JSON.stringify({
            level: "error",
            event: "field.status_notification_failed",
            bookingId: result.booking.id,
            errorType: err instanceof Error ? err.name : "UnknownError",
          }),
        );
      });
    }
  }

  return result.booking;
};

export const deleteBookingService = async (
  id: string,
  userId: string,
  userRole?: string,
) => {
  const deleted = await fieldRepository.deleteBookingAtomicInDb(
    id,
    userId,
    userRole,
  );
  invalidateFieldAdminCountsCache();
  return deleted;
};
