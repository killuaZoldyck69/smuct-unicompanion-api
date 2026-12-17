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
import {
  buildCategoryCountsFromGroups,
  buildComplaintStatsFromGroups,
  COMPLAINT_CATEGORIES,
  COMPLAINT_LIMITS,
  normalizeComplaintCategory,
  sanitizeComplaint,
  validateComplaintStatusTransition,
} from "../src/modules/complaint/complaint.domain";
import {
  adminComplaintsQuerySchema,
  complaintIdParamSchema,
  createComplaintSchema,
  getMyComplaintsQuerySchema,
  updateComplaintSchema,
  updateComplaintStatusSchema,
} from "../src/modules/complaint/complaint.schema";
import {
  complaintBaseSelect,
  complaintUserSelect,
  findAllComplaints,
  findComplaintsByUserId,
} from "../src/modules/complaint/complaint.repository";
import {
  ADMIN_COMPLAINT_STATS_CACHE_KEY,
  ADMIN_DASHBOARD_STATS_CACHE_KEY,
  createComplaintService,
  deleteComplaintService,
  getAdminComplaintStatsService,
  updateComplaintService,
  updateComplaintStatusService,
} from "../src/modules/complaint/complaint.service";
import {
  getAdminComplaintStats,
  getAllComplaints,
  getComplaintById,
  getMyComplaints,
  getMyComplaintStats,
} from "../src/modules/complaint/complaint.controller";
import {
  complaintCreateLimiter,
  complaintReadLimiter,
  complaintWriteLimiter,
  setComplaintNoStoreHeaders,
} from "../src/modules/complaint/complaint.routes";

const VALID_UUID = "11111111-1111-4111-8111-111111111111";
const USER_ID_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const USER_ID_B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const ADMIN_ID = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";

function readApiFile(relPath: string): string {
  return fs.readFileSync(path.resolve(process.cwd(), relPath), "utf8");
}

function createMockRes(onJson?: () => void) {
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
      onJson?.();
      return this;
    },
  };
  return res;
}

function invokeHandler(
  handler: (req: Request, res: Response, next: NextFunction) => void,
  req: unknown,
) {
  return new Promise<ReturnType<typeof createMockRes>>((resolve, reject) => {
    const res = createMockRes(() => resolve(res));
    const next: NextFunction = (err?: unknown) => {
      if (err) reject(err);
      else resolve(res);
    };
    handler(req as Request, res as unknown as Response, next);
  });
}

