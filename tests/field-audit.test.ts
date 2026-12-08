import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import type { NextFunction, Request, Response } from "express";

process.env.DATABASE_URL ??= "postgresql://user:pass@localhost:5432/testdb";
process.env.DIRECT_URL ??= "postgresql://user:pass@localhost:5432/testdb";
process.env.BETTER_AUTH_SECRET ??= "test-secret-minimum-32-characters-long";
process.env.BETTER_AUTH_URL ??= "http://localhost:5000";
process.env.FRONTEND_URL ??= "http://localhost:8081";
process.env.BREVO_API_KEY ??= "test-brevo-key";
process.env.EMAIL_FROM ??= "no-reply@example.com";
process.env.NODE_ENV ??= "test";

import { appCache } from "../src/lib/cache";
import { prisma } from "../src/lib/prisma";
import { requireAuth } from "../src/middleware/auth.middleware";
import { requireAdmin } from "../src/middleware/role.middleware";
import { getDhakaDayBoundsUtc } from "../src/modules/hub/class-routine.domain";
import {
  FIELD_ADMIN_COUNTS_CACHE_KEY,
  FIELD_LIMITS,
  FIELD_SETTINGS_CACHE_KEY,
  buildFieldBookingCounts,
  collapseSingleLineText,
  deriveCanonicalBookingDate,
  fieldAdminUserSelect,
  fieldPublicScheduleUserSelect,
  normalizeFieldPagination,
  parseDhakaDateBoundary,
  parseStrictDateInput,
  parseStrictIsoTimestamp,
  resolveScheduleDateWindow,
  sanitizeMultilineText,
  truncateNotificationPurpose,
  validateBookingTimeSlot,
  validateScheduleDateRange,
} from "../src/modules/field/field.domain";
import {
  bookFieldSchema,
  bookingIdParamSchema,
  getAllBookingsQuerySchema,
  getMyBookingsQuerySchema,
  getScheduleQuerySchema,
  updateBookingStatusSchema,
  updateFieldSettingsSchema,
} from "../src/modules/field/field.schema";
import {
  bookFieldService,
  deleteBookingService,
  getAllBookingsService,
  getApprovedScheduleService,
  getFieldSettingsService,
  getMyBookingsService,
  updateBookingStatusService,
  updateFieldSettingsService,
} from "../src/modules/field/field.service";
import {
  bookField,
  deleteBooking,
  getAllBookings,
  getApprovedSchedule,
  getFieldSettings,
  getMyBookings,
  updateBookingStatus,
  updateFieldSettings,
} from "../src/modules/field/field.controller";
import {
  fieldBookLimiter,
  fieldReadLimiter,
  fieldRoutes,
  fieldWriteLimiter,
  setFieldNoStoreHeaders,
} from "../src/modules/field/field.routes";

const VALID_UUID = "11111111-1111-4111-8111-111111111111";
const OTHER_UUID = "22222222-2222-4222-8222-222222222222";
const USER_ID_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const USER_ID_B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const ADMIN_ID = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const ONE_DAY_MS = 24 * 60 * 60 * 1000;

function readApiFile(relPath: string): string {
  return fs.readFileSync(path.resolve(process.cwd(), relPath), "utf8");
}

function getFutureDhakaSlot(daysAhead = 2, startHourDhaka = 14, durationHours = 2) {
  const futureInstant = new Date(Date.now() + daysAhead * ONE_DAY_MS);
  const bounds = getDhakaDayBoundsUtc(futureInstant);
  assert.ok(bounds);
  const startTime = new Date(bounds.startUtc.getTime() + startHourDhaka * 3_600_000);
  const endTime = new Date(startTime.getTime() + durationHours * 3_600_000);
  return { bounds, startTime, endTime };
}

function createMockRes() {
  const res: Record<string, unknown> & {
    statusCode: number;
    headers: Record<string, string | number>;
    body: unknown;
    setHeader: (k: string, v: string | number) => void;
    status: (code: number) => unknown;
    json: (payload: unknown) => unknown;
  } = {
    statusCode: 200,
    headers: {},
    body: undefined,
    setHeader(k: string, v: string | number) {
      this.headers[k] = v;
    },
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    json(payload: unknown) {
      this.body = payload;
      return this;
    },
  };
  return res;
}

function invokeLimiter(
  limiter: (req: Request, res: Response, next: NextFunction) => void,
  userId: string,
  ip = "203.0.113.10",
): Promise<{ blocked: boolean; statusCode: number }> {
  return new Promise((resolve) => {
    const res = createMockRes();
    res.json = (payload: unknown) => {
      res.body = payload;
      resolve({ blocked: true, statusCode: res.statusCode });
      return res;
    };
    const req = {
      ip,
      headers: {},
      socket: { remoteAddress: ip },
      user: { id: userId },
    } as unknown as Request;
    limiter(req, res as unknown as Response, () => {
      resolve({ blocked: false, statusCode: 200 });
    });
  });
}

