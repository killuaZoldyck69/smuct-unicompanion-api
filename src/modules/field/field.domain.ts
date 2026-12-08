import type { Prisma } from "../../../generated/prisma/client";
import type { BookingStatus } from "../../constants/enums";
import { getDhakaDayBoundsUtc } from "../hub/class-routine.domain";

export const FIELD_LIMITS = {
  purposeMin: 2,
  purposeMax: 250,
  notificationPurposeMax: 120,
  closedNoticeMax: 500,
  searchMax: 100,
  defaultPage: 1,
  maxPage: 200,
  defaultLimit: 20,
  maxLimit: 50,
  scheduleDefaultLimit: 100,
  scheduleMaxLimit: 150,
  scheduleMaxRangeDays: 90,
  minDurationMinutes: 30,
  maxDurationMinutes: 360,
  pastGraceMs: 5 * 60 * 1000,
  maxAdvanceDays: 30,
  maxActivePendingPerUser: 3,
  minYear: 2000,
  maxYear: 2100,
  settingsCacheTtlSeconds: 60,
  adminCountsCacheTtlSeconds: 30,
} as const;

export const FIELD_SETTINGS_CACHE_KEY = "field:settings";
export const FIELD_ADMIN_COUNTS_CACHE_KEY = "field:admin-counts";
export const FIELD_SETTINGS_LOCK_KEY = 710_001;
export const FIELD_BOOKING_SLOT_LOCK_KEY = 710_002;

export const ONE_DAY_MS = 24 * 60 * 60 * 1000;
const ISO_DATE_ONLY_REGEX = /^(\d{4})-(\d{2})-(\d{2})$/;
const ISO_TIMESTAMP_WITH_TZ_REGEX =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?(?:Z|([+-])(\d{2}):(\d{2}))$/;
const ASCII_CONTROL_REGEX = /[\u0000-\u001f\u007f]/g;
const MULTILINE_CONTROL_REGEX = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;

export const fieldSettingsSelect = {
  id: true,
  isBookingOpen: true,
  closedNotice: true,
  updatedAt: true,
} satisfies Prisma.FieldSettingSelect;

export const fieldBookingScalarSelect = {
  id: true,
  userId: true,
  purpose: true,
  bookingDate: true,
  startTime: true,
  endTime: true,
  status: true,
  createdAt: true,
  updatedAt: true,
} satisfies Prisma.FieldBookingSelect;

/**
 * Non-PII public schedule reserver projection (omits email, phoneNumber,
 * studentId, and teacherId for non-admin viewers).
 */
export const fieldPublicScheduleUserSelect = {
  id: true,
  name: true,
  image: true,
  role: true,
  studentProfile: {
    select: {
      department: true,
      program: true,
      batch: true,
      currentSemester: true,
      section: true,
    },
  },
  teacherProfile: {
    select: {
      designation: true,
      department: true,
      faculty: true,
      officeRoom: true,
    },
  },
} satisfies Prisma.UserSelect;

export const fieldAdminUserSelect = {
  id: true,
  name: true,
  email: true,
  image: true,
  role: true,
  phoneNumber: true,
  studentProfile: {
    select: {
      studentId: true,
      department: true,
      program: true,
      batch: true,
      currentSemester: true,
      section: true,
    },
  },
  teacherProfile: {
    select: {
      teacherId: true,
      designation: true,
      department: true,
      faculty: true,
      officeRoom: true,
    },
  },
} satisfies Prisma.UserSelect;

export interface FieldBookingCounts {
  all: number;
  pending: number;
  approved: number;
  rejected: number;
}

/**
 * Strips ASCII control characters and collapses internal whitespace/newlines to single spaces.
 */
export function collapseSingleLineText(value: string): string {
  return value.replace(ASCII_CONTROL_REGEX, " ").trim().replace(/\s+/g, " ");
}

/**
 * Normalizes line endings to `\n`, strips non-newline ASCII control characters,
 * and trims outer whitespace for multiline admin notices.
 */
export function sanitizeMultilineText(value: string): string {
  return value
    .replace(/\r\n?/g, "\n")
    .replace(MULTILINE_CONTROL_REGEX, " ")
    .trim();
}

/**
 * Normalizes and truncates booking purpose for push/inbox notification bodies.
 */
export function truncateNotificationPurpose(purpose: string): string {
  const clean = collapseSingleLineText(purpose);
  if (clean.length <= FIELD_LIMITS.notificationPurposeMax) {
    return clean;
  }
  return `${clean.slice(0, FIELD_LIMITS.notificationPurposeMax - 3).trimEnd()}...`;
}