test("API-16 & U1: complaint schemas normalize canonical categories, collapse title newlines, enforce 1000-char bounds, and validate updates/remarks", () => {
  const created = createComplaintSchema.parse({
    body: {
      title: "  Lab AC\n  Malfunction\tUrgent  ",
      description:
        "Line 1: Air conditioner in Lab 302 stopped.\nLine 2: Needs technician.",
      category: "  it   support ",
      isAnonymous: true,
    },
  });
  assert.equal(created.body.title, "Lab AC Malfunction Urgent");
  assert.equal(
    created.body.description,
    "Line 1: Air conditioner in Lab 302 stopped.\nLine 2: Needs technician.",
  );
  assert.equal(created.body.category, "IT Support");
  assert.equal(created.body.isAnonymous, true);

  // Reject invalid / unknown category and oversized description (>1000)
  assert.equal(
    createComplaintSchema.safeParse({
      body: {
        title: "Valid Title",
        description: "Valid long description text here.",
        category: "Cafeteria",
      },
    }).success,
    false,
  );
  assert.equal(
    createComplaintSchema.safeParse({
      body: {
        title: "Valid Title",
        description: "x".repeat(COMPLAINT_LIMITS.descriptionMax + 1),
        category: "Facilities",
      },
    }).success,
    false,
  );

  // updateComplaintSchema rejects {} and { title: undefined }, surfaces friendly type errors, and toggles isAnonymous + category
  assert.equal(
    updateComplaintSchema.safeParse({
      params: { id: VALID_UUID },
      body: {},
    }).success,
    false,
  );
  assert.equal(
    updateComplaintSchema.safeParse({
      params: { id: VALID_UUID },
      body: { title: undefined },
    }).success,
    false,
  );
  const badUpdateType = updateComplaintSchema.safeParse({
    params: { id: VALID_UUID },
    body: { title: 123 },
  });
  assert.equal(badUpdateType.success, false);
  if (!badUpdateType.success) {
    assert.equal(badUpdateType.error.issues[0]?.message, "Title must be a string");
  }

  const updated = updateComplaintSchema.parse({
    params: { id: VALID_UUID },
    body: {
      title: "Updated\nTitle",
      category: "HOSTEL",
      isAnonymous: false,
    },
  });
  assert.equal(updated.body.title, "Updated Title");
  assert.equal(updated.body.category, "Hostel");
  assert.equal(updated.body.isAnonymous, false);

  // updateComplaintStatusSchema normalizes blank adminRemarks -> null, preserves omitted -> undefined, caps <= 1000
  const blankRemarks = updateComplaintStatusSchema.parse({
    params: { id: VALID_UUID },
    body: { status: "ACCEPTED", adminRemarks: "   " },
  });
  assert.equal(blankRemarks.body.adminRemarks, null);

  const omittedRemarks = updateComplaintStatusSchema.parse({
    params: { id: VALID_UUID },
    body: { status: "RESOLVED" },
  });
  assert.equal(omittedRemarks.body.adminRemarks, undefined);

  assert.equal(
    updateComplaintStatusSchema.safeParse({
      params: { id: VALID_UUID },
      body: {
        status: "RESOLVED",
        adminRemarks: "y".repeat(COMPLAINT_LIMITS.adminRemarksMax + 1),
      },
    }).success,
    false,
  );

  // UUID params
  assert.equal(
    complaintIdParamSchema.safeParse({ params: { id: "not-a-uuid" } }).success,
    false,
  );
  assert.equal(
    complaintIdParamSchema.safeParse({ params: { id: VALID_UUID } }).success,
    true,
  );
});

test("API-16, API-18, S1, S4 & U1: query schemas handle whitespace defaults, reject non-decimal/array params, and normalize category filter", () => {
  const myDefault = getMyComplaintsQuerySchema.parse({
    query: { status: "ALL", page: "   ", limit: "" },
  });
  assert.equal(myDefault.query.status, undefined);
  assert.equal(myDefault.query.page, 1);
  assert.equal(myDefault.query.limit, COMPLAINT_LIMITS.defaultLimit);

  const myLowercase = getMyComplaintsQuerySchema.parse({
    query: { status: "pending", page: "3", limit: "25" },
  });
  assert.equal(myLowercase.query.status, "PENDING");
  assert.equal(myLowercase.query.page, 3);
  assert.equal(myLowercase.query.limit, 25);

  // Reject scientific/hex/non-numeric strings with friendly message (S1 & U1)
  for (const badPage of ["1e2", "0x10", "+2", "abc", "201", "0"]) {
    const parsedBad = getMyComplaintsQuerySchema.safeParse({
      query: { page: badPage },
    });
    assert.equal(parsedBad.success, false);
    if (!parsedBad.success) {
      assert.match(parsedBad.error.issues[0]?.message ?? "", /^Page (must|cannot)/);
    }
  }
  assert.equal(
    getMyComplaintsQuerySchema.safeParse({ query: { limit: "51" } }).success,
    false,
  );

  const adminParsed = adminComplaintsQuerySchema.parse({
    query: {
      status: "all",
      category: "  it   support  ",
      search: "  ",
      page: "2",
      limit: "50",
    },
  });
  assert.equal(adminParsed.query.status, undefined);
  assert.equal(adminParsed.query.category, "IT Support");
  assert.equal(adminParsed.query.search, undefined);
  assert.equal(adminParsed.query.page, 2);
  assert.equal(adminParsed.query.limit, 50);

  const adminAllCat = adminComplaintsQuerySchema.parse({
    query: { category: "  ALL " },
  });
  assert.equal(adminAllCat.query.category, undefined);

  // Reject array params and oversized search/category
  assert.equal(
    adminComplaintsQuerySchema.safeParse({
      query: { search: ["a", "b"] },
    }).success,
    false,
  );
  assert.equal(
    adminComplaintsQuerySchema.safeParse({
      query: { search: "a".repeat(COMPLAINT_LIMITS.searchMax + 1) },
    }).success,
    false,
  );
  assert.equal(
    adminComplaintsQuerySchema.safeParse({
      query: { category: "c".repeat(COMPLAINT_LIMITS.categoryMax + 1) },
    }).success,
    false,
  );
});