test("API-16: field Zod schemas validate UUIDs, derive bookingDate server-side, enforce slot bounds, and reject malformed queries", () => {
  assert.equal(
    bookingIdParamSchema.safeParse({ params: { id: "not-a-uuid" } }).success,
    false,
  );
  assert.equal(
    bookingIdParamSchema.safeParse({ params: { id: VALID_UUID } }).success,
    true,
  );
  assert.equal(
    updateBookingStatusSchema.safeParse({
      params: { id: "bad" },
      body: { status: "APPROVED" },
    }).success,
    false,
  );

  // bookFieldSchema collapses newlines in purpose and ignores client bookingDate override
  const { bounds, startTime, endTime } = getFutureDhakaSlot(2, 14, 2);
  const parsedBook = bookFieldSchema.parse({
    body: {
      purpose: "  Inter-Dept\n\tFootball   Match  ",
      bookingDate: "2020-01-01T00:00:00.000Z",
      startTime: startTime.toISOString(),
      endTime: endTime.toISOString(),
    },
  });
  assert.equal(parsedBook.body.purpose, "Inter-Dept Football Match");
  assert.equal(
    parsedBook.body.bookingDate.toISOString(),
    bounds.canonicalDate.toISOString(),
  );

  // Duration < 30m or > 6h rejected
  const shortEnd = new Date(startTime.getTime() + 15 * 60 * 1000);
  assert.equal(
    bookFieldSchema.safeParse({
      body: {
        purpose: "Quick warm-up",
        startTime: startTime.toISOString(),
        endTime: shortEnd.toISOString(),
      },
    }).success,
    false,
  );
  const longEnd = new Date(startTime.getTime() + 7 * 60 * 60 * 1000);
  assert.equal(
    bookFieldSchema.safeParse({
      body: {
        purpose: "All day match",
        startTime: startTime.toISOString(),
        endTime: longEnd.toISOString(),
      },
    }).success,
    false,
  );

  // Cross-Dhaka-midnight slot rejected
  const lateStart = new Date(bounds.startUtc.getTime() + 22 * 3_600_000);
  const nextDayEnd = new Date(lateStart.getTime() + 3 * 3_600_000);
  assert.equal(
    bookFieldSchema.safeParse({
      body: {
        purpose: "Night tournament",
        startTime: lateStart.toISOString(),
        endTime: nextDayEnd.toISOString(),
      },
    }).success,
    false,
  );

  // > 30 days in advance rejected
  const farSlot = getFutureDhakaSlot(35, 10, 2);
  assert.equal(
    bookFieldSchema.safeParse({
      body: {
        purpose: "Far future match",
        startTime: farSlot.startTime.toISOString(),
        endTime: farSlot.endTime.toISOString(),
      },
    }).success,
    false,
  );

  // Past slot rejected
  const pastStart = new Date(Date.now() - 2 * 3_600_000);
  const pastEnd = new Date(Date.now() - 3_600_000);
  assert.equal(
    bookFieldSchema.safeParse({
      body: {
        purpose: "Expired match",
        startTime: pastStart.toISOString(),
        endTime: pastEnd.toISOString(),
      },
    }).success,
    false,
  );

  // updateFieldSettingsSchema normalizes blank -> null, enforces <= 500, rejects empty {}
  assert.equal(updateFieldSettingsSchema.safeParse({ body: {} }).success, false);
  const settingsBlank = updateFieldSettingsSchema.parse({
    body: { isBookingOpen: true, closedNotice: "   \n  " },
  });
  assert.equal(settingsBlank.body.closedNotice, null);
  assert.equal(
    updateFieldSettingsSchema.safeParse({
      body: { closedNotice: "x".repeat(FIELD_LIMITS.closedNoticeMax + 1) },
    }).success,
    false,
  );

  // Query schemas reject arrays, rollovers, inverted dates, and oversized pages/limits
  assert.equal(
    getMyBookingsQuerySchema.safeParse({ query: { status: "all", page: "2", limit: "25" } })
      .success,
    true,
  );
  const normalizedMy = getMyBookingsQuerySchema.parse({
    query: { status: "all", page: "", limit: "" },
  });
  assert.equal(normalizedMy.query.status, undefined);
  assert.equal(normalizedMy.query.page, 1);
  assert.equal(normalizedMy.query.limit, 20);

  assert.equal(
    getAllBookingsQuerySchema.safeParse({ query: { search: ["a", "b"] } }).success,
    false,
  );
  assert.equal(
    getAllBookingsQuerySchema.safeParse({ query: { page: "201" } }).success,
    false,
  );
  assert.equal(
    getAllBookingsQuerySchema.safeParse({ query: { limit: "51" } }).success,
    false,
  );
  assert.equal(
    getAllBookingsQuerySchema.safeParse({ query: { startDate: "2026-02-31" } })
      .success,
    false,
  );
  assert.equal(
    getAllBookingsQuerySchema.safeParse({
      query: { startDate: "2026-12-10", endDate: "2026-12-09" },
    }).success,
    false,
  );
  assert.equal(
    getScheduleQuerySchema.safeParse({ query: { limit: "151" } }).success,
    false,
  );
  assert.equal(
    getScheduleQuerySchema.safeParse({
      query: { startDate: "2026-01-01", endDate: "2026-06-01" },
    }).success,
    false,
  );
  assert.equal(
    getScheduleQuerySchema.safeParse({
      query: { startDate: "2026-01-01", endDate: "2026-02-15", limit: "100" },
    }).success,
    true,
  );
});

test("API-8: per-user field rate limiters isolate distinct users behind shared campus NAT IP", async () => {
  const natIp = "198.51.100.77";
  for (let i = 0; i < 10; i++) {
    const resA = await invokeLimiter(fieldBookLimiter, USER_ID_A, natIp);
    assert.equal(resA.blocked, false);
  }
  const blockedA = await invokeLimiter(fieldBookLimiter, USER_ID_A, natIp);
  assert.equal(blockedA.blocked, true);
  assert.equal(blockedA.statusCode, 429);

  // Distinct user behind the exact same campus IP must remain unaffected
  const userB = await invokeLimiter(fieldBookLimiter, USER_ID_B, natIp);
  assert.equal(userB.blocked, false);

  const readB = await invokeLimiter(fieldReadLimiter, USER_ID_B, natIp);
  const writeB = await invokeLimiter(fieldWriteLimiter, USER_ID_B, natIp);
  assert.equal(readB.blocked, false);
  assert.equal(writeB.blocked, false);
});

