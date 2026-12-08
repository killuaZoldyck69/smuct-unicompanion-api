import { Prisma } from "../../../generated/prisma/client";
import type { BookingStatus } from "../../constants/enums";
import { prisma } from "../../lib/prisma";
import { AppError } from "../../utils/AppError";
import {
  FIELD_BOOKING_SLOT_LOCK_KEY,
  FIELD_LIMITS,
  FIELD_SETTINGS_LOCK_KEY,
  buildFieldBookingCounts,
  fieldAdminUserSelect,
  fieldBookingScalarSelect,
  fieldPublicScheduleUserSelect,
  fieldSettingsSelect,
  type FieldBookingCounts,
} from "./field.domain";
import type {
  BookFieldPayload,
  UpdateFieldSettingsPayload,
} from "./field.schema";

interface LockedBookingStatusRow {
  id: string;
  userId: string;
  purpose: string;
  bookingDate: Date;
  startTime: Date;
  endTime: Date;
  status: BookingStatus;
  createdAt: Date;
  updatedAt: Date;
}

interface LockedBookingDeleteRow {
  id: string;
  userId: string;
  status: BookingStatus;
}

export const findFieldSettings = async (tx?: Prisma.TransactionClient) => {
  const db = tx ?? prisma;
  return db.fieldSetting.findFirst({
    orderBy: { id: "asc" },
    select: fieldSettingsSelect,
  });
};

export const getOrCreateFieldSettingsInDb = async () => {
  const existing = await findFieldSettings();
  if (existing) {
    return existing;
  }

  return prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(CAST(${FIELD_SETTINGS_LOCK_KEY} AS BIGINT))`;
    const lockedExisting = await findFieldSettings(tx);
    if (lockedExisting) {
      return lockedExisting;
    }
    return tx.fieldSetting.create({
      data: { isBookingOpen: true },
      select: fieldSettingsSelect,
    });
  });
};

export const updateFieldSettingsInDb = async (
  data: UpdateFieldSettingsPayload,
) => {
  return prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(CAST(${FIELD_SETTINGS_LOCK_KEY} AS BIGINT))`;
    const settings = await findFieldSettings(tx);
    if (!settings) {
      return tx.fieldSetting.create({
        data: {
          isBookingOpen: data.isBookingOpen ?? true,
          closedNotice: data.closedNotice ?? null,
        },
        select: fieldSettingsSelect,
      });
    }

    const patchData: Prisma.FieldSettingUpdateInput = {
      ...(data.isBookingOpen !== undefined
        ? { isBookingOpen: data.isBookingOpen }
        : {}),
      ...(data.closedNotice !== undefined
        ? { closedNotice: data.closedNotice }
        : {}),
    };

    return tx.fieldSetting.update({
      where: { id: settings.id },
      data: patchData,
      select: fieldSettingsSelect,
    });
  });
};

export const createFieldBookingAtomicInDb = async (
  userId: string,
  data: BookFieldPayload,
  now: Date = new Date(),
) => {
  return prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(CAST(${FIELD_BOOKING_SLOT_LOCK_KEY} AS BIGINT))`;

    const settings = await findFieldSettings(tx);
    if (settings && !settings.isBookingOpen) {
      throw new AppError(
        settings.closedNotice || "Field bookings are currently closed.",
        403,
      );
    }

    const activePendingCount = await tx.fieldBooking.count({
      where: {
        userId,
        status: "PENDING",
        endTime: { gt: now },
      },
    });
    if (activePendingCount >= FIELD_LIMITS.maxActivePendingPerUser) {
      throw new AppError(
        `You already have ${FIELD_LIMITS.maxActivePendingPerUser} active pending booking requests. Please wait for review or delete an existing pending request.`,
        409,
      );
    }

    const duplicatePendingBooking = await tx.fieldBooking.findFirst({
      where: {
        userId,
        status: "PENDING",
        startTime: { lt: data.endTime },
        endTime: { gt: data.startTime },
      },
      select: { id: true },
    });
    if (duplicatePendingBooking) {
      throw new AppError(
        "You already have a pending booking request for an overlapping time slot.",
        409,
      );
    }

    const conflictingBooking = await tx.fieldBooking.findFirst({
      where: {
        status: "APPROVED",
        startTime: { lt: data.endTime },
        endTime: { gt: data.startTime },
      },
      select: { id: true },
    });
    if (conflictingBooking) {
      throw new AppError(
        "Cannot request booking. This time slot overlaps with an already approved event.",
        409,
      );
    }

    return tx.fieldBooking.create({
      data: {
        userId,
        purpose: data.purpose,
        bookingDate: data.bookingDate,
        startTime: data.startTime,
        endTime: data.endTime,
      },
      select: fieldBookingScalarSelect,
    });
  });
};

export const updateBookingStatusAtomicInDb = async (
  id: string,
  status: "APPROVED" | "REJECTED",
  now: Date = new Date(),
) => {
  return prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(CAST(${FIELD_BOOKING_SLOT_LOCK_KEY} AS BIGINT))`;

    const lockedRows = await tx.$queryRaw<LockedBookingStatusRow[]>`
      SELECT "id", "userId", "purpose", "bookingDate", "startTime", "endTime", "status", "createdAt", "updatedAt"
      FROM "FieldBooking"
      WHERE "id" = ${id}
      FOR UPDATE
    `;
    const locked = lockedRows[0];
    if (!locked) {
      throw new AppError("Booking not found.", 404);
    }

    const lockedStart = new Date(locked.startTime);
    const lockedEnd = new Date(locked.endTime);

    if (locked.status === status) {
      return {
        booking: {
          id: locked.id,
          userId: locked.userId,
          purpose: locked.purpose,
          bookingDate: new Date(locked.bookingDate),
          startTime: lockedStart,
          endTime: lockedEnd,
          status: locked.status,
          createdAt: new Date(locked.createdAt),
          updatedAt: new Date(locked.updatedAt),
        },
        changed: false,
        previousStatus: locked.status,
      };
    }

    if (status === "APPROVED") {
      if (lockedStart.getTime() < now.getTime()) {
        throw new AppError(
          "Cannot approve a booking whose start time has already passed.",
          400,
        );
      }

      const conflictingBooking = await tx.fieldBooking.findFirst({
        where: {
          status: "APPROVED",
          id: { not: id },
          startTime: { lt: lockedEnd },
          endTime: { gt: lockedStart },
        },
        select: { id: true },
      });
      if (conflictingBooking) {
        throw new AppError(
          "Cannot approve. This time slot overlaps with an already approved booking.",
          409,
        );
      }
    }

    const updated = await tx.fieldBooking.update({
      where: { id },
      data: { status },
      select: fieldBookingScalarSelect,
    });

    return {
      booking: updated,
      changed: true,
      previousStatus: locked.status,
    };
  });
};