test("Complaint domain helpers: anonymity masking, status transitions, stats & category count grouping", () => {
  assert.equal(normalizeComplaintCategory("  administrative "), "Administrative");
  assert.equal(normalizeComplaintCategory("unknown"), null);
  assert.deepEqual([...COMPLAINT_CATEGORIES], [
    "Facilities",
    "Academic",
    "Hostel",
    "IT Support",
    "Administrative",
    "Other",
  ]);

  const anonymousRow = {
    id: VALID_UUID,
    userId: USER_ID_A,
    isAnonymous: true,
    user: { id: USER_ID_A, name: "Hidden Student" },
  };
  const masked = sanitizeComplaint(anonymousRow, ADMIN_ID);
  assert.equal(masked.userId, null);
  assert.equal(masked.user, null);

  const ownView = sanitizeComplaint(anonymousRow, USER_ID_A);
  assert.equal(ownView.userId, USER_ID_A);
  assert.deepEqual(ownView.user, { id: USER_ID_A, name: "Hidden Student" });

  assert.deepEqual(validateComplaintStatusTransition("PENDING", "ACCEPTED"), {
    valid: true,
  });
  assert.deepEqual(validateComplaintStatusTransition("PENDING", "REJECTED"), {
    valid: true,
  });
  assert.equal(validateComplaintStatusTransition("PENDING", "RESOLVED").valid, false);
  assert.equal(validateComplaintStatusTransition("ACCEPTED", "PENDING").valid, false);
  assert.deepEqual(validateComplaintStatusTransition("ACCEPTED", "RESOLVED"), {
    valid: true,
  });
  assert.equal(validateComplaintStatusTransition("RESOLVED", "REJECTED").valid, false);
  assert.equal(validateComplaintStatusTransition("REJECTED", "ACCEPTED").valid, false);

  assert.deepEqual(
    buildComplaintStatsFromGroups([
      { status: "PENDING", _count: { _all: 4 } },
      { status: "ACCEPTED", _count: { _all: 2 } },
      { status: "RESOLVED", _count: { _all: 5 } },
      { status: "REJECTED", _count: { _all: 1 } },
    ]),
    { all: 12, pending: 4, accepted: 2, resolved: 5, rejected: 1 },
  );

  assert.deepEqual(
    buildCategoryCountsFromGroups([
      { category: "it support", _count: { _all: 2 } },
      { category: "IT Support", _count: { _all: 3 } },
      { category: "Facilities", _count: { _all: 1 } },
    ]),
    { "IT Support": 5, Facilities: 1 },
  );
});

test("API-8: complaintReadLimiter, complaintCreateLimiter, and complaintWriteLimiter isolate users behind shared campus NAT IP", () => {
  const runLimiter = (
    limiter: typeof complaintReadLimiter,
    userId: string,
  ): number => {
    const req = {
      ip: "203.0.113.10",
      user: { id: userId },
      headers: {},
    } as unknown as Request;
    const res = createMockRes();
    let passed = false;
    const next: NextFunction = () => {
      passed = true;
    };
    limiter(req, res as unknown as Response, next);
    return passed ? 200 : res.statusCode;
  };

  for (let i = 0; i < 10; i++) {
    assert.equal(runLimiter(complaintCreateLimiter, "nat-create-user-1"), 200);
  }
  assert.equal(runLimiter(complaintCreateLimiter, "nat-create-user-1"), 429);
  assert.equal(runLimiter(complaintCreateLimiter, "nat-create-user-2"), 200);

  for (let i = 0; i < 30; i++) {
    assert.equal(runLimiter(complaintWriteLimiter, "nat-write-user-1"), 200);
  }
  assert.equal(runLimiter(complaintWriteLimiter, "nat-write-user-1"), 429);
  assert.equal(runLimiter(complaintWriteLimiter, "nat-write-user-2"), 200);

  for (let i = 0; i < 120; i++) {
    assert.equal(runLimiter(complaintReadLimiter, "nat-read-user-1"), 200);
  }
  assert.equal(runLimiter(complaintReadLimiter, "nat-read-user-1"), 429);
  assert.equal(runLimiter(complaintReadLimiter, "nat-read-user-2"), 200);
});

