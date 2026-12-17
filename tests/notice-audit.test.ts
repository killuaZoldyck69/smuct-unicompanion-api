import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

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
  CACHED_NOTICE_LIST_LIMITS,
  NOTICE_LIMITS,
  deduplicateCopyTo,
  extractNoticePlainText,
  normalizeNoticePagination,
  noticeDetailCacheKey,
  resolveNoticeListCacheKey,
  sanitizeNoticeBodyHtml,
  sanitizeNoticePlainTextField,
  validateAndSanitizeNoticeBody,
} from "../src/modules/notice/notice.domain";
import {
  createNoticeSchema,
  getNoticesQuerySchema,
  noticeIdParamSchema,
  updateNoticeSchema,
} from "../src/modules/notice/notice.schema";
import {
  noticeReadLimiter,
  noticeWriteLimiter,
} from "../src/modules/notice/notice.routes";
import { createNotice } from "../src/modules/notice/notice.controller";
import {
  deleteNoticeById,
  findPaginatedNotices,
  noticePublicSelect,
  updateNoticeById,
} from "../src/modules/notice/notice.repository";
import {
  createNoticeService,
  invalidateNoticeCaches,
  sanitizeCreateNoticePayload,
  sanitizeUpdateNoticePayload,
} from "../src/modules/notice/notice.service";

const VALID_UUID = "11111111-1111-4111-8111-111111111111";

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