export const deleteBookingAtomicInDb = async (
  id: string,
  actorUserId: string,
  actorRole?: string,
) => {
  return prisma.$transaction(async (tx) => {
    const lockedRows = await tx.$queryRaw<LockedBookingDeleteRow[]>`
      SELECT "id", "userId", "status"
      FROM "FieldBooking"
      WHERE "id" = ${id}
      FOR UPDATE
    `;
    const locked = lockedRows[0];
    if (!locked) {
      throw new AppError("Booking not found.", 404);
    }

    const isAdmin = actorRole === "ADMIN";
    const isOwner = locked.userId === actorUserId;

    if (!isOwner && !isAdmin) {
      throw new AppError(
        "Unauthorized: You can only delete your own bookings.",
        403,
      );
    }

    if (!isAdmin && locked.status !== "PENDING") {
      throw new AppError(
        locked.status === "APPROVED"
          ? "Approved bookings cannot be deleted directly. Contact an administrator to cancel an approved slot."
          : "Rejected booking records cannot be deleted.",
        400,
      );
    }

    await tx.fieldBooking.delete({
      where: { id },
    });

    return locked;
  });
};

export const findBookingsByUserId = async (
  userId: string,
  filter?: { status?: BookingStatus },
  skip: number = 0,
  take: number = FIELD_LIMITS.defaultLimit,
) => {
  const where: Prisma.FieldBookingWhereInput = { userId };
  if (filter?.status) {
    where.status = filter.status;
  }

  const items = await prisma.fieldBooking.findMany({
    where,
    orderBy: [{ bookingDate: "desc" }, { startTime: "desc" }, { id: "desc" }],
    select: fieldBookingScalarSelect,
    skip,
    take,
  });

  const total =
    skip === 0 && items.length < take
      ? items.length
      : await prisma.fieldBooking.count({ where });

  return { items, total };
};

export const findAllBookings = async (
  filter: {
    status?: BookingStatus;
    search?: string;
    startDate?: Date;
    endDate?: Date;
  },
  skip: number = 0,
  take: number = FIELD_LIMITS.defaultLimit,
) => {
  const where: Prisma.FieldBookingWhereInput = {};

  if (filter.status) {
    where.status = filter.status;
  }

  if (filter.startDate || filter.endDate) {
    where.startTime = {
      ...(filter.startDate ? { gte: filter.startDate } : {}),
      ...(filter.endDate ? { lte: filter.endDate } : {}),
    };
  }

  if (filter.search) {
    const q = filter.search;
    where.OR = [
      { purpose: { contains: q, mode: "insensitive" } },
      { user: { name: { contains: q, mode: "insensitive" } } },
      { user: { email: { contains: q, mode: "insensitive" } } },
      {
        user: {
          studentProfile: { studentId: { contains: q, mode: "insensitive" } },
        },
      },
      {
        user: {
          teacherProfile: { teacherId: { contains: q, mode: "insensitive" } },
        },
      },
      {
        user: {
          studentProfile: {
            department: { contains: q, mode: "insensitive" },
          },
        },
      },
      {
        user: {
          teacherProfile: {
            department: { contains: q, mode: "insensitive" },
          },
        },
      },
    ];
  }

  const items = await prisma.fieldBooking.findMany({
    where,
    orderBy: [{ bookingDate: "desc" }, { startTime: "desc" }, { id: "desc" }],
    select: {
      ...fieldBookingScalarSelect,
      user: {
        select: fieldAdminUserSelect,
      },
    },
    skip,
    take,
  });

  const total =
    skip === 0 && items.length < take
      ? items.length
      : await prisma.fieldBooking.count({ where });

  return { items, total };
};

export const findBookingStatusCounts =
  async (): Promise<FieldBookingCounts> => {
    const statusGroups = await prisma.fieldBooking.groupBy({
      by: ["status"],
      _count: { _all: true },
    });
    return buildFieldBookingCounts(statusGroups);
  };

export const findApprovedSchedule = async (
  filter: { startUtc: Date; endUtc?: Date },
  take: number = FIELD_LIMITS.scheduleDefaultLimit,
) => {
  const where: Prisma.FieldBookingWhereInput = {
    status: "APPROVED",
    endTime: { gte: filter.startUtc },
    ...(filter.endUtc ? { startTime: { lte: filter.endUtc } } : {}),
  };

  return prisma.fieldBooking.findMany({
    where,
    select: {
      ...fieldBookingScalarSelect,
      user: {
        select: fieldPublicScheduleUserSelect,
      },
    },
    orderBy: [{ bookingDate: "asc" }, { startTime: "asc" }, { id: "asc" }],
    take,
  });
};