test("S2 & S3: router no-store middleware sets header, controllers respond cleanly, and page-1 short lists skip count()", async () => {
  const resHeader = await invokeHandler(setComplaintNoStoreHeaders, {});
  assert.equal(resHeader.headers["Cache-Control"], "private, no-store");

  const origGroupBy = prisma.complaint.groupBy;
  const origFindMany = prisma.complaint.findMany;
  const origCount = prisma.complaint.count;
  const origFindFirst = prisma.complaint.findFirst;

  try {
    let findManyResult: Array<Record<string, unknown>> = [];
    let countCalls = 0;

    (prisma.complaint as unknown as Record<string, unknown>).groupBy = async (
      args: { by: string[] },
    ) =>
      args.by.includes("category")
        ? [{ category: "Facilities", _count: { _all: 1 } }]
        : [{ status: "PENDING", _count: { _all: 1 } }];

    (prisma.complaint as unknown as Record<string, unknown>).findMany = async () =>
      findManyResult;
    (prisma.complaint as unknown as Record<string, unknown>).count = async () => {
      countCalls += 1;
      return 25;
    };
    (prisma.complaint as unknown as Record<string, unknown>).findFirst = async () => ({
      id: VALID_UUID,
      userId: USER_ID_A,
      title: "Sample Complaint",
      description: "Details of sample complaint",
      category: "Facilities",
      status: "PENDING",
      isAnonymous: true,
      adminRemarks: null,
      createdAt: new Date("2026-12-07T00:00:00.000Z"),
      updatedAt: new Date("2026-12-07T00:00:00.000Z"),
      user: {
        id: USER_ID_A,
        name: "Student A",
        image: null,
        role: "STUDENT",
        studentProfile: null,
        teacherProfile: null,
      },
    });

    // S2: page 1 with items.length < limit skips count()
    findManyResult = [{ id: VALID_UUID }];
    countCalls = 0;
    const myShort = await findComplaintsByUserId(USER_ID_A, {
      page: 1,
      limit: 20,
    });
    assert.equal(countCalls, 0);
    assert.equal(myShort.pagination.total, 1);
    assert.equal(myShort.pagination.hasMore, false);

    const adminShort = await findAllComplaints({ page: 1, limit: 20 });
    assert.equal(countCalls, 0);
    assert.equal(adminShort.pagination.total, 1);

    // S2: page 1 with full page (items.length === limit) and page > 1 both invoke count()
    findManyResult = Array.from({ length: 2 }, (_, idx) => ({
      id: `item-${idx}`,
    }));
    await findComplaintsByUserId(USER_ID_A, { page: 1, limit: 2 });
    assert.equal(countCalls, 1);

    findManyResult = [{ id: VALID_UUID }];
    await findAllComplaints({ page: 2, limit: 20 });
    assert.equal(countCalls, 2);

    // Q2: deterministic promise resolution via res.json
    for (const [handler, req] of [
      [
        getMyComplaints,
        {
          user: { id: USER_ID_A, role: "STUDENT" },
          query: { page: 1, limit: 20 },
        },
      ],
      [
        getMyComplaintStats,
        { user: { id: USER_ID_A, role: "STUDENT" } },
      ],
      [
        getAdminComplaintStats,
        { user: { id: ADMIN_ID, role: "ADMIN" } },
      ],
      [
        getAllComplaints,
        {
          user: { id: ADMIN_ID, role: "ADMIN" },
          query: { page: 1, limit: 20 },
        },
      ],
      [
        getComplaintById,
        {
          user: { id: ADMIN_ID, role: "ADMIN" },
          params: { id: VALID_UUID },
        },
      ],
    ] as const) {
      const res = await invokeHandler(handler, req);
      assert.equal(res.statusCode, 200);
    }
  } finally {
    (prisma.complaint as unknown as Record<string, unknown>).groupBy = origGroupBy;
    (prisma.complaint as unknown as Record<string, unknown>).findMany = origFindMany;
    (prisma.complaint as unknown as Record<string, unknown>).count = origCount;
    (prisma.complaint as unknown as Record<string, unknown>).findFirst = origFindFirst;
    appCache.clear();
  }
});