function makeSampleNotice(overrides: Record<string, unknown> = {}) {
  const now = new Date("2026-12-06T00:00:00.000Z");
  return {
    id: VALID_UUID,
    referenceNo: "SMUCT/REG/2026/001",
    title: "Spring Schedule",
    category: "ACADEMIC",
    body: "<p>Classes resume.</p>",
    issuerName: "Dr. Rahman",
    issuerDesignation: "Registrar",
    copyTo: ["All Deans"],
    issueDate: now,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

test("API-15: Notice HTML sanitizer neutralizes XSS/comments, preserves formatting, and cleans metadata", () => {
  const dirtyHtml =
    '<!--category:ACADEMIC--><p style="text-align: JUSTIFY; color: red" onclick="alert(1)"><b>Exam</b> notice <script>alert(1)</script><iframe src="https://evil.test"></iframe><svg onload="alert(1)"></svg><a href="javascript:alert(1)">click</a></p><ul><li>Bring ID</li></ul>';
  const cleanHtml = sanitizeNoticeBodyHtml(dirtyHtml);

  assert.equal(cleanHtml.includes("<!--category"), false);
  assert.equal(cleanHtml.includes("<script"), false);
  assert.equal(cleanHtml.includes("<iframe"), false);
  assert.equal(cleanHtml.includes("<svg"), false);
  assert.equal(cleanHtml.includes("onclick"), false);
  assert.equal(cleanHtml.includes("javascript:"), false);
  assert.equal(cleanHtml.includes("color: red"), false);
  assert.equal(cleanHtml.includes('style="text-align: justify"'), true);
  assert.equal(cleanHtml.includes("<b>Exam</b>"), true);
  assert.equal(cleanHtml.includes("<ul><li>Bring ID</li></ul>"), true);

  assert.equal(extractNoticePlainText(cleanHtml), "Exam notice click Bring ID");

  const emptyMarkup = validateAndSanitizeNoticeBody("<p><br></p><script>x()</script>");
  assert.equal(Boolean(emptyMarkup.error), true);

  const oversizedPlain = validateAndSanitizeNoticeBody(
    `<p>${"A".repeat(NOTICE_LIMITS.bodyPlainMax + 1)}</p>`,
  );
  assert.equal(Boolean(oversizedPlain.error), true);

  assert.equal(
    sanitizeNoticePlainTextField("  <b>Midterm</b> &amp; Final <script>x</script> "),
    "Midterm & Final",
  );

  assert.deepEqual(
    deduplicateCopyTo([
      "  Deans ",
      "deans",
      "<script>evil</script>",
      "<b>Heads</b>",
      "heads",
    ]),
    ["Deans", "Heads"],
  );

  const sanitizedCreate = sanitizeCreateNoticePayload({
    referenceNo: "<b>SMUCT/REG/01</b>",
    title: " <i>Spring</i> Schedule ",
    category: "ACADEMIC",
    body: '<!--category:ACADEMIC--><p style="text-align: justify">Classes resume.</p>',
    issuerName: "Dr. <b>Rahman</b>",
    issuerDesignation: "Registrar <script>x</script>",
    copyTo: ["All Deans", "all deans"],
    idempotencyKey: "notice-key-1234",
  });
  assert.equal(sanitizedCreate.referenceNo, "SMUCT/REG/01");
  assert.equal(sanitizedCreate.title, "Spring Schedule");
  assert.equal(sanitizedCreate.issuerName, "Dr. Rahman");
  assert.equal(sanitizedCreate.issuerDesignation, "Registrar");
  assert.deepEqual(sanitizedCreate.copyTo, ["All Deans"]);
  assert.equal(sanitizedCreate.idempotencyKey, "notice-key-1234");
  assert.equal(
    sanitizedCreate.body,
    '<p style="text-align: justify">Classes resume.</p>',
  );

  assert.throws(
    () =>
      sanitizeUpdateNoticePayload({
        title: "<script>alert(1)</script>",
      }),
    /cannot be empty/i,
  );
});

test("API-16 & S2: Notice Zod schemas enforce strict UUID params, bounds, idempotencyKey, non-empty updates, and query filters", () => {
  assert.equal(
    createNoticeSchema.safeParse({
      body: {
        referenceNo: "A".repeat(NOTICE_LIMITS.referenceNoMax + 1),
        title: "Valid",
        body: "Body",
        issuerName: "Registrar",
        issuerDesignation: "Officer",
      },
    }).success,
    false,
  );

  assert.equal(
    createNoticeSchema.safeParse({
      body: {
        referenceNo: "REF-1",
        title: "Valid",
        body: "Body",
        issuerName: "Registrar",
        issuerDesignation: "Officer",
        copyTo: Array.from(
          { length: NOTICE_LIMITS.copyToMaxItems + 1 },
          (_, i) => `Unit ${i}`,
        ),
      },
    }).success,
    false,
  );

  assert.equal(
    createNoticeSchema.safeParse({
      body: {
        referenceNo: "REF-1",
        title: "Valid",
        body: "Body",
        issuerName: "Registrar",
        issuerDesignation: "Officer",
        idempotencyKey: "short",
      },
    }).success,
    false,
  );
  assert.equal(
    createNoticeSchema.safeParse({
      body: {
        referenceNo: "REF-1",
        title: "Valid",
        body: "Body",
        issuerName: "Registrar",
        issuerDesignation: "Officer",
        idempotencyKey: "bad key with spaces!",
      },
    }).success,
    false,
  );
  assert.equal(
    createNoticeSchema.safeParse({
      body: {
        referenceNo: "REF-1",
        title: "Valid",
        body: "Body",
        issuerName: "Registrar",
        issuerDesignation: "Officer",
        idempotencyKey: "notice_2026-12-06_01",
      },
    }).success,
    true,
  );

  assert.equal(
    updateNoticeSchema.safeParse({ body: { title: "Missing params" } }).success,
    false,
  );
  assert.equal(
    updateNoticeSchema.safeParse({
      params: { id: "bad-id" },
      body: { title: "Invalid UUID" },
    }).success,
    false,
  );
  assert.equal(
    updateNoticeSchema.safeParse({
      params: { id: VALID_UUID },
      body: {},
    }).success,
    false,
  );
  assert.equal(
    updateNoticeSchema.safeParse({
      params: { id: VALID_UUID },
      body: { referenceNo: null },
    }).success,
    false,
  );
  assert.equal(
    updateNoticeSchema.safeParse({
      params: { id: VALID_UUID },
      body: { category: "transport" },
    }).success,
    true,
  );

  assert.equal(
    noticeIdParamSchema.safeParse({ params: { id: "not-a-uuid" } }).success,
    false,
  );

  assert.equal(
    getNoticesQuerySchema.safeParse({
      query: { limit: String(NOTICE_LIMITS.maxLimit + 1) },
    }).success,
    false,
  );
  assert.equal(
    getNoticesQuerySchema.safeParse({
      query: { page: String(NOTICE_LIMITS.maxPage + 1) },
    }).success,
    false,
  );
  assert.equal(
    getNoticesQuerySchema.safeParse({
      query: { search: "s".repeat(NOTICE_LIMITS.searchMax + 1) },
    }).success,
    false,
  );
  assert.equal(
    getNoticesQuerySchema.safeParse({
      query: { category: "EXAM" },
    }).success,
    false,
  );

  const parsedQuery = getNoticesQuerySchema.parse({
    query: { category: " academic ", page: "1", limit: "3" },
  });
  assert.equal(parsedQuery.query.category, "ACADEMIC");
  assert.equal(parsedQuery.query.limit, 3);
});

test("API-8: Notice read and write limiters isolate per-user quotas behind shared campus NAT IP", () => {
  const sharedIp = "203.0.113.55";

  for (let i = 0; i < 120; i += 1) {
    let passed = false;
    noticeReadLimiter(
      { user: { id: "user-nat-1" }, ip: sharedIp } as never,
      createMockRes() as never,
      () => {
        passed = true;
      },
    );
    assert.equal(passed, true);
  }

  const blockedReadRes = createMockRes();
  let blockedReadNext = false;
  noticeReadLimiter(
    { user: { id: "user-nat-1" }, ip: sharedIp } as never,
    blockedReadRes as never,
    () => {
      blockedReadNext = true;
    },
  );
  assert.equal(blockedReadNext, false);
  assert.equal(blockedReadRes.statusCode, 429);

  let siblingPassed = false;
  noticeReadLimiter(
    { user: { id: "user-nat-2" }, ip: sharedIp } as never,
    createMockRes() as never,
    () => {
      siblingPassed = true;
    },
  );
  assert.equal(siblingPassed, true);

  for (let i = 0; i < 20; i += 1) {
    let writePassed = false;
    noticeWriteLimiter(
      { user: { id: "admin-nat-1" }, ip: sharedIp } as never,
      createMockRes() as never,
      () => {
        writePassed = true;
      },
    );
    assert.equal(writePassed, true);
  }

  const blockedWriteRes = createMockRes();
  let blockedWriteNext = false;
  noticeWriteLimiter(
    { user: { id: "admin-nat-1" }, ip: sharedIp } as never,
    blockedWriteRes as never,
    () => {
      blockedWriteNext = true;
    },
  );
  assert.equal(blockedWriteNext, false);
  assert.equal(blockedWriteRes.statusCode, 429);

  let siblingAdminPassed = false;
  noticeWriteLimiter(
    { user: { id: "admin-nat-2" }, ip: sharedIp } as never,
    createMockRes() as never,
    () => {
      siblingAdminPassed = true;
    },
  );
  assert.equal(siblingAdminPassed, true);
});

test("API-18, S1 & Q1: Pagination defaults handle 0/null cleanly and cache keys resist appCache pollution", () => {
  const zeroInputs = normalizeNoticePagination({ page: 0, limit: 0 });
  assert.equal(zeroInputs.page, NOTICE_LIMITS.defaultPage);
  assert.equal(zeroInputs.limit, NOTICE_LIMITS.defaultLimit);

  const nullishInputs = normalizeNoticePagination({
    page: null as unknown as number,
    limit: "" as unknown as number,
  });
  assert.equal(nullishInputs.page, NOTICE_LIMITS.defaultPage);
  assert.equal(nullishInputs.limit, NOTICE_LIMITS.defaultLimit);

  for (const allowedLimit of CACHED_NOTICE_LIST_LIMITS) {
    const shallow = normalizeNoticePagination({
      page: 1,
      limit: allowedLimit,
      category: "ALL",
    });
    assert.equal(
      resolveNoticeListCacheKey(shallow),
      `notices:list:c=ALL:p=1:l=${allowedLimit}`,
    );
  }

  assert.equal(
    resolveNoticeListCacheKey(normalizeNoticePagination({ page: 1, limit: 7 })),
    null,
  );
  assert.equal(
    resolveNoticeListCacheKey(normalizeNoticePagination({ page: 1, limit: 50 })),
    null,
  );
  assert.equal(
    resolveNoticeListCacheKey(
      normalizeNoticePagination({ page: 1, limit: 20, sortBy: "title" }),
    ),
    null,
  );
  assert.equal(
    resolveNoticeListCacheKey(
      normalizeNoticePagination({ page: 1, limit: 20, sortOrder: "asc" }),
    ),
    null,
  );
  assert.equal(
    resolveNoticeListCacheKey(
      normalizeNoticePagination({ page: 1, limit: 20, search: "midterm" }),
    ),
    null,
  );
  assert.equal(
    resolveNoticeListCacheKey(
      normalizeNoticePagination({
        page: NOTICE_LIMITS.maxCachedPage + 1,
        limit: 20,
      }),
    ),
    null,
  );

  appCache.clear();
  const listKey = resolveNoticeListCacheKey(
    normalizeNoticePagination({ page: 1, limit: 3, category: "ALL" }),
  )!;
  const detailKey = noticeDetailCacheKey(VALID_UUID);
  appCache.set(listKey, { items: [] }, 60);
  appCache.set(detailKey, { id: VALID_UUID }, 60);
  appCache.set("admin:dashboard-stats", { totalStudents: 10 }, 20);
  appCache.set("directory:teachers:departments", ["CSE"], 60);

  invalidateNoticeCaches();

  assert.equal(appCache.get(listKey), undefined);
  assert.equal(appCache.get(detailKey), undefined);
  assert.equal(appCache.get("admin:dashboard-stats"), undefined);
  assert.deepEqual(appCache.get("directory:teachers:departments"), ["CSE"]);
  appCache.clear();
});

test("S2, S3, S5 & Q4: Idempotent create replay, page-1 count skip, fail-closed auth, and P2025 -> 404 hold at runtime", async () => {
  assert.equal("idempotencyKey" in noticePublicSelect, false);

  const origFindUnique = prisma.notice.findUnique;
  const origFindMany = prisma.notice.findMany;
  const origCount = prisma.notice.count;
  const origUpdate = prisma.notice.update;
  const origDelete = prisma.notice.delete;
  const origUserFindMany = prisma.user.findMany;

  try {
    // S2: idempotent replay returns existing notice without cache flush or user broadcast
    const existingNotice = makeSampleNotice();
    let userLookupCalled = false;
    appCache.set("admin:dashboard-stats", { cached: true }, 20);

    prisma.notice.findUnique = (async () =>
      existingNotice) as unknown as typeof prisma.notice.findUnique;
    prisma.user.findMany = (async () => {
      userLookupCalled = true;
      return [];
    }) as unknown as typeof prisma.user.findMany;

    const replayed = await createNoticeService(
      {
        referenceNo: "SMUCT/REG/2026/001",
        title: "Spring Schedule",
        category: "ACADEMIC",
        body: "<p>Classes resume.</p>",
        issuerName: "Dr. Rahman",
        issuerDesignation: "Registrar",
        copyTo: ["All Deans"],
        idempotencyKey: "notice-replay-key-1",
      },
      "admin-1",
    );

    assert.equal(replayed.id, VALID_UUID);
    assert.equal(userLookupCalled, false);
    assert.deepEqual(appCache.get("admin:dashboard-stats"), { cached: true });
    appCache.clear();

    // S3: page 1 with items.length < limit skips count()
    let countCalls = 0;
    prisma.notice.findMany = (async () => [
      existingNotice,
    ]) as unknown as typeof prisma.notice.findMany;
    prisma.notice.count = (async () => {
      countCalls += 1;
      return 1;
    }) as unknown as typeof prisma.notice.count;

    const shortPage = await findPaginatedNotices(
      normalizeNoticePagination({ page: 1, limit: 20 }),
    );
    assert.equal(countCalls, 0);
    assert.equal(shortPage.pagination.totalCount, 1);
    assert.equal(shortPage.pagination.hasNextPage, false);

    // S3: page 1 with items.length === limit executes count()
    prisma.notice.findMany = (async () => [
      existingNotice,
      existingNotice,
      existingNotice,
    ]) as unknown as typeof prisma.notice.findMany;
    prisma.notice.count = (async () => {
      countCalls += 1;
      return 12;
    }) as unknown as typeof prisma.notice.count;

    const fullPage = await findPaginatedNotices(
      normalizeNoticePagination({ page: 1, limit: 3 }),
    );
    assert.equal(countCalls, 1);
    assert.equal(fullPage.pagination.totalCount, 12);
    assert.equal(fullPage.pagination.hasNextPage, true);

    // S5: controller fails closed with 401 when req.user.id is missing
    let forwardedErr: unknown = null;
    await new Promise<void>((resolve) => {
      createNotice(
        { body: {} } as never,
        createMockRes() as never,
        (err?: unknown) => {
          forwardedErr = err ?? null;
          resolve();
        },
      );
    });
    assert.equal(forwardedErr instanceof AppError, true);
    assert.equal((forwardedErr as AppError).statusCode, 401);

    // Q4: updateNoticeById & deleteNoticeById map Prisma P2025 to AppError 404
    const p2025Error = new Prisma.PrismaClientKnownRequestError(
      "Record to update not found.",
      { code: "P2025", clientVersion: "7.10.0" },
    );
    prisma.notice.update = (async () => {
      throw p2025Error;
    }) as unknown as typeof prisma.notice.update;
    prisma.notice.delete = (async () => {
      throw p2025Error;
    }) as unknown as typeof prisma.notice.delete;

    await assert.rejects(
      () => updateNoticeById(VALID_UUID, { title: "Updated" }),
      (err: unknown) => err instanceof AppError && err.statusCode === 404,
    );
    await assert.rejects(
      () => deleteNoticeById(VALID_UUID),
      (err: unknown) => err instanceof AppError && err.statusCode === 404,
    );
  } finally {
    prisma.notice.findUnique = origFindUnique;
    prisma.notice.findMany = origFindMany;
    prisma.notice.count = origCount;
    prisma.notice.update = origUpdate;
    prisma.notice.delete = origDelete;
    prisma.user.findMany = origUserFindMany;
  }
});

test("API-5, API-12, API-21 & Q2-Q4: Notice module, shared sanitizer, notifications filter, indexes, and cleanup guards hold", () => {
  const routesSrc = readApiFile("src/modules/notice/notice.routes.ts");
  assert.equal(/router\.put\s*\(/.test(routesSrc), false);
  assert.match(routesSrc, /requireAuth,\s*noticeReadLimiter/);
  assert.match(routesSrc, /requireAuth,\s*requireAdmin,\s*noticeWriteLimiter/);

  const controllerSrc = readApiFile("src/modules/notice/notice.controller.ts");
  assert.equal(/\bas\s+any\b/.test(controllerSrc), false);
  assert.match(controllerSrc, /res\.setHeader\("Cache-Control", "private, no-cache"\)/);
  assert.match(controllerSrc, /!req\.user\?\.id/);

  const domainSrc = readApiFile("src/modules/notice/notice.domain.ts");
  assert.match(domainSrc, /\.\.\/\.\.\/utils\/html-sanitizer/);
  assert.equal(domainSrc.includes('typeof raw !== "string"'), false);

  const schemaSrc = readApiFile("src/modules/notice/notice.schema.ts");
  assert.equal((schemaSrc.match(/\.default\("GENERAL"\)/g) ?? []).length, 1);

  const serviceSrc = readApiFile("src/modules/notice/notice.service.ts");
  assert.equal(serviceSrc.includes("notice.cache"), false);
  assert.equal(serviceSrc.includes("prisma.user.findMany"), false);
  assert.equal(serviceSrc.includes("NOTICE_UPDATED"), false);
  assert.equal(serviceSrc.includes("NOTICE_REMOVED"), false);
  assert.match(serviceSrc, /notice\.broadcast_notification_failed/);
  assert.equal(
    /export const getAllNoticesService = async/.test(serviceSrc),
    false,
  );
  assert.equal(
    /export const getNoticeByIdService = async/.test(serviceSrc),
    false,
  );
  assert.match(serviceSrc, /void createNotificationsForAllUsers\(/);
  assert.match(serviceSrc, /invalidateNoticeCaches\(\)/);
  assert.match(serviceSrc, /appCache\.getOrSet\(/);

  const repoSrc = readApiFile("src/modules/notice/notice.repository.ts");
  assert.equal(/\bany\b/.test(repoSrc), false);
  assert.equal(repoSrc.includes("findAllNotices"), false);
  assert.equal(repoSrc.includes("equals: category.toUpperCase()"), false);
  assert.equal(repoSrc.includes("normalizeNoticePagination"), false);
  assert.match(repoSrc, /where\.category = category/);
  assert.match(repoSrc, /select:\s*noticePublicSelect/);
  assert.match(repoSrc, /error\.code === "P2025"/);

  const notifRepoSrc = readApiFile("src/modules/notification/notification.repository.ts");
  assert.match(notifRepoSrc, /isRestricted:\s*false,\s*\r?\n\s*emailVerified:\s*true,/);

  const schemaPrismaSrc = readApiFile("prisma/schema/notice.prisma");
  assert.match(schemaPrismaSrc, /idempotencyKey\s+String\?\s+@unique/);
  assert.match(schemaPrismaSrc, /@@index\(\[createdAt\(sort: Desc\), id\(sort: Desc\)\]\)/);
  assert.match(schemaPrismaSrc, /@@index\(\[category, createdAt\(sort: Desc\), id\(sort: Desc\)\]\)/);

  assert.equal(
    fs.existsSync(path.resolve(process.cwd(), "src/modules/notice/notice.cache.ts")),
    false,
  );
  assert.equal(
    fs.existsSync(path.resolve(process.cwd(), "scripts/add_notice_category.mjs")),
    false,
  );
});