function isValidCalendarYmd(year: number, month: number, day: number): boolean {
  if (year < FIELD_LIMITS.minYear || year > FIELD_LIMITS.maxYear) {
    return false;
  }
  const probe = new Date(Date.UTC(year, month - 1, day));
  return (
    probe.getUTCFullYear() === year &&
    probe.getUTCMonth() === month - 1 &&
    probe.getUTCDate() === day
  );
}

/**
 * Parses a full ISO-8601 timestamp with explicit timezone (`Z` or `±HH:MM`)
 * while rejecting calendar rollovers, bare dates, and timezone-less strings.
 */
export function parseStrictIsoTimestamp(raw: string | Date): Date | null {
  if (raw instanceof Date) {
    if (Number.isNaN(raw.getTime())) return null;
    const year = raw.getUTCFullYear();
    return year >= FIELD_LIMITS.minYear && year <= FIELD_LIMITS.maxYear
      ? raw
      : null;
  }

  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;

  const match = trimmed.match(ISO_TIMESTAMP_WITH_TZ_REGEX);
  if (!match) return null;

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = match[6] ? Number(match[6]) : 0;

  if (!isValidCalendarYmd(year, month, day)) return null;
  if (hour > 23 || minute > 59 || second > 59) return null;

  if (match[8] !== undefined) {
    const tzHours = Number(match[9]);
    const tzMinutes = Number(match[10]);
    if (tzHours > 14 || tzMinutes > 59 || (tzHours === 14 && tzMinutes > 0)) {
      return null;
    }
  }

  const parsed = new Date(trimmed);
  if (Number.isNaN(parsed.getTime())) return null;
  const parsedYear = parsed.getUTCFullYear();
  if (parsedYear < FIELD_LIMITS.minYear || parsedYear > FIELD_LIMITS.maxYear) {
    return null;
  }
  return parsed;
}

/**
 * Parses a date query string (`YYYY-MM-DD` or ISO-8601 timestamp with TZ) or Date
 * while rejecting calendar rollovers, slash dates, and timezone-less timestamps.
 */
export function parseStrictDateInput(raw: string | Date): Date | null {
  if (raw instanceof Date) {
    return parseStrictIsoTimestamp(raw);
  }

  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;

  const ymdMatch = trimmed.match(ISO_DATE_ONLY_REGEX);
  if (ymdMatch) {
    const year = Number(ymdMatch[1]);
    const month = Number(ymdMatch[2]);
    const day = Number(ymdMatch[3]);
    if (!isValidCalendarYmd(year, month, day)) return null;
    return new Date(Date.UTC(year, month - 1, day, 6, 0, 0));
  }

  return parseStrictIsoTimestamp(trimmed);
}

/**
 * Converts a date query value into inclusive Asia/Dhaka day start/end UTC timestamps.
 */
export function parseDhakaDateBoundary(
  raw: string | Date,
  bound: "start" | "end",
): Date | null {
  const parsed = parseStrictDateInput(raw);
  if (!parsed) return null;

  const bounds = getDhakaDayBoundsUtc(
    typeof raw === "string" && /^\d{4}-\d{2}-\d{2}$/.test(raw.trim())
      ? raw.trim()
      : parsed,
  );
  if (!bounds) return null;
  return bound === "start" ? bounds.startUtc : bounds.endUtc;
}

/**
 * Derives canonical bookingDate (noon Asia/Dhaka -> 06:00Z) from startTime.
 */
export function deriveCanonicalBookingDate(startTime: Date): Date {
  const bounds = getDhakaDayBoundsUtc(startTime);
  if (!bounds) {
    throw new Error("Invalid startTime for canonical bookingDate derivation.");
  }
  return bounds.canonicalDate;
}

/**
 * Checks whether startTime and endTime fall on the same Asia/Dhaka calendar day.
 */
export function isSameDhakaCalendarDay(startTime: Date, endTime: Date): boolean {
  const startBounds = getDhakaDayBoundsUtc(startTime);
  const endBounds = getDhakaDayBoundsUtc(endTime);
  if (!startBounds || !endBounds) return false;
  return (
    startBounds.year === endBounds.year &&
    startBounds.month === endBounds.month &&
    startBounds.day === endBounds.day
  );
}

export type BookingSlotValidationResult =
  | { valid: true; bookingDate: Date }
  | { valid: false; message: string; path: "startTime" | "endTime" };

/**
 * Validates booking slot chronology, past-time grace, same Dhaka day, duration (30m..6h),
 * and advance booking window (<= 30 days).
 */