test("API-21: public schedule user projection omits PII while router enforces private no-store headers", () => {
  const pubUser = fieldPublicScheduleUserSelect as Record<string, unknown>;
  assert.equal("email" in pubUser, false);
  assert.equal("phoneNumber" in pubUser, false);
  const pubStudent = (pubUser.studentProfile as { select: Record<string, unknown> })
    .select;
  const pubTeacher = (pubUser.teacherProfile as { select: Record<string, unknown> })
    .select;
  assert.equal("studentId" in pubStudent, false);
  assert.equal("teacherId" in pubTeacher, false);

  const adminUser = fieldAdminUserSelect as Record<string, unknown>;
  assert.equal(adminUser.email, true);
  assert.equal(adminUser.phoneNumber, true);

  const res = createMockRes();
  let nextCalled = false;
  setFieldNoStoreHeaders({} as Request, res as unknown as Response, () => {
    nextCalled = true;
  });
  assert.equal(nextCalled, true);
  assert.equal(res.headers["Cache-Control"], "private, no-store");
  assert.ok(
    fieldRoutes.stack.some(
      (layer: { handle?: unknown }) => layer.handle === setFieldNoStoreHeaders,
    ),
  );
});

test("Domain helpers: Dhaka calendar date boundaries, schedule default window, truncation, and counts hold", () => {
  // 2026-12-08T23:00:00.000Z is 2026-12-09 05:00 in Asia/Dhaka (UTC+6)
  const earlyDhaka = new Date("2026-12-08T23:00:00.000Z");
  const canonical = deriveCanonicalBookingDate(earlyDhaka);
  assert.equal(canonical.toISOString(), "2026-12-09T06:00:00.000Z");

  assert.equal(parseStrictDateInput("2026-02-29"), null);
  assert.equal(parseStrictDateInput("2026-02-28T10:00:00.000Z") !== null, true);

  const startBound = parseDhakaDateBoundary("2026-12-09", "start");
  const endBound = parseDhakaDateBoundary("2026-12-09", "end");
  assert.equal(startBound?.toISOString(), "2026-12-08T18:00:00.000Z");
  assert.equal(endBound?.toISOString(), "2026-12-09T17:59:59.999Z");

  const refNow = new Date("2026-12-09T10:00:00.000Z");
  const defaultWindow = resolveScheduleDateWindow({}, refNow);
  assert.equal(defaultWindow.startUtc.toISOString(), "2026-12-08T18:00:00.000Z");
  assert.equal(defaultWindow.endUtc, undefined);

  const longPurpose = `  Football\n${"A".repeat(150)}  `;
  const truncated = truncateNotificationPurpose(longPurpose);
  assert.equal(truncated.length, FIELD_LIMITS.notificationPurposeMax);
  assert.equal(truncated.endsWith("..."), true);
  assert.equal(collapseSingleLineText("a\n\tb\r\nc"), "a b c");

  const counts = buildFieldBookingCounts([
    { status: "PENDING", _count: { _all: 4 } },
    { status: "APPROVED", _count: { _all: 7 } },
    { status: "REJECTED", _count: { _all: 2 } },
  ]);
  assert.deepEqual(counts, { all: 13, pending: 4, approved: 7, rejected: 2 });

  const pageNorm = normalizeFieldPagination(3, 25);
  assert.deepEqual(pageNorm, { page: 3, limit: 25, skip: 50 });

  const slotCheck = validateBookingTimeSlot(
    new Date("2026-12-10T08:00:00.000Z"),
    new Date("2026-12-10T10:00:00.000Z"),
    new Date("2026-12-09T10:00:00.000Z"),
  );
  assert.equal(slotCheck.valid, true);
});

