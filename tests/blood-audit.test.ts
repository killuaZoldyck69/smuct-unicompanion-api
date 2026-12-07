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

import { Prisma } from "../generated/prisma/client";
import { appCache } from "../src/lib/cache";
import { prisma } from "../src/lib/prisma";
import { AppError } from "../src/utils/AppError";
import {
  aggregateBloodGlobalCounts,
  BLOOD_GLOBAL_COUNTS_CACHE_KEY,
  bloodDetailUserSelect,
  bloodFeedAuthorSelect,
  bloodPostPublicSelect,
  canManageBloodPost,
  evaluateBloodProfileCompleteness,
  formatBloodGroupSymbol,
  isBloodPostVisibleToViewer,
  maskPhoneNumber,
  normalizeBloodPagination,
  normalizeBloodUrgency,
  sanitizeBloodPostForViewer,
  truncateBloodNotificationLocation,
} from "../src/modules/blood/blood.domain";
import {
  bloodPostIdParamSchema,
  createBloodPostSchema,
  createBloodReportSchema,
  getBloodFeedQuerySchema,
  respondBloodPostSchema,
} from "../src/modules/blood/blood.schema";
import {
  createBloodPostService,
  deleteBloodPostService,
  getBloodFeedService,
  getBloodPostByIdService,
  reportBloodPostService,
  resolveBloodPostService,
  respondToBloodPostService,
} from "../src/modules/blood/blood.service";
import {
  bloodCreateLimiter,
  bloodReadLimiter,
  bloodReportLimiter,
  bloodRespondLimiter,
  bloodWriteLimiter,
  setBloodNoStoreHeaders,
} from "../src/modules/blood/blood.routes";
import { adminForumReportsQuerySchema } from "../src/modules/admin/admin.schema";
import { resolveForumReportService } from "../src/modules/admin/admin-moderation.service";

const VALID_UUID = "11111111-1111-4111-8111-111111111111";
const REPORT_UUID = "22222222-2222-4222-8222-222222222222";
const AUTHOR_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const RESPONDER_ID = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const THIRD_USER_ID = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const ADMIN_ID = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";