export function validateBookingTimeSlot(
  startTime: Date,
  endTime: Date,
  now: Date = new Date(),
): BookingSlotValidationResult {
  if (endTime.getTime() <= startTime.getTime()) {
    return {
      valid: false,
      message: "End time must be after start time",
      path: "endTime",
    };
  }

  if (startTime.getTime() < now.getTime() - FIELD_LIMITS.pastGraceMs) {
    return {
      valid: false,
      message: "Cannot book a date or time that has already passed",
      path: "startTime",
    };
  }

  if (!isSameDhakaCalendarDay(startTime, endTime)) {
    return {
      valid: false,
      message: "Booking start and end times must be on the same day",
      path: "endTime",
    };
  }

  const durationMinutes =
    (endTime.getTime() - startTime.getTime()) / (60 * 1000);
  if (durationMinutes < FIELD_LIMITS.minDurationMinutes) {
    return {
      valid: false,
      message: `Booking duration must be at least ${FIELD_LIMITS.minDurationMinutes} minutes`,
      path: "endTime",
    };
  }
  if (durationMinutes > FIELD_LIMITS.maxDurationMinutes) {
    return {
      valid: false,
      message: `Booking duration cannot exceed ${FIELD_LIMITS.maxDurationMinutes / 60} hours`,
      path: "endTime",
    };
  }

  const todayBounds = getDhakaDayBoundsUtc(now);
  if (!todayBounds) {
    return {
      valid: false,
      message: "Invalid reference date",
      path: "startTime",
    };
  }
  const maxAllowedUtc =
    todayBounds.endUtc.getTime() + FIELD_LIMITS.maxAdvanceDays * ONE_DAY_MS;
  if (startTime.getTime() > maxAllowedUtc) {
    return {
      valid: false,
      message: `Cannot book more than ${FIELD_LIMITS.maxAdvanceDays} days in advance`,
      path: "startTime",
    };
  }

  return {
    valid: true,
    bookingDate: deriveCanonicalBookingDate(startTime),
  };
}

/**
 * Resolves public schedule UTC window, defaulting startUtc to the start of today in Asia/Dhaka.
 */
export function resolveScheduleDateWindow(
  query?: { startDate?: Date; endDate?: Date },
  now: Date = new Date(),
): { startUtc: Date; endUtc?: Date } {
  const todayBounds = getDhakaDayBoundsUtc(now);
  if (!todayBounds) {
    throw new Error("Invalid reference date for schedule window.");
  }
  return {
    startUtc: query?.startDate ?? todayBounds.startUtc,
    endUtc: query?.endDate,
  };
}

export function validateScheduleDateRange(
  startUtc: Date,
  endUtc?: Date,
): { valid: true } | { valid: false; message: string } {
  if (!endUtc) {
    return { valid: true };
  }
  if (endUtc.getTime() < startUtc.getTime()) {
    return { valid: false, message: "End date must be on or after start date" };
  }
  if (
    endUtc.getTime() - startUtc.getTime() >
    FIELD_LIMITS.scheduleMaxRangeDays * ONE_DAY_MS
  ) {
    return {
      valid: false,
      message: `Schedule date range cannot exceed ${FIELD_LIMITS.scheduleMaxRangeDays} days`,
    };
  }
  return { valid: true };
}

export function normalizeFieldPagination(
  page?: number,
  limit?: number,
): { page: number; limit: number; skip: number } {
  const safePage =
    typeof page === "number" && Number.isFinite(page) && page >= 1
      ? Math.min(Math.trunc(page), FIELD_LIMITS.maxPage)
      : FIELD_LIMITS.defaultPage;
  const safeLimit =
    typeof limit === "number" && Number.isFinite(limit) && limit >= 1
      ? Math.min(Math.trunc(limit), FIELD_LIMITS.maxLimit)
      : FIELD_LIMITS.defaultLimit;

  return {
    page: safePage,
    limit: safeLimit,
    skip: (safePage - 1) * safeLimit,
  };
}

export function buildFieldBookingCounts(
  groups: Array<{ status: BookingStatus; _count: { _all: number } }>,
): FieldBookingCounts {
  let all = 0;
  let pending = 0;
  let approved = 0;
  let rejected = 0;

  for (const group of groups) {
    const count = group._count._all;
    all += count;
    if (group.status === "PENDING") pending += count;
    else if (group.status === "APPROVED") approved += count;
    else if (group.status === "REJECTED") rejected += count;
  }

  return { all, pending, approved, rejected };
}