test("Q3: service lifecycle transitions, notifications, anonymity, delete matrix, caching & error no-op paths hold", async () => {
  appCache.clear();
  const origGroupBy = prisma.complaint.groupBy;
  const origCreate = prisma.complaint.create;
  const origTransaction = prisma.$transaction;
  const origCreateNotifications = prisma.notification.createManyAndReturn;
  const origPushFindMany = prisma.pushToken.findMany;

  try {
    let groupByCalls = 0;
    (prisma.complaint as unknown as Record<string, unknown>).groupBy = async (
      args: { by: string[] },
    ) => {
      groupByCalls += 1;
      if (args.by.includes("category")) {
        return [{ category: "Facilities", _count: { _all: 2 } }];
      }
      return [{ status: "PENDING", _count: { _all: 2 } }];
    };

    // 1. Admin stats cache + create invalidation
    appCache.set(ADMIN_DASHBOARD_STATS_CACHE_KEY, { totalStudents: 10 }, 60);
    const firstStats = await getAdminComplaintStatsService();
    const secondStats = await getAdminComplaintStatsService();
    assert.equal(groupByCalls, 2);
    assert.equal(firstStats.pending, 2);
    assert.deepEqual(secondStats.byCategory, { Facilities: 2 });

    (prisma.complaint as unknown as Record<string, unknown>).create = async () => ({
      id: VALID_UUID,
      userId: USER_ID_A,
      title: "New Complaint",
      description: "Details of new complaint",
      category: "Facilities",
      status: "PENDING",
      isAnonymous: false,
      adminRemarks: null,
      createdAt: new Date("2026-12-07T00:00:00.000Z"),
      updatedAt: new Date("2026-12-07T00:00:00.000Z"),
    });

    await createComplaintService(USER_ID_A, {
      title: "New Complaint",
      description: "Details of new complaint",
      category: "Facilities",
      isAnonymous: false,
    });
    assert.equal(appCache.get(ADMIN_COMPLAINT_STATS_CACHE_KEY), undefined);
    assert.equal(appCache.get(ADMIN_DASHBOARD_STATS_CACHE_KEY), undefined);

    // 2. Notification capture setup
    let createdNotifs: Array<Record<string, unknown>> = [];
    (prisma.notification as unknown as Record<string, unknown>).createManyAndReturn = async (
      args: { data: Array<Record<string, unknown>> },
    ) => {
      createdNotifs = args.data;
      return args.data.map((d) => ({
        userId: d.userId,
        title: d.title,
        body: d.body,
        route: d.route,
      }));
    };
    (prisma.pushToken as unknown as Record<string, unknown>).findMany = async () => [];

    // 3. Transaction mock harness
    let txRow: {
      id: string;
      userId: string;
      status: "PENDING" | "ACCEPTED" | "RESOLVED" | "REJECTED";
      deletedAt: Date | null;
    } | null = {
      id: VALID_UUID,
      userId: USER_ID_A,
      status: "PENDING",
      deletedAt: null,
    };
    let txUpdateCalls = 0;

    (prisma as unknown as Record<string, unknown>).$transaction = async (
      fn: (tx: unknown) => Promise<unknown>,
    ) => {
      const mockTx = {
        $queryRaw: async () => (txRow ? [txRow] : []),
        complaint: {
          update: async (args: { data: Record<string, unknown> }) => {
            txUpdateCalls += 1;
            return {
              id: VALID_UUID,
              userId: USER_ID_A,
              title: "Hostel Water Issue",
              description: "No water in Block C",
              category: "Hostel",
              status: args.data.status ?? txRow?.status ?? "PENDING",
              isAnonymous:
                typeof args.data.isAnonymous === "boolean"
                  ? args.data.isAnonymous
                  : true,
              adminRemarks: args.data.adminRemarks ?? null,
              createdAt: new Date(),
              updatedAt: new Date(),
              user: {
                id: USER_ID_A,
                name: "Student A",
                image: null,
                role: "STUDENT",
                studentProfile: null,
                teacherProfile: null,
              },
            };
          },
        },
      };
      return fn(mockTx);
    };

    // Valid transition PENDING -> ACCEPTED on anonymous complaint: notifies real owner non-blockingly, returns masked response, invalidates cache
    appCache.set(ADMIN_COMPLAINT_STATS_CACHE_KEY, { pending: 1 }, 60);
    const accepted = await updateComplaintStatusService(
      VALID_UUID,
      "ACCEPTED",
      "Assigned to maintenance",
      ADMIN_ID,
    );
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(accepted.userId, null);
    assert.equal(accepted.user, null);
    assert.equal(createdNotifs.length, 1);
    assert.equal(createdNotifs[0]?.userId, USER_ID_A);
    assert.equal(createdNotifs[0]?.type, "COMPLAINT_STATUS");
    assert.equal(createdNotifs[0]?.route, "/(tabs)/complaints");
    assert.match(
      String(createdNotifs[0]?.dedupeKey ?? ""),
      new RegExp(`^complaint:${VALID_UUID}:status:ACCEPTED:\\d+$`),
    );
    assert.equal(appCache.get(ADMIN_COMPLAINT_STATS_CACHE_KEY), undefined);

    // Self-action skips notification
    createdNotifs = [];
    await updateComplaintStatusService(
      VALID_UUID,
      "ACCEPTED",
      null,
      USER_ID_A,
    );
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(createdNotifs.length, 0);

    // Invalid transition PENDING -> RESOLVED throws 400, skips update/notification/cache invalidation
    txUpdateCalls = 0;
    createdNotifs = [];
    appCache.set(ADMIN_COMPLAINT_STATS_CACHE_KEY, { pending: 1 }, 60);
    await assert.rejects(
      () => updateComplaintStatusService(VALID_UUID, "RESOLVED", null, ADMIN_ID),
      (err: unknown) =>
        err instanceof Error &&
        "statusCode" in err &&
        (err as { statusCode: number }).statusCode === 400,
    );
    assert.equal(txUpdateCalls, 0);
    assert.equal(createdNotifs.length, 0);
    assert.ok(appCache.get(ADMIN_COMPLAINT_STATS_CACHE_KEY));

    // Owner edit allowed while PENDING; blocked (400) once ACCEPTED without invalidating cache
    const edited = await updateComplaintService(VALID_UUID, USER_ID_A, {
      isAnonymous: false,
    });
    assert.equal(edited.isAnonymous, false);

    await assert.rejects(
      () => updateComplaintService(VALID_UUID, USER_ID_B, { isAnonymous: false }),
      (err: unknown) =>
        err instanceof Error &&
        "statusCode" in err &&
        (err as { statusCode: number }).statusCode === 403,
    );

    txRow = {
      id: VALID_UUID,
      userId: USER_ID_A,
      status: "ACCEPTED",
      deletedAt: null,
    };
    appCache.set(ADMIN_COMPLAINT_STATS_CACHE_KEY, { accepted: 1 }, 60);
    await assert.rejects(
      () => updateComplaintService(VALID_UUID, USER_ID_A, { title: "Blocked Edit" }),
      (err: unknown) =>
        err instanceof Error &&
        "statusCode" in err &&
        (err as { statusCode: number }).statusCode === 400,
    );
    assert.ok(appCache.get(ADMIN_COMPLAINT_STATS_CACHE_KEY));

    // Delete matrix: owner cannot delete ACCEPTED (400), admin can delete RESOLVED (200), owner can delete PENDING (200), soft-deleted -> 404
    await assert.rejects(
      () => deleteComplaintService(VALID_UUID, USER_ID_A, "STUDENT"),
      (err: unknown) =>
        err instanceof Error &&
        "statusCode" in err &&
        (err as { statusCode: number }).statusCode === 400,
    );
    assert.ok(appCache.get(ADMIN_COMPLAINT_STATS_CACHE_KEY));

    txRow = {
      id: VALID_UUID,
      userId: USER_ID_A,
      status: "RESOLVED",
      deletedAt: null,
    };
    appCache.set(ADMIN_DASHBOARD_STATS_CACHE_KEY, { totalStudents: 10 }, 60);
    await deleteComplaintService(VALID_UUID, ADMIN_ID, "ADMIN");
    assert.equal(appCache.get(ADMIN_COMPLAINT_STATS_CACHE_KEY), undefined);
    assert.equal(appCache.get(ADMIN_DASHBOARD_STATS_CACHE_KEY), undefined);

    txRow = {
      id: VALID_UUID,
      userId: USER_ID_A,
      status: "PENDING",
      deletedAt: null,
    };
    await deleteComplaintService(VALID_UUID, USER_ID_A, "TEACHER");

    // Soft-deleted and missing rows throw 404
    txRow = {
      id: VALID_UUID,
      userId: USER_ID_A,
      status: "PENDING",
      deletedAt: new Date(),
    };
    await assert.rejects(
      () => deleteComplaintService(VALID_UUID, ADMIN_ID, "ADMIN"),
      (err: unknown) =>
        err instanceof Error &&
        "statusCode" in err &&
        (err as { statusCode: number }).statusCode === 404,
    );

    txRow = null;
    await assert.rejects(
      () => updateComplaintStatusService(VALID_UUID, "ACCEPTED", null, ADMIN_ID),
      (err: unknown) =>
        err instanceof Error &&
        "statusCode" in err &&
        (err as { statusCode: number }).statusCode === 404,
    );
  } finally {
    (prisma.complaint as unknown as Record<string, unknown>).groupBy = origGroupBy;
    (prisma.complaint as unknown as Record<string, unknown>).create = origCreate;
    (prisma as unknown as Record<string, unknown>).$transaction = origTransaction;
    (prisma.notification as unknown as Record<string, unknown>).createManyAndReturn =
      origCreateNotifications;
    (prisma.pushToken as unknown as Record<string, unknown>).findMany = origPushFindMany;
    appCache.clear();
  }
});