test("F2 & F6 runtime behavior: atomic booking creation, status updates, deletion rules, and cache invalidation hold", async () => {
  appCache.clear();

  const prismaAny = prisma as unknown as {
    $transaction: typeof prisma.$transaction;
    fieldBooking: {
      findMany: typeof prisma.fieldBooking.findMany;
      count: typeof prisma.fieldBooking.count;
      groupBy: typeof prisma.fieldBooking.groupBy;
    };
    fieldSetting: {
      findFirst: typeof prisma.fieldSetting.findFirst;
    };
    notification: {
      createManyAndReturn: typeof prisma.notification.createManyAndReturn;
    };
  };

  const origTransaction = prismaAny.$transaction;
  const origBookingFindMany = prismaAny.fieldBooking.findMany;
  const origBookingCount = prismaAny.fieldBooking.count;
  const origBookingGroupBy = prismaAny.fieldBooking.groupBy;
  const origSettingFindFirst = prismaAny.fieldSetting.findFirst;
  const origNotifCreateMany = prismaAny.notification.createManyAndReturn;

  try {
    // 1. Settings cache via appCache.getOrSet + updateFieldSettingsService refresh
    let settingsFindCount = 0;
    const baseSettings = {
      id: VALID_UUID,
      isBookingOpen: true,
      closedNotice: null,
      updatedAt: new Date(),
    };
    prismaAny.fieldSetting.findFirst = (async () => {
      settingsFindCount++;
      return baseSettings;
    }) as typeof prisma.fieldSetting.findFirst;

    const s1 = await getFieldSettingsService();
    const s2 = await getFieldSettingsService();
    assert.equal(s1.id, VALID_UUID);
    assert.equal(s2.id, VALID_UUID);
    assert.equal(settingsFindCount, 1);

    prismaAny.$transaction = (async (fn: (tx: unknown) => Promise<unknown>) => {
      const txMock = {
        $executeRaw: async () => 1,
        fieldSetting: {
          findFirst: async () => baseSettings,
          update: async ({ data }: { data: Record<string, unknown> }) => ({
            ...baseSettings,
            ...data,
          }),
        },
      };
      return fn(txMock);
    }) as typeof prisma.$transaction;

    const updatedSettings = await updateFieldSettingsService({
      isBookingOpen: false,
      closedNotice: "Rainy ground",
    });
    assert.equal(updatedSettings.isBookingOpen, false);
    assert.equal(
      appCache.get<{ closedNotice: string | null }>(FIELD_SETTINGS_CACHE_KEY)
        ?.closedNotice,
      "Rainy ground",
    );

    // 2. bookFieldService: closed ground (403), pending cap (409), overlap (409), success + cache invalidation
    const { bounds, startTime, endTime } = getFutureDhakaSlot(3, 15, 2);
    const bookPayload = {
      purpose: "CSE Cricket Practice",
      bookingDate: bounds.canonicalDate,
      startTime,
      endTime,
    };

    let mockSettingOpen = false;
    let mockPendingCount = 0;
    let mockOverlapExists = false;

    prismaAny.$transaction = (async (fn: (tx: unknown) => Promise<unknown>) => {
      const txMock = {
        $executeRaw: async () => 1,
        fieldSetting: {
          findFirst: async () => ({
            id: VALID_UUID,
            isBookingOpen: mockSettingOpen,
            closedNotice: "Maintenance today",
            updatedAt: new Date(),
          }),
        },
        fieldBooking: {
          count: async () => mockPendingCount,
          findFirst: async () => (mockOverlapExists ? { id: OTHER_UUID } : null),
          create: async ({ data }: { data: Record<string, unknown> }) => ({
            id: VALID_UUID,
            ...data,
            status: "PENDING",
            createdAt: new Date(),
            updatedAt: new Date(),
          }),
        },
      };
      return fn(txMock);
    }) as typeof prisma.$transaction;

    await assert.rejects(
      () => bookFieldService(USER_ID_A, bookPayload),
      (err: { statusCode?: number; message?: string }) =>
        err.statusCode === 403 && err.message === "Maintenance today",
    );

    mockSettingOpen = true;
    mockPendingCount = 3;
    await assert.rejects(
      () => bookFieldService(USER_ID_A, bookPayload),
      (err: { statusCode?: number }) => err.statusCode === 409,
    );

    mockPendingCount = 1;
    mockOverlapExists = true;
    await assert.rejects(
      () => bookFieldService(USER_ID_A, bookPayload),
      (err: { statusCode?: number }) => err.statusCode === 409,
    );

    mockOverlapExists = false;
    appCache.set(FIELD_ADMIN_COUNTS_CACHE_KEY, {
      all: 1,
      pending: 1,
      approved: 0,
      rejected: 0,
    });
    const created = await bookFieldService(USER_ID_A, bookPayload);
    assert.equal(created.status, "PENDING");
    assert.equal(appCache.get(FIELD_ADMIN_COUNTS_CACHE_KEY), undefined);

    // 3. updateBookingStatusService: idempotent no-op (single FOR UPDATE query), past approval 400, overlap 409, notification & self-skip
    let lockedBooking: {
      id: string;
      userId: string;
      purpose: string;
      bookingDate: Date;
      startTime: Date;
      endTime: Date;
      status: "PENDING" | "APPROVED" | "REJECTED";
      createdAt: Date;
      updatedAt: Date;
    } | null = {
      id: VALID_UUID,
      userId: USER_ID_A,
      purpose: "Football Friendly",
      bookingDate: bounds.canonicalDate,
      startTime,
      endTime,
      status: "APPROVED",
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    let approveOverlap = false;
    let findUniqueOrThrowCalled = false;
    const notifCalls: unknown[] = [];
    prismaAny.notification.createManyAndReturn = (async (args: unknown) => {
      notifCalls.push(args);
      return [];
    }) as typeof prisma.notification.createManyAndReturn;

    prismaAny.$transaction = (async (fn: (tx: unknown) => Promise<unknown>) => {
      const txMock = {
        $executeRaw: async () => 1,
        $queryRaw: async () => (lockedBooking ? [lockedBooking] : []),
        fieldBooking: {
          findUniqueOrThrow: async () => {
            findUniqueOrThrowCalled = true;
            return lockedBooking;
          },
          findFirst: async () => (approveOverlap ? { id: OTHER_UUID } : null),
          update: async ({ data }: { data: { status: "APPROVED" | "REJECTED" } }) => ({
            ...lockedBooking,
            status: data.status,
          }),
        },
      };
      return fn(txMock);
    }) as typeof prisma.$transaction;

    // Idempotent no-op preserves cache, sends no notification, and avoids findUniqueOrThrow
    appCache.set(FIELD_ADMIN_COUNTS_CACHE_KEY, {
      all: 2,
      pending: 0,
      approved: 2,
      rejected: 0,
    });
    const noopResult = await updateBookingStatusService(
      VALID_UUID,
      "APPROVED",
      ADMIN_ID,
    );
    assert.equal(noopResult.id, VALID_UUID);
    assert.equal(findUniqueOrThrowCalled, false);
    assert.notEqual(appCache.get(FIELD_ADMIN_COUNTS_CACHE_KEY), undefined);
    assert.equal(notifCalls.length, 0);

    // Past approval blocked (400)
    lockedBooking = {
      id: VALID_UUID,
      userId: USER_ID_A,
      purpose: "Past Game",
      bookingDate: bounds.canonicalDate,
      startTime: new Date(Date.now() - 3_600_000),
      endTime: new Date(Date.now() - 1_800_000),
      status: "PENDING",
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    await assert.rejects(
      () => updateBookingStatusService(VALID_UUID, "APPROVED", ADMIN_ID),
      (err: { statusCode?: number }) => err.statusCode === 400,
    );

    // Overlap approval blocked (409)
    lockedBooking = {
      id: VALID_UUID,
      userId: USER_ID_A,
      purpose: "Overlap Game",
      bookingDate: bounds.canonicalDate,
      startTime,
      endTime,
      status: "PENDING",
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    approveOverlap = true;
    await assert.rejects(
      () => updateBookingStatusService(VALID_UUID, "APPROVED", ADMIN_ID),
      (err: { statusCode?: number }) => err.statusCode === 409,
    );

    // Valid approval invalidates cache and sends single notification when actor !== owner
    approveOverlap = false;
    await updateBookingStatusService(VALID_UUID, "APPROVED", ADMIN_ID);
    assert.equal(appCache.get(FIELD_ADMIN_COUNTS_CACHE_KEY), undefined);
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(notifCalls.length, 1);

    // Self-approval skips self-notification
    lockedBooking = { ...lockedBooking, userId: ADMIN_ID, status: "PENDING" };
    await updateBookingStatusService(VALID_UUID, "APPROVED", ADMIN_ID);
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(notifCalls.length, 1);

    // 4. deleteBookingService: non-owner 403, non-admin non-PENDING 400, owner PENDING & admin ANY succeed
    let deleteTarget: { id: string; userId: string; status: "PENDING" | "APPROVED" | "REJECTED" } | null = {
      id: VALID_UUID,
      userId: USER_ID_A,
      status: "APPROVED",
    };
    let deletedIds: string[] = [];

    prismaAny.$transaction = (async (fn: (tx: unknown) => Promise<unknown>) => {
      const txMock = {
        $queryRaw: async () => (deleteTarget ? [deleteTarget] : []),
        fieldBooking: {
          delete: async ({ where }: { where: { id: string } }) => {
            deletedIds.push(where.id);
            return deleteTarget;
          },
        },
      };
      return fn(txMock);
    }) as typeof prisma.$transaction;

    await assert.rejects(
      () => deleteBookingService(VALID_UUID, USER_ID_B, "STUDENT"),
      (err: { statusCode?: number }) => err.statusCode === 403,
    );
    await assert.rejects(
      () => deleteBookingService(VALID_UUID, USER_ID_A, "STUDENT"),
      (err: { statusCode?: number }) => err.statusCode === 400,
    );

    deleteTarget = { id: VALID_UUID, userId: USER_ID_A, status: "PENDING" };
    await deleteBookingService(VALID_UUID, USER_ID_A, "STUDENT");
    assert.deepEqual(deletedIds, [VALID_UUID]);

    deleteTarget = { id: OTHER_UUID, userId: USER_ID_A, status: "APPROVED" };
    await deleteBookingService(OTHER_UUID, ADMIN_ID, "ADMIN");
    assert.deepEqual(deletedIds, [VALID_UUID, OTHER_UUID]);

    // 5. getAllBookingsService skips page-1 count() when items < limit and caches counts
    let countCalls = 0;
    let groupByCalls = 0;
    prismaAny.fieldBooking.findMany = (async () => [
      {
        id: VALID_UUID,
        userId: USER_ID_A,
        purpose: "Tennis",
        bookingDate: bounds.canonicalDate,
        startTime,
        endTime,
        status: "PENDING",
        createdAt: new Date(),
        updatedAt: new Date(),
        user: null,
      },
    ]) as unknown as typeof prisma.fieldBooking.findMany;
    prismaAny.fieldBooking.count = (async () => {
      countCalls++;
      return 1;
    }) as typeof prisma.fieldBooking.count;
    prismaAny.fieldBooking.groupBy = (async () => {
      groupByCalls++;
      return [{ status: "PENDING", _count: { _all: 1 } }];
    }) as unknown as typeof prisma.fieldBooking.groupBy;

    const adminRes1 = await getAllBookingsService({ page: 1, limit: 20 });
    const adminRes2 = await getAllBookingsService({ page: 1, limit: 20 });
    assert.equal(adminRes1.meta.total, 1);
    assert.equal(adminRes2.meta.counts.pending, 1);
    assert.equal(countCalls, 0);
    assert.equal(groupByCalls, 1);

    // 6. getApprovedScheduleService enforces today startUtc by default
    let capturedWhere: Record<string, unknown> | undefined;
    prismaAny.fieldBooking.findMany = (async (args: { where?: Record<string, unknown> }) => {
      capturedWhere = args.where;
      return [];
    }) as unknown as typeof prisma.fieldBooking.findMany;
    await getApprovedScheduleService({ limit: 50 });
    assert.equal(capturedWhere?.status, "APPROVED");
    assert.ok((capturedWhere?.endTime as { gte?: Date })?.gte instanceof Date);
  } finally {
    appCache.clear();
    prismaAny.$transaction = origTransaction;
    prismaAny.fieldBooking.findMany = origBookingFindMany;
    prismaAny.fieldBooking.count = origBookingCount;
    prismaAny.fieldBooking.groupBy = origBookingGroupBy;
    prismaAny.fieldSetting.findFirst = origSettingFindFirst;
    prismaAny.notification.createManyAndReturn = origNotifCreateMany;
  }
});

test("Source & Prisma guards: advisory locks, FOR UPDATE, appCache, zero any casts, and composite indexes hold", () => {
  const repoSrc = readApiFile("src/modules/field/field.repository.ts");
  const serviceSrc = readApiFile("src/modules/field/field.service.ts");
  const controllerSrc = readApiFile("src/modules/field/field.controller.ts");
  const routesSrc = readApiFile("src/modules/field/field.routes.ts");
  const schemaSrc = readApiFile("prisma/schema/services.prisma");
  const migrationSrc = readApiFile(
    "prisma/migrations/20261208020000_add_field_booking_composite_indexes/migration.sql",
  );

  assert.equal(repoSrc.includes("pg_advisory_xact_lock"), true);
  assert.equal(repoSrc.includes("FOR UPDATE"), true);
  assert.equal(repoSrc.includes("findApprovedFutureSchedule"), false);
  assert.equal(serviceSrc.includes("appCache.getOrSet"), true);
  assert.equal(serviceSrc.includes("cachedSettings"), false);
  assert.equal(routesSrc.includes("requireRole(\"STUDENT\", \"TEACHER\")"), true);
  assert.equal(routesSrc.includes("requireAdmin"), true);

  for (const [label, src] of [
    ["field.repository.ts", repoSrc],
    ["field.service.ts", serviceSrc],
    ["field.controller.ts", controllerSrc],
  ] as const) {
    assert.equal(
      /\bany\b/.test(src),
      false,
      `${label} must not contain any casts or annotations`,
    );
  }

  for (const idx of [
    "@@index([status, startTime, endTime])",
    "@@index([userId, bookingDate(sort: Desc), startTime(sort: Desc), id(sort: Desc)])",
    "@@index([userId, status, bookingDate(sort: Desc), startTime(sort: Desc), id(sort: Desc)])",
    "@@index([bookingDate(sort: Desc), startTime(sort: Desc), id(sort: Desc)])",
    "@@index([status, bookingDate(sort: Desc), startTime(sort: Desc), id(sort: Desc)])",
  ]) {
    assert.equal(schemaSrc.includes(idx), true, `Missing Prisma index: ${idx}`);
  }

  assert.equal(
    migrationSrc.includes("FieldBooking_status_startTime_endTime_idx"),
    true,
  );
  assert.equal(
    migrationSrc.includes("FieldBooking_status_bookingDate_startTime_id_idx"),
    true,
  );
});

test("Multi-lens S1-S3 & U1-U2: strict ISO timestamps, 90d schedule cap, multiline closedNotice, single-write init, same-user pending overlap & delete copy", async () => {
  appCache.clear();

  // S1: exact 90-day inclusive window allowed (2026-01-01..2026-03-31); 91st day (2026-04-01) rejected
  assert.equal(
    getScheduleQuerySchema.safeParse({
      query: { startDate: "2026-01-01", endDate: "2026-03-31" },
    }).success,
    true,
  );
  assert.equal(
    getScheduleQuerySchema.safeParse({
      query: { startDate: "2026-01-01", endDate: "2026-04-01" },
    }).success,
    false,
  );
  assert.equal(
    validateScheduleDateRange(
      new Date("2026-01-01T00:00:00.000Z"),
      new Date("2026-01-01T00:00:00.000Z"),
    ).valid,
    true,
  );

  // S1: endDate-only query exceeding 90 days from today blocked in getApprovedScheduleService
  const farEndDate = new Date(Date.now() + 120 * ONE_DAY_MS);
  await assert.rejects(
    () => getApprovedScheduleService({ endDate: farEndDate, limit: 50 }),
    (err: { statusCode?: number; message?: string }) =>
      err.statusCode === 400 && Boolean(err.message?.includes("90 days")),
  );

  // S2: bare date, timezone-less timestamp, and slash date rejected
  assert.equal(parseStrictIsoTimestamp("2026-12-10"), null);
  assert.equal(parseStrictIsoTimestamp("2026-12-10T14:00:00"), null);
  assert.equal(parseStrictIsoTimestamp("02/31/2026"), null);
  assert.equal(parseStrictDateInput("02/31/2026"), null);
  assert.notEqual(parseStrictIsoTimestamp("2026-12-10T14:00:00+06:00"), null);

  assert.equal(
    bookFieldSchema.safeParse({
      body: {
        purpose: "Football",
        startTime: "2026-12-10T14:00:00",
        endTime: "2026-12-10T16:00:00",
      },
    }).success,
    false,
  );
  assert.equal(
    getAllBookingsQuerySchema.safeParse({
      query: { startDate: "02/31/2026" },
    }).success,
    false,
  );

  // U1: updateFieldSettingsSchema preserves intentional newlines while stripping control chars
  const multilineParsed = updateFieldSettingsSchema.parse({
    body: {
      isBookingOpen: false,
      closedNotice: "  Line 1\r\nLine 2\u0007  ",
    },
  });
  assert.equal(multilineParsed.body.closedNotice, "Line 1\nLine 2");
  assert.equal(sanitizeMultilineText("  A\r\nB\u0000C  "), "A\nB C");

  const prismaAny = prisma as unknown as {
    $transaction: typeof prisma.$transaction;
  };
  const origTransaction = prismaAny.$transaction;

  try {
    // S3: single-write updateFieldSettingsInDb when no settings row exists
    let createCalls = 0;
    let updateCalls = 0;
    prismaAny.$transaction = (async (fn: (tx: unknown) => Promise<unknown>) => {
      const txMock = {
        $executeRaw: async () => 1,
        fieldSetting: {
          findFirst: async () => null,
          create: async ({ data }: { data: Record<string, unknown> }) => {
            createCalls++;
            return {
              id: VALID_UUID,
              isBookingOpen: data.isBookingOpen,
              closedNotice: data.closedNotice ?? null,
              updatedAt: new Date(),
            };
          },
          update: async () => {
            updateCalls++;
            return null;
          },
        },
      };
      return fn(txMock);
    }) as typeof prisma.$transaction;

    const initialized = await updateFieldSettingsService({
      isBookingOpen: false,
      closedNotice: "Line 1\nLine 2",
    });
    assert.equal(createCalls, 1);
    assert.equal(updateCalls, 0);
    assert.equal(initialized.closedNotice, "Line 1\nLine 2");

    // S3: same-user overlapping PENDING booking rejected (409)
    const { bounds, startTime, endTime } = getFutureDhakaSlot(2, 14, 2);
    prismaAny.$transaction = (async (fn: (tx: unknown) => Promise<unknown>) => {
      let findFirstCall = 0;
      const txMock = {
        $executeRaw: async () => 1,
        fieldSetting: {
          findFirst: async () => ({
            id: VALID_UUID,
            isBookingOpen: true,
            closedNotice: null,
            updatedAt: new Date(),
          }),
        },
        fieldBooking: {
          count: async () => 1,
          findFirst: async () => {
            findFirstCall++;
            return findFirstCall === 1 ? { id: OTHER_UUID } : null;
          },
        },
      };
      return fn(txMock);
    }) as typeof prisma.$transaction;

    await assert.rejects(
      () =>
        bookFieldService(USER_ID_A, {
          purpose: "Duplicate slot",
          bookingDate: bounds.canonicalDate,
          startTime,
          endTime,
        }),
      (err: { statusCode?: number; message?: string }) =>
        err.statusCode === 409 &&
        Boolean(err.message?.includes("pending booking request")),
    );

    // U2: distinct error copy for APPROVED vs REJECTED non-admin deletes
    let targetStatus: "APPROVED" | "REJECTED" = "APPROVED";
    prismaAny.$transaction = (async (fn: (tx: unknown) => Promise<unknown>) => {
      const txMock = {
        $queryRaw: async () => [
          { id: VALID_UUID, userId: USER_ID_A, status: targetStatus },
        ],
        fieldBooking: { delete: async () => null },
      };
      return fn(txMock);
    }) as typeof prisma.$transaction;

    await assert.rejects(
      () => deleteBookingService(VALID_UUID, USER_ID_A, "STUDENT"),
      (err: { statusCode?: number; message?: string }) =>
        err.statusCode === 400 &&
        Boolean(err.message?.includes("Approved bookings cannot be deleted")),
    );
    targetStatus = "REJECTED";
    await assert.rejects(
      () => deleteBookingService(VALID_UUID, USER_ID_A, "STUDENT"),
      (err: { statusCode?: number; message?: string }) =>
        err.statusCode === 400 &&
        err.message === "Rejected booking records cannot be deleted.",
    );
  } finally {
    appCache.clear();
    prismaAny.$transaction = origTransaction;
  }
});

test("Q2: fail-closed 401 controllers, full route stack guards, my-bookings count skip, cache preservation, and notification isolation hold", async () => {
  appCache.clear();

  // 1. Fail-closed 401 across all 8 controllers when req.user is absent
  const controllers = [
    getFieldSettings,
    updateFieldSettings,
    bookField,
    getMyBookings,
    getAllBookings,
    getApprovedSchedule,
    updateBookingStatus,
    deleteBooking,
  ];
  for (const handler of controllers) {
    await new Promise<void>((resolve, reject) => {
      const res = createMockRes();
      const req = { body: {}, query: {}, params: { id: VALID_UUID } } as unknown as Request;
      handler(req, res as unknown as Response, (err?: unknown) => {
        try {
          assert.ok(err && typeof err === "object");
          assert.equal((err as { statusCode?: number }).statusCode, 401);
          resolve();
        } catch (assertErr) {
          reject(assertErr);
        }
      });
    });
  }

  // 2. Inspect full mounted middleware stack on fieldRoutes
  type RouteLayer = {
    route?: {
      path: string;
      methods: Record<string, boolean>;
      stack: Array<{ handle: unknown }>;
    };
  };
  const routeLayers = (fieldRoutes.stack as RouteLayer[]).filter(
    (layer) => layer.route,
  );
  const findRoute = (method: string, routePath: string) =>
    routeLayers.find(
      (layer) =>
        layer.route?.path === routePath && layer.route?.methods[method],
    )?.route;

  const deleteRoute = findRoute("delete", "/bookings/:id");
  assert.ok(deleteRoute);
  assert.equal(deleteRoute.stack[0].handle, requireAuth);
  assert.equal(deleteRoute.stack[1].handle, fieldWriteLimiter);
  assert.equal(deleteRoute.stack.length, 4);
  // Execute mounted validateRequest on DELETE /bookings/:id with invalid UUID
  await new Promise<void>((resolve, reject) => {
    const req = {
      body: {},
      query: {},
      params: { id: "not-a-uuid" },
    } as unknown as Request;
    const validateMw = deleteRoute.stack[2].handle as (
      req: Request,
      res: Response,
      next: NextFunction,
    ) => void;
    validateMw(req, createMockRes() as unknown as Response, (err?: unknown) => {
      try {
        assert.ok(err instanceof Error);
        resolve();
      } catch (assertErr) {
        reject(assertErr);
      }
    });
  });

  const patchStatusRoute = findRoute("patch", "/bookings/:id/status");
  assert.ok(patchStatusRoute);
  assert.equal(patchStatusRoute.stack[0].handle, requireAuth);
  assert.equal(patchStatusRoute.stack[1].handle, requireAdmin);
  assert.equal(patchStatusRoute.stack[2].handle, fieldWriteLimiter);

  const bookRoute = findRoute("post", "/book");
  assert.ok(bookRoute);
  assert.equal(bookRoute.stack[0].handle, requireAuth);
  assert.equal(bookRoute.stack[2].handle, fieldBookLimiter);

  const settingsPatchRoute = findRoute("patch", "/settings");
  assert.ok(settingsPatchRoute);
  assert.equal(settingsPatchRoute.stack[0].handle, requireAuth);
  assert.equal(settingsPatchRoute.stack[1].handle, requireAdmin);

  // 3. getMyBookingsService page-1 count() skip, delete 404 + cache preservation, notification failure isolation
  const prismaAny = prisma as unknown as {
    $transaction: typeof prisma.$transaction;
    fieldBooking: {
      findMany: typeof prisma.fieldBooking.findMany;
      count: typeof prisma.fieldBooking.count;
    };
    notification: {
      createManyAndReturn: typeof prisma.notification.createManyAndReturn;
    };
  };
  const origTransaction = prismaAny.$transaction;
  const origFindMany = prismaAny.fieldBooking.findMany;
  const origCount = prismaAny.fieldBooking.count;
  const origNotifCreate = prismaAny.notification.createManyAndReturn;

  try {
    let myCountCalls = 0;
    prismaAny.fieldBooking.findMany = (async () => [
      {
        id: VALID_UUID,
        userId: USER_ID_A,
        purpose: "Cricket",
        bookingDate: new Date("2026-12-10T06:00:00.000Z"),
        startTime: new Date("2026-12-10T08:00:00.000Z"),
        endTime: new Date("2026-12-10T10:00:00.000Z"),
        status: "PENDING",
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    ]) as unknown as typeof prisma.fieldBooking.findMany;
    prismaAny.fieldBooking.count = (async () => {
      myCountCalls++;
      return 1;
    }) as typeof prisma.fieldBooking.count;

    const myRes = await getMyBookingsService(USER_ID_A, { page: 1, limit: 20 });
    assert.equal(myRes.meta.total, 1);
    assert.equal(myRes.meta.hasMore, false);
    assert.equal(myCountCalls, 0);

    // 404 delete preserves cached admin counts
    const cachedCounts = { all: 5, pending: 2, approved: 2, rejected: 1 };
    appCache.set(FIELD_ADMIN_COUNTS_CACHE_KEY, cachedCounts);
    prismaAny.$transaction = (async (fn: (tx: unknown) => Promise<unknown>) => {
      const txMock = {
        $queryRaw: async () => [],
      };
      return fn(txMock);
    }) as typeof prisma.$transaction;

    await assert.rejects(
      () => deleteBookingService(VALID_UUID, ADMIN_ID, "ADMIN"),
      (err: { statusCode?: number }) => err.statusCode === 404,
    );
    assert.deepEqual(
      appCache.get(FIELD_ADMIN_COUNTS_CACHE_KEY),
      cachedCounts,
    );

    // Non-blocking notification failure does not reject updateBookingStatusService
    const { bounds, startTime, endTime } = getFutureDhakaSlot(2, 14, 2);
    prismaAny.$transaction = (async (fn: (tx: unknown) => Promise<unknown>) => {
      const txMock = {
        $executeRaw: async () => 1,
        $queryRaw: async () => [
          {
            id: VALID_UUID,
            userId: USER_ID_A,
            purpose: "Match",
            bookingDate: bounds.canonicalDate,
            startTime,
            endTime,
            status: "PENDING",
            createdAt: new Date(),
            updatedAt: new Date(),
          },
        ],
        fieldBooking: {
          findFirst: async () => null,
          update: async () => ({
            id: VALID_UUID,
            userId: USER_ID_A,
            purpose: "Match",
            bookingDate: bounds.canonicalDate,
            startTime,
            endTime,
            status: "APPROVED",
            createdAt: new Date(),
            updatedAt: new Date(),
          }),
        },
      };
      return fn(txMock);
    }) as typeof prisma.$transaction;
    prismaAny.notification.createManyAndReturn = (async () => {
      throw new Error("Simulated notification failure");
    }) as typeof prisma.notification.createManyAndReturn;

    const approved = await updateBookingStatusService(
      VALID_UUID,
      "APPROVED",
      ADMIN_ID,
    );
    assert.equal(approved.status, "APPROVED");
    await new Promise((r) => setTimeout(r, 15));
  } finally {
    appCache.clear();
    prismaAny.$transaction = origTransaction;
    prismaAny.fieldBooking.findMany = origFindMany;
    prismaAny.fieldBooking.count = origCount;
    prismaAny.notification.createManyAndReturn = origNotifCreate;
  }
});