function readApiFile(relPath: string): string {
  return fs.readFileSync(path.resolve(process.cwd(), relPath), "utf8");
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

test("API-16, S4 & U1: blood schemas validate UUIDs, collapse single-line newlines, normalize required phone with accurate error copy, pair coordinates, and bound queries", () => {
  const validCreate = createBloodPostSchema.parse({
    body: {
      patientName: "  Ayesha\n  Rahman ",
      patientCondition: "  Emergency\n  Surgery ",
      bloodGroup: "A_POSITIVE",
      bagsNeeded: "3",
      location: "Square Hospital,\n  Panthapath ",
      hospitalName: "  Square \n Hospital ",
      hospitalAddress: "  Panthapath,\n Dhaka ",
      latitude: "",
      longitude: null,
      details: "  Line 1\nLine 2  ",
      urgency: " high ",
      contactPhone: "01712-345678",
    },
  });

  assert.equal(validCreate.body.patientName, "Ayesha Rahman");
  assert.equal(validCreate.body.patientCondition, "Emergency Surgery");
  assert.equal(validCreate.body.location, "Square Hospital, Panthapath");
  assert.equal(validCreate.body.hospitalName, "Square Hospital");
  assert.equal(validCreate.body.hospitalAddress, "Panthapath, Dhaka");
  assert.equal(validCreate.body.details, "Line 1\nLine 2");
  assert.equal(validCreate.body.latitude, undefined);
  assert.equal(validCreate.body.longitude, undefined);
  assert.equal(validCreate.body.bagsNeeded, 3);
  assert.equal(validCreate.body.urgency, "High");
  assert.equal(validCreate.body.contactPhone, "+8801712345678");

  const invalidPhone = createBloodPostSchema.safeParse({
    body: {
      patientName: "Test Patient",
      patientCondition: "Surgery",
      bloodGroup: "O_POSITIVE",
      location: "DMCH",
      urgency: "High",
      contactPhone: "not-a-phone",
    },
  });
  assert.equal(invalidPhone.success, false);
  if (!invalidPhone.success) {
    const phoneErr = invalidPhone.error.issues[0]?.message ?? "";
    assert.match(phoneErr, /emergency contact phone number/i);
    assert.doesNotMatch(phoneErr, /leave empty to clear/i);
  }

  assert.equal(
    createBloodPostSchema.safeParse({
      body: {
        patientName: "Test Patient",
        patientCondition: "Surgery",
        bloodGroup: "O_POSITIVE",
        location: "DMCH",
        urgency: "Critical",
        contactPhone: "+8801712345678",
      },
    }).success,
    false,
  );

  assert.equal(
    createBloodPostSchema.safeParse({
      body: {
        patientName: "Test Patient",
        patientCondition: "Surgery",
        bloodGroup: "O_POSITIVE",
        location: "DMCH",
        urgency: "High",
        contactPhone: "+8801712345678",
        latitude: 23.81,
      },
    }).success,
    false,
  );

  assert.equal(
    createBloodPostSchema.safeParse({
      body: {
        patientName: "Test Patient",
        patientCondition: "Surgery",
        bloodGroup: "O_POSITIVE",
        location: "DMCH",
        urgency: "High",
        contactPhone: "+8801712345678",
        latitude: 0,
        longitude: 0,
      },
    }).success,
    false,
  );

  assert.equal(
    bloodPostIdParamSchema.safeParse({ params: { id: "bad-id" } }).success,
    false,
  );
  assert.equal(
    respondBloodPostSchema.safeParse({
      params: { id: "bad-id" },
      body: { message: "Ready to donate" },
    }).success,
    false,
  );
  assert.equal(
    createBloodReportSchema.safeParse({
      params: { id: VALID_UUID },
      body: { reason: "SPAM", details: "  " },
    }).success,
    true,
  );

  const parsedQuery = getBloodFeedQuerySchema.parse({
    query: {
      page: " ",
      limit: "15",
      search: "  DMCH  ",
      bloodGroup: "ALL",
      urgency: "high",
      isFulfilled: "",
      myPosts: "true",
    },
  });
  assert.equal(parsedQuery.query.page, 1);
  assert.equal(parsedQuery.query.limit, 15);
  assert.equal(parsedQuery.query.search, "DMCH");
  assert.equal(parsedQuery.query.bloodGroup, undefined);
  assert.equal(parsedQuery.query.urgency, "High");
  assert.equal(parsedQuery.query.isFulfilled, undefined);
  assert.equal(parsedQuery.query.myPosts, "true");

  assert.equal(
    getBloodFeedQuerySchema.safeParse({ query: { page: "201" } }).success,
    false,
  );
  assert.equal(
    getBloodFeedQuerySchema.safeParse({ query: { limit: "51" } }).success,
    false,
  );
  assert.equal(
    getBloodFeedQuerySchema.safeParse({ query: { search: ["a", "b"] } }).success,
    false,
  );
  assert.equal(
    getBloodFeedQuerySchema.safeParse({ query: { page: "1.5" } }).success,
    false,
  );
});

test("API-8: blood per-user NAT-safe rate limiters isolate distinct users behind shared campus IP", () => {
  const sharedIp = "103.10.20.30";

  for (const [limiter, cap] of [
    [bloodReadLimiter, 120],
    [bloodCreateLimiter, 5],
    [bloodRespondLimiter, 20],
    [bloodWriteLimiter, 30],
    [bloodReportLimiter, 10],
  ] as const) {
    for (let i = 0; i < cap; i++) {
      let nextCalled = false;
      const req = { ip: sharedIp, user: { id: AUTHOR_ID } } as unknown as Request;
      const res = createMockRes();
      limiter(req, res as unknown as Response, (() => {
        nextCalled = true;
      }) as NextFunction);
      assert.equal(nextCalled, true);
    }

    const blockedRes = createMockRes();
    let blockedNext = false;
    limiter(
      { ip: sharedIp, user: { id: AUTHOR_ID } } as unknown as Request,
      blockedRes as unknown as Response,
      (() => {
        blockedNext = true;
      }) as NextFunction,
    );
    assert.equal(blockedNext, false);
    assert.equal(blockedRes.statusCode, 429);

    const peerRes = createMockRes();
    let peerNext = false;
    limiter(
      { ip: sharedIp, user: { id: RESPONDER_ID } } as unknown as Request,
      peerRes as unknown as Response,
      (() => {
        peerNext = true;
      }) as NextFunction,
    );
    assert.equal(peerNext, true);
  }
});

test("API-21, F2 & S3: projections omit studentId/teacherId/email/hiddenAt, phone numbers mask cleanly, and Cache-Control is private, no-store", () => {
  assert.equal("hiddenAt" in bloodPostPublicSelect, false);
  assert.equal(bloodPostPublicSelect.isHiddenByModeration, true);

  const spFeed = bloodFeedAuthorSelect.studentProfile.select as Record<string, unknown>;
  const tpFeed = bloodFeedAuthorSelect.teacherProfile.select as Record<string, unknown>;
  assert.equal("studentId" in spFeed, false);
  assert.equal("teacherId" in tpFeed, false);

  const spDetail = bloodDetailUserSelect.studentProfile.select as Record<string, unknown>;
  const tpDetail = bloodDetailUserSelect.teacherProfile.select as Record<string, unknown>;
  assert.equal("studentId" in spDetail, false);
  assert.equal("id" in spDetail, false);
  assert.equal("userId" in spDetail, false);
  assert.equal("teacherId" in tpDetail, false);
  assert.equal("email" in bloodDetailUserSelect, false);

  const rawPost = {
    id: VALID_UUID,
    authorId: AUTHOR_ID,
    author: {
      id: AUTHOR_ID,
      name: "Requester",
      image: null,
      role: "STUDENT",
      bloodGroup: "O_POSITIVE",
      phoneNumber: "+8801711111111",
      studentProfile: {
        department: "CSE",
        batch: "32",
        currentSemester: 7,
        section: "A",
      },
      teacherProfile: null,
    },
    responses: [
      {
        id: "resp-1",
        responderId: RESPONDER_ID,
        message: "On my way",
        createdAt: new Date(),
        responder: {
          id: RESPONDER_ID,
          name: "Volunteer",
          image: null,
          role: "STUDENT",
          bloodGroup: "O_POSITIVE",
          phoneNumber: "+8801822222222",
          studentProfile: {
            department: "EEE",
            batch: "31",
            currentSemester: 8,
            section: "B",
          },
          teacherProfile: null,
        },
      },
    ],
  };

  const forThirdParty = sanitizeBloodPostForViewer(rawPost, THIRD_USER_ID, "STUDENT");
  assert.equal(forThirdParty.author?.phoneNumber, "+88****111");
  assert.equal(forThirdParty.author?.canContact, false);
  assert.equal(forThirdParty.responses[0]?.responder?.phoneNumber, "+88****222");
  assert.equal(forThirdParty.responses[0]?.responder?.canContact, false);

  const forVolunteer = sanitizeBloodPostForViewer(rawPost, RESPONDER_ID, "STUDENT");
  assert.equal(forVolunteer.author?.phoneNumber, "+88****111");
  assert.equal(forVolunteer.author?.canContact, false);
  assert.equal(forVolunteer.responses[0]?.responder?.phoneNumber, "+8801822222222");
  assert.equal(forVolunteer.responses[0]?.responder?.canContact, true);

  const forAuthor = sanitizeBloodPostForViewer(rawPost, AUTHOR_ID, "STUDENT");
  assert.equal(forAuthor.author?.phoneNumber, "+8801711111111");
  assert.equal(forAuthor.author?.canContact, true);
  assert.equal(forAuthor.responses[0]?.responder?.phoneNumber, "+8801822222222");
  assert.equal(forAuthor.responses[0]?.responder?.canContact, true);

  const forAdmin = sanitizeBloodPostForViewer(rawPost, ADMIN_ID, "ADMIN");
  assert.equal(forAdmin.author?.canContact, true);
  assert.equal(forAdmin.responses[0]?.responder?.canContact, true);

  const res = createMockRes();
  let nextCalled = false;
  setBloodNoStoreHeaders({} as Request, res as unknown as Response, (() => {
    nextCalled = true;
  }) as NextFunction);
  assert.equal(nextCalled, true);
  assert.equal(res.headers["Cache-Control"], "private, no-store");
});

test("Domain helpers (Q2 & S3): pagination clamping, notification location truncation, symbol formatting & count aggregation", () => {
  assert.deepEqual(normalizeBloodPagination(0, 999), {
    page: 1,
    limit: 50,
    skip: 0,
  });
  assert.deepEqual(normalizeBloodPagination(3, 15), {
    page: 3,
    limit: 15,
    skip: 30,
  });

  const longLoc = `Dhaka   Medical\nCollege   ${"A".repeat(150)}`;
  const truncatedLoc = truncateBloodNotificationLocation(longLoc);
  assert.equal(truncatedLoc.length <= 120, true);
  assert.equal(truncatedLoc.endsWith("…"), true);
  assert.doesNotMatch(truncatedLoc, /\n/);

  assert.equal(formatBloodGroupSymbol("AB_NEGATIVE"), "AB-");
  assert.equal(normalizeBloodUrgency("HIGH"), "High");
  assert.equal(normalizeBloodUrgency("unknown"), null);
  assert.equal(maskPhoneNumber("01712345678"), "017****678");
  assert.equal(canManageBloodPost({ authorId: AUTHOR_ID }, AUTHOR_ID, "STUDENT"), true);
  assert.equal(canManageBloodPost({ authorId: AUTHOR_ID }, ADMIN_ID, "ADMIN"), true);
  assert.equal(canManageBloodPost({ authorId: AUTHOR_ID }, THIRD_USER_ID, "STUDENT"), false);
  assert.deepEqual(
    evaluateBloodProfileCompleteness({ phoneNumber: "", bloodGroup: null }),
    { valid: false, missingFields: ["phone number", "blood group"] },
  );

  assert.equal(
    isBloodPostVisibleToViewer(
      { authorId: AUTHOR_ID, isHiddenByModeration: true },
      THIRD_USER_ID,
      "STUDENT",
    ),
    false,
  );
  assert.equal(
    isBloodPostVisibleToViewer(
      { authorId: AUTHOR_ID, isHiddenByModeration: true },
      AUTHOR_ID,
      "STUDENT",
    ),
    true,
  );
  assert.equal(
    isBloodPostVisibleToViewer(
      { authorId: AUTHOR_ID, isHiddenByModeration: true },
      ADMIN_ID,
      "ADMIN",
    ),
    true,
  );

  assert.deepEqual(
    aggregateBloodGlobalCounts([
      { isFulfilled: false, urgency: "High", _count: { _all: 4 } },
      { isFulfilled: false, urgency: "Medium", _count: { _all: 3 } },
      { isFulfilled: true, urgency: "High", _count: { _all: 2 } },
    ]),
    { total: 9, active: 7, urgent: 4, fulfilled: 2 },
  );
});

test("Runtime S1-S3, U2 & Q3: UGC gate, donor batch notifications, reporter detail 404, hidden resolve 403, page-1 count skip, error/race matrix & admin moderation cache invalidation", async (t) => {
  appCache.clear();
  const originalUserFindUnique = prisma.user.findUnique;
  const originalUserFindMany = prisma.user.findMany;
  const originalBloodCreate = prisma.bloodPost.create;
  const originalBloodFindUnique = prisma.bloodPost.findUnique;
  const originalBloodFindMany = prisma.bloodPost.findMany;
  const originalBloodCount = prisma.bloodPost.count;
  const originalBloodGroupBy = prisma.bloodPost.groupBy;
  const originalReportFindUnique = prisma.contentReport.findUnique;
  const originalReportFindMany = prisma.contentReport.findMany;
  const originalNotifCreate = prisma.notification.createManyAndReturn;
  const originalTx = prisma.$transaction;

  t.after(() => {
    (prisma.user as unknown as Record<string, unknown>).findUnique = originalUserFindUnique;
    (prisma.user as unknown as Record<string, unknown>).findMany = originalUserFindMany;
    (prisma.bloodPost as unknown as Record<string, unknown>).create = originalBloodCreate;
    (prisma.bloodPost as unknown as Record<string, unknown>).findUnique = originalBloodFindUnique;
    (prisma.bloodPost as unknown as Record<string, unknown>).findMany = originalBloodFindMany;
    (prisma.bloodPost as unknown as Record<string, unknown>).count = originalBloodCount;
    (prisma.bloodPost as unknown as Record<string, unknown>).groupBy = originalBloodGroupBy;
    (prisma.contentReport as unknown as Record<string, unknown>).findUnique = originalReportFindUnique;
    (prisma.contentReport as unknown as Record<string, unknown>).findMany = originalReportFindMany;
    (prisma.notification as unknown as Record<string, unknown>).createManyAndReturn =
      originalNotifCreate;
    (prisma as unknown as Record<string, unknown>).$transaction = originalTx;
    appCache.clear();
  });

  // 1. UGC_TERMS_REQUIRED blocks non-admin without accepted terms
  (prisma.user as unknown as Record<string, unknown>).findUnique = async () => ({
    id: AUTHOR_ID,
    phoneNumber: "+8801711111111",
    bloodGroup: "O_POSITIVE",
    role: "STUDENT",
    ugcTermsAcceptedAt: null,
  });

  await assert.rejects(
    () =>
      createBloodPostService(
        AUTHOR_ID,
        {
          patientName: "Patient A",
          patientCondition: "Dengue",
          bloodGroup: "O_POSITIVE",
          bagsNeeded: 1,
          location: "DMCH",
          urgency: "High",
          contactPhone: "+8801711111111",
        },
        "STUDENT",
      ),
    (err: unknown) =>
      err instanceof AppError &&
      err.statusCode === 403 &&
      err.code === "UGC_TERMS_REQUIRED",
  );

  // 2. Successful post invalidates global counts cache & dispatches bounded formatted donor notifications safely
  appCache.set(BLOOD_GLOBAL_COUNTS_CACHE_KEY, { total: 1, active: 1, urgent: 1, fulfilled: 0 }, 30);
  (prisma.user as unknown as Record<string, unknown>).findUnique = async () => ({
    id: AUTHOR_ID,
    phoneNumber: "+8801711111111",
    bloodGroup: "O_POSITIVE",
    role: "STUDENT",
    ugcTermsAcceptedAt: new Date(),
  });
  (prisma.bloodPost as unknown as Record<string, unknown>).create = async () => ({
    id: VALID_UUID,
    authorId: AUTHOR_ID,
    bloodGroup: "O_POSITIVE",
    location: `Square Hospital ${"X".repeat(160)}`,
  });
  let donorWhereCaptured: Record<string, unknown> | undefined;
  let capturedNotifBody = "";
  (prisma.user as unknown as Record<string, unknown>).findMany = async (args: {
    where: Record<string, unknown>;
  }) => {
    donorWhereCaptured = args.where;
    return [{ id: RESPONDER_ID }];
  };
  (prisma.notification as unknown as Record<string, unknown>).createManyAndReturn = async (args: {
    data: Array<{ body: string }>;
  }) => {
    capturedNotifBody = args.data[0]?.body ?? "";
    return [];
  };

  const created = await createBloodPostService(
    AUTHOR_ID,
    {
      patientName: "Patient A",
      patientCondition: "Dengue",
      bloodGroup: "O_POSITIVE",
      bagsNeeded: 1,
      location: "Square Hospital",
      urgency: "High",
      contactPhone: "+8801711111111",
    },
    "STUDENT",
  );
  assert.equal(created.id, VALID_UUID);
  assert.equal(appCache.get(BLOOD_GLOBAL_COUNTS_CACHE_KEY), undefined);
  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal(donorWhereCaptured?.isRestricted, false);
  assert.equal(donorWhereCaptured?.emailVerified, true);
  assert.match(capturedNotifBody, /^O\+ blood is needed at Square Hospital/);
  assert.equal(capturedNotifBody.includes("…"), true);

  // 3. S1: Reporter-side detail 404 + hidden post visibility
  (prisma.bloodPost as unknown as Record<string, unknown>).findUnique = async () => ({
    id: VALID_UUID,
    authorId: AUTHOR_ID,
    isHiddenByModeration: true,
    author: { id: AUTHOR_ID, phoneNumber: "+8801711111111" },
    responses: [],
    _count: { responses: 0 },
  });
  await assert.rejects(
    () => getBloodPostByIdService(VALID_UUID, THIRD_USER_ID, "STUDENT"),
    (err: unknown) => err instanceof AppError && err.statusCode === 404,
  );
  const authorDetail = await getBloodPostByIdService(VALID_UUID, AUTHOR_ID, "STUDENT");
  assert.equal(authorDetail.author?.canContact, true);

  // Non-hidden post reported by THIRD_USER_ID returns 404 to that reporter, 200 to others
  (prisma.bloodPost as unknown as Record<string, unknown>).findUnique = async () => ({
    id: VALID_UUID,
    authorId: AUTHOR_ID,
    isHiddenByModeration: false,
    author: { id: AUTHOR_ID, phoneNumber: "+8801711111111" },
    responses: [],
    _count: { responses: 0 },
  });
  (prisma.contentReport as unknown as Record<string, unknown>).findUnique = async (args: {
    where: { reporterId_targetType_targetId: { reporterId: string } };
  }) =>
    args.where.reporterId_targetType_targetId.reporterId === THIRD_USER_ID
      ? { status: "PENDING" }
      : null;

  await assert.rejects(
    () => getBloodPostByIdService(VALID_UUID, THIRD_USER_ID, "STUDENT"),
    (err: unknown) => err instanceof AppError && err.statusCode === 404,
  );
  const otherDetail = await getBloodPostByIdService(VALID_UUID, RESPONDER_ID, "STUDENT");
  assert.equal(otherDetail.author?.phoneNumber, "+88****111");

  // 4. S2 & U2: Feed skips countBloodPosts on short page-1 feeds and returns meta.hasMore
  let feedWhereCaptured: Record<string, unknown> | undefined;
  let feedCountCalls = 0;
  (prisma.contentReport as unknown as Record<string, unknown>).findMany = async () => [
    { targetId: VALID_UUID },
  ];
  (prisma.bloodPost as unknown as Record<string, unknown>).findMany = async (args: {
    where: Record<string, unknown>;
  }) => {
    feedWhereCaptured = args.where;
    return [{ id: "post-visible" }];
  };
  (prisma.bloodPost as unknown as Record<string, unknown>).count = async (args: {
    where?: Record<string, unknown>;
  }) => {
    if (args?.where && "authorId" in args.where && Object.keys(args.where).length === 1) {
      return 1; // countMyBloodPosts
    }
    feedCountCalls += 1;
    return 99;
  };
  (prisma.bloodPost as unknown as Record<string, unknown>).groupBy = async () => [
    { isFulfilled: false, urgency: "High", _count: { _all: 2 } },
  ];

  const feedResult = await getBloodFeedService(
    { page: 1, limit: 20 },
    THIRD_USER_ID,
    "STUDENT",
  );
  assert.equal(feedWhereCaptured?.isHiddenByModeration, false);
  assert.deepEqual(feedWhereCaptured?.id, { notIn: [VALID_UUID] });
  assert.equal(feedCountCalls, 0);
  assert.equal(feedResult.meta.total, 1);
  assert.equal(feedResult.meta.hasMore, false);
  assert.equal(feedResult.meta.counts.urgent, 2);

  // 5. Q3: Respond error/race matrix (404, 400 fulfilled, 400 self, 409 P2002)
  (prisma.user as unknown as Record<string, unknown>).findUnique = async () => ({
    id: RESPONDER_ID,
    phoneNumber: "+8801822222222",
    bloodGroup: "O_POSITIVE",
    role: "STUDENT",
    ugcTermsAcceptedAt: new Date(),
  });

  // 404 hidden post
  (prisma as unknown as Record<string, unknown>).$transaction = async (
    cb: (tx: unknown) => Promise<unknown>,
  ) =>
    cb({
      $queryRaw: async () => [
        {
          id: VALID_UUID,
          authorId: AUTHOR_ID,
          isFulfilled: false,
          isHiddenByModeration: true,
          bloodGroup: "O_POSITIVE",
        },
      ],
    });
  await assert.rejects(
    () => respondToBloodPostService(VALID_UUID, RESPONDER_ID, {}, "STUDENT"),
    (err: unknown) => err instanceof AppError && err.statusCode === 404,
  );

  // 400 fulfilled post
  (prisma as unknown as Record<string, unknown>).$transaction = async (
    cb: (tx: unknown) => Promise<unknown>,
  ) =>
    cb({
      $queryRaw: async () => [
        {
          id: VALID_UUID,
          authorId: AUTHOR_ID,
          isFulfilled: true,
          isHiddenByModeration: false,
          bloodGroup: "O_POSITIVE",
        },
      ],
    });
  await assert.rejects(
    () => respondToBloodPostService(VALID_UUID, RESPONDER_ID, {}, "STUDENT"),
    (err: unknown) => err instanceof AppError && err.statusCode === 400,
  );

  // 400 self-volunteer
  (prisma as unknown as Record<string, unknown>).$transaction = async (
    cb: (tx: unknown) => Promise<unknown>,
  ) =>
    cb({
      $queryRaw: async () => [
        {
          id: VALID_UUID,
          authorId: RESPONDER_ID,
          isFulfilled: false,
          isHiddenByModeration: false,
          bloodGroup: "O_POSITIVE",
        },
      ],
    });
  await assert.rejects(
    () => respondToBloodPostService(VALID_UUID, RESPONDER_ID, {}, "STUDENT"),
    (err: unknown) => err instanceof AppError && err.statusCode === 400,
  );

  // 409 Prisma P2002 race
  (prisma as unknown as Record<string, unknown>).$transaction = async (
    cb: (tx: unknown) => Promise<unknown>,
  ) =>
    cb({
      $queryRaw: async () => [
        {
          id: VALID_UUID,
          authorId: AUTHOR_ID,
          isFulfilled: false,
          isHiddenByModeration: false,
          bloodGroup: "O_POSITIVE",
        },
      ],
      bloodResponse: {
        create: async () => {
          throw new Prisma.PrismaClientKnownRequestError("Unique failed", {
            code: "P2002",
            clientVersion: "7.10.0",
          });
        },
      },
    });
  await assert.rejects(
    () => respondToBloodPostService(VALID_UUID, RESPONDER_ID, {}, "STUDENT"),
    (err: unknown) => err instanceof AppError && err.statusCode === 409,
  );

  // 6. S1 & Q3: Resolve / Delete permission, hidden-post guard, idempotent cache preservation & report error matrix
  // Non-author non-admin -> 403
  (prisma as unknown as Record<string, unknown>).$transaction = async (
    cb: (tx: unknown) => Promise<unknown>,
  ) =>
    cb({
      $queryRaw: async () => [
        { id: VALID_UUID, authorId: AUTHOR_ID, isFulfilled: false, isHiddenByModeration: false },
      ],
    });
  await assert.rejects(
    () => resolveBloodPostService(VALID_UUID, THIRD_USER_ID, "STUDENT"),
    (err: unknown) => err instanceof AppError && err.statusCode === 403,
  );

  // Non-admin author resolving moderation-hidden post -> 403
  (prisma as unknown as Record<string, unknown>).$transaction = async (
    cb: (tx: unknown) => Promise<unknown>,
  ) =>
    cb({
      $queryRaw: async () => [
        { id: VALID_UUID, authorId: AUTHOR_ID, isFulfilled: false, isHiddenByModeration: true },
      ],
    });
  await assert.rejects(
    () => resolveBloodPostService(VALID_UUID, AUTHOR_ID, "STUDENT"),
    (err: unknown) => err instanceof AppError && err.statusCode === 403,
  );

  // Idempotent resolve preserves cache
  appCache.set(BLOOD_GLOBAL_COUNTS_CACHE_KEY, { total: 5, active: 2, urgent: 1, fulfilled: 3 }, 30);
  (prisma as unknown as Record<string, unknown>).$transaction = async (
    cb: (tx: unknown) => Promise<unknown>,
  ) =>
    cb({
      $queryRaw: async () => [
        { id: VALID_UUID, authorId: AUTHOR_ID, isFulfilled: true, isHiddenByModeration: false },
      ],
    });
  const idempotentRes = await resolveBloodPostService(VALID_UUID, AUTHOR_ID, "STUDENT");
  assert.equal(idempotentRes.isFulfilled, true);
  assert.notEqual(appCache.get(BLOOD_GLOBAL_COUNTS_CACHE_KEY), undefined);

  // Admin resolving hidden post succeeds and invalidates cache
  (prisma as unknown as Record<string, unknown>).$transaction = async (
    cb: (tx: unknown) => Promise<unknown>,
  ) =>
    cb({
      $queryRaw: async () => [
        { id: VALID_UUID, authorId: AUTHOR_ID, isFulfilled: false, isHiddenByModeration: true },
      ],
      bloodPost: {
        update: async () => ({ id: VALID_UUID, authorId: AUTHOR_ID, isFulfilled: true }),
      },
    });
  await resolveBloodPostService(VALID_UUID, ADMIN_ID, "ADMIN");
  assert.equal(appCache.get(BLOOD_GLOBAL_COUNTS_CACHE_KEY), undefined);

  // Delete resolves pending reports and invalidates cache
  appCache.set(BLOOD_GLOBAL_COUNTS_CACHE_KEY, { total: 5, active: 2, urgent: 1, fulfilled: 3 }, 30);
  let resolvedPendingOnDelete = false;
  (prisma as unknown as Record<string, unknown>).$transaction = async (
    cb: (tx: unknown) => Promise<unknown>,
  ) =>
    cb({
      $queryRaw: async () => [{ id: VALID_UUID, authorId: AUTHOR_ID }],
      contentReport: {
        updateMany: async () => {
          resolvedPendingOnDelete = true;
          return { count: 1 };
        },
      },
      bloodPost: {
        delete: async () => ({ id: VALID_UUID }),
      },
    });
  await deleteBloodPostService(VALID_UUID, AUTHOR_ID, "STUDENT");
  assert.equal(resolvedPendingOnDelete, true);
  assert.equal(appCache.get(BLOOD_GLOBAL_COUNTS_CACHE_KEY), undefined);

  // Report errors: 400 self-report, 409 duplicate PENDING, 409 DISMISSED, 409 P2002
  (prisma as unknown as Record<string, unknown>).$transaction = async (
    cb: (tx: unknown) => Promise<unknown>,
  ) =>
    cb({
      $queryRaw: async () => [
        {
          id: VALID_UUID,
          authorId: AUTHOR_ID,
          patientName: "Patient",
          patientCondition: "Dengue",
          bloodGroup: "O_POSITIVE",
          location: "DMCH",
          details: null,
          isHiddenByModeration: false,
        },
      ],
      contentReport: {
        findUnique: async () => null,
        create: async () => ({ id: "rep-1" }),
      },
    });
  await assert.rejects(
    () => reportBloodPostService(VALID_UUID, AUTHOR_ID, { reason: "SPAM" }),
    (err: unknown) => err instanceof AppError && err.statusCode === 400,
  );

  (prisma as unknown as Record<string, unknown>).$transaction = async (
    cb: (tx: unknown) => Promise<unknown>,
  ) =>
    cb({
      $queryRaw: async () => [
        {
          id: VALID_UUID,
          authorId: AUTHOR_ID,
          patientName: "Patient",
          patientCondition: "Dengue",
          bloodGroup: "O_POSITIVE",
          location: "DMCH",
          details: null,
          isHiddenByModeration: false,
        },
      ],
      contentReport: {
        findUnique: async () => ({ id: "rep-1", status: "PENDING" }),
      },
    });
  await assert.rejects(
    () => reportBloodPostService(VALID_UUID, THIRD_USER_ID, { reason: "SPAM" }),
    (err: unknown) => err instanceof AppError && err.statusCode === 409,
  );

  (prisma as unknown as Record<string, unknown>).$transaction = async (
    cb: (tx: unknown) => Promise<unknown>,
  ) =>
    cb({
      $queryRaw: async () => [
        {
          id: VALID_UUID,
          authorId: AUTHOR_ID,
          patientName: "Patient",
          patientCondition: "Dengue",
          bloodGroup: "O_POSITIVE",
          location: "DMCH",
          details: null,
          isHiddenByModeration: false,
        },
      ],
      contentReport: {
        findUnique: async () => ({ id: "rep-1", status: "DISMISSED" }),
      },
    });
  await assert.rejects(
    () => reportBloodPostService(VALID_UUID, THIRD_USER_ID, { reason: "SPAM" }),
    (err: unknown) => err instanceof AppError && err.statusCode === 409,
  );

  (prisma as unknown as Record<string, unknown>).$transaction = async (
    cb: (tx: unknown) => Promise<unknown>,
  ) =>
    cb({
      $queryRaw: async () => [
        {
          id: VALID_UUID,
          authorId: AUTHOR_ID,
          patientName: "Patient",
          patientCondition: "Dengue",
          bloodGroup: "O_POSITIVE",
          location: "DMCH",
          details: null,
          isHiddenByModeration: false,
        },
      ],
      contentReport: {
        findUnique: async () => null,
        create: async () => {
          throw new Prisma.PrismaClientKnownRequestError("Unique failed", {
            code: "P2002",
            clientVersion: "7.10.0",
          });
        },
      },
    });
  await assert.rejects(
    () => reportBloodPostService(VALID_UUID, THIRD_USER_ID, { reason: "SPAM" }),
    (err: unknown) => err instanceof AppError && err.statusCode === 409,
  );

  // 7. Q3: Admin resolveForumReportService runtime test for BLOOD_POST HIDE_CONTENT & DELETE_CONTENT
  for (const action of ["HIDE_CONTENT", "DELETE_CONTENT"] as const) {
    appCache.set(BLOOD_GLOBAL_COUNTS_CACHE_KEY, { total: 3, active: 2, urgent: 1, fulfilled: 1 }, 30);
    let hiddenUpdated = false;
    let bloodDeleted = false;
    (prisma as unknown as Record<string, unknown>).$transaction = async (
      cb: (tx: unknown) => Promise<unknown>,
    ) =>
      cb({
        $queryRaw: async () => [{ id: REPORT_UUID }],
        contentReport: {
          findUnique: async () => ({
            id: REPORT_UUID,
            status: "PENDING",
            targetType: "BLOOD_POST",
            targetId: VALID_UUID,
            targetAuthorId: AUTHOR_ID,
          }),
          updateMany: async () => ({ count: 1 }),
        },
        bloodPost: {
          updateMany: async () => {
            hiddenUpdated = true;
            return { count: 1 };
          },
          deleteMany: async () => {
            bloodDeleted = true;
            return { count: 1 };
          },
        },
      });
    (prisma.contentReport as unknown as Record<string, unknown>).findUnique = async () => ({
      id: REPORT_UUID,
      status: "ACTIONED",
      targetType: "BLOOD_POST",
      targetId: VALID_UUID,
    });

    await resolveForumReportService(REPORT_UUID, ADMIN_ID, {
      action,
      adminNote: "Reviewed",
    });
    assert.equal(appCache.get(BLOOD_GLOBAL_COUNTS_CACHE_KEY), undefined);
    if (action === "HIDE_CONTENT") {
      assert.equal(hiddenUpdated, true);
    } else {
      assert.equal(bloodDeleted, true);
    }
  }
});

test("Source & Prisma schema guards (S2, S3): single-query FOR UPDATE locks, bloodPostPublicSelect, composite indexes, and cloudinary cleanup hold", () => {
  const repoSrc = readApiFile("src/modules/blood/blood.repository.ts");
  assert.match(repoSrc, /FOR SHARE/);
  assert.match(repoSrc, /FOR UPDATE/);
  assert.equal((repoSrc.match(/tx\.bloodPost\.findUnique/g) ?? []).length, 0);
  assert.match(repoSrc, /bloodPostPublicSelect/);
  assert.match(repoSrc, /P2002/);
  assert.match(repoSrc, /autoHidden:\s*false/);
  assert.match(repoSrc, /orderBy:\s*\[\{\s*createdAt:\s*"desc"\s*\},\s*\{\s*id:\s*"desc"\s*\}\]/);
  assert.match(repoSrc, /take:\s*BLOOD_LIMITS\.maxDetailResponses/);

  const adminSchemaParsed = adminForumReportsQuerySchema.safeParse({
    query: { targetType: "BLOOD_POST", status: "PENDING" },
  });
  assert.equal(adminSchemaParsed.success, true);

  const adminModSrc = readApiFile("src/modules/admin/admin-moderation.service.ts");
  assert.match(adminModSrc, /"BLOOD_POST"/);
  assert.match(adminModSrc, /BLOOD_GLOBAL_COUNTS_CACHE_KEY/);

  const authSchema = readApiFile("prisma/schema/auth.prisma");
  assert.match(authSchema, /@@index\(\[bloodGroup,\s*isRestricted,\s*emailVerified\]\)/);

  const communitySchema = readApiFile("prisma/schema/community.prisma");
  assert.match(communitySchema, /BLOOD_POST/);
  assert.match(
    communitySchema,
    /@@index\(\[isHiddenByModeration,\s*isFulfilled,\s*urgency,\s*createdAt\(sort:\s*Desc\),\s*id\(sort:\s*Desc\)\]\)/,
  );
  assert.match(
    communitySchema,
    /@@index\(\[postId,\s*createdAt\(sort:\s*Asc\),\s*id\(sort:\s*Asc\)\]\)/,
  );

  const cloudinarySrc = readApiFile("src/lib/cloudinary.ts");
  assert.doesNotMatch(cloudinarySrc, /blood:\s*`\$\{PROJECT_ROOT_FOLDER\}\/blood`/);
});