test("Source & Prisma guards: single-query FOR UPDATE locks, router no-store headers, anonymous search gate, no email/deletedAt projection & composite indexes hold", () => {
  assert.equal("email" in complaintUserSelect, false);
  assert.equal("deletedAt" in complaintBaseSelect, false);

  const repoSrc = readApiFile("src/modules/complaint/complaint.repository.ts");
  assert.match(
    repoSrc,
    /SELECT "id", "userId", "status", "deletedAt"\s+FROM "Complaint"\s+WHERE "id" = \$\{id\}\s+FOR UPDATE/,
  );
  assert.match(repoSrc, /isAnonymous:\s*false[\s\S]*?user:\s*\{\s*name:/);
  assert.match(
    repoSrc,
    /orderBy:\s*\[\{\s*createdAt:\s*"desc"\s*\},\s*\{\s*id:\s*"desc"\s*\}\]/,
  );
  assert.equal(repoSrc.includes("email: true"), false);
  assert.equal(repoSrc.includes("tx.complaint.findUnique"), false);

  const routesSrc = readApiFile("src/modules/complaint/complaint.routes.ts");
  assert.match(routesSrc, /router\.use\(setComplaintNoStoreHeaders\)/);
  assert.match(routesSrc, /requireRole\("STUDENT",\s*"TEACHER"\)/);
  assert.match(routesSrc, /complaintCreateLimiter/);
  assert.match(routesSrc, /complaintWriteLimiter/);
  assert.match(routesSrc, /complaintReadLimiter/);

  const schemaSrc = readApiFile("prisma/schema/services.prisma");
  assert.match(
    schemaSrc,
    /@@index\(\[userId,\s*deletedAt,\s*createdAt\(sort:\s*Desc\),\s*id\(sort:\s*Desc\)\]\)/,
  );
  assert.match(
    schemaSrc,
    /@@index\(\[userId,\s*deletedAt,\s*status,\s*createdAt\(sort:\s*Desc\),\s*id\(sort:\s*Desc\)\]\)/,
  );
  assert.match(
    schemaSrc,
    /@@index\(\[deletedAt,\s*createdAt\(sort:\s*Desc\),\s*id\(sort:\s*Desc\)\]\)/,
  );
  assert.match(
    schemaSrc,
    /@@index\(\[deletedAt,\s*status,\s*createdAt\(sort:\s*Desc\),\s*id\(sort:\s*Desc\)\]\)/,
  );
  assert.match(
    schemaSrc,
    /@@index\(\[deletedAt,\s*category,\s*createdAt\(sort:\s*Desc\),\s*id\(sort:\s*Desc\)\]\)/,
  );
});
