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
  ALUMNI_LIMITS,
  aggregateNormalizedDepartments,
  deduplicateBulkAlumniBatch,
  expandAlumniDepartmentFilter,
  resolveAlumniListCacheKey,
} from "../src/modules/alumni/alumni.domain";
import {
  alumniIdParamSchema,
  bulkCreateAlumniSchema,
  createAlumniSchema,
  getAlumniQuerySchema,
  updateAlumniSchema,
} from "../src/modules/alumni/alumni.schema";
import {
  ALUMNI_DEFAULT_ORDER_BY,
  alumniPublicSelect,
} from "../src/modules/alumni/alumni.repository";
import {
  bulkCreateAlumniService,
  createAlumniService,
  deleteAlumniService,
  getAllAlumniService,
  getAlumniDepartmentsService,
  mapAlumniUniqueConstraintError,
  updateAlumniService,
} from "../src/modules/alumni/alumni.service";
import {
  getAllAlumni,
  getAlumniById,
  getAlumniDepartments,
} from "../src/modules/alumni/alumni.controller";
import {
  alumniBulkLimiter,
  alumniReadLimiter,
  alumniWriteLimiter,
} from "../src/modules/alumni/alumni.routes";

const VALID_UUID = "11111111-1111-4111-8111-111111111111";
const VALID_UUID_2 = "22222222-2222-4222-8222-222222222222";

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

function makeAlumniRow(overrides: Record<string, unknown> = {}) {
  const now = new Date("2026-12-07T00:00:00.000Z");
  return {
    id: VALID_UUID,
    studentId: "201071001",
    name: "Tanvir Hasan",
    email: "tanvir@smuct.edu.bd",
    phone: "+8801712345678",
    batch: "16th",
    graduationYear: 2021,
    department: "Computer Science & Engineering",
    degree: "B.Sc. in CSE",
    currentCompany: "Brain Station 23",
    currentPosition: "Senior Software Engineer",
    skills: ["TypeScript", "Node.js"],
    linkedInUrl: "https://linkedin.com/in/tanvir",
    personalWebsiteUrl: "https://tanvir.dev",
    image: "https://res.cloudinary.com/demo/image/upload/v1/profile.jpg",
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

test("F1: updateAlumniSchema preserves omitted skills, rejects empty {}, and validates UUID params", () => {
  const partial = updateAlumniSchema.parse({
    params: { id: VALID_UUID },
    body: { currentCompany: "Google" },
  });
  assert.equal(partial.body.currentCompany, "Google");
  assert.equal("skills" in partial.body, false);
  assert.equal(partial.body.skills, undefined);

  const clearing = updateAlumniSchema.parse({
    params: { id: VALID_UUID },
    body: { email: "   ", studentId: "", image: "", linkedInUrl: "" },
  });
  assert.equal(clearing.body.email, null);
  assert.equal(clearing.body.studentId, null);
  assert.equal(clearing.body.image, null);
  assert.equal(clearing.body.linkedInUrl, null);

  assert.equal(
    updateAlumniSchema.safeParse({ params: { id: VALID_UUID }, body: {} })
      .success,
    false,
  );
  assert.equal(
    updateAlumniSchema.safeParse({
      params: { id: "not-a-uuid" },
      body: { currentCompany: "Google" },
    }).success,
    false,
  );
});

test("F2 & F3: createAlumniSchema normalizes blank fields to null, enforces studentId/phone/URLs/image, and deduplicates skills", () => {
  const parsed = createAlumniSchema.parse({
    body: {
      studentId: " 201 071 001 ",
      name: "  Tanvir   Hasan  ",
      email: "  TANVIR@SMUCT.EDU.BD ",
      phone: "01712-345678",
      batch: " 16th ",
      graduationYear: "2021",
      department: "Computer Science & Engineering",
      degree: "   ",
      currentCompany: "",
      skills: "React, react, Node.js; node.js , TypeScript",
      linkedInUrl: "linkedin.com/in/tanvir",
      personalWebsiteUrl: "   ",
      image: "https://res.cloudinary.com/demo/image/upload/v1/avatar.jpg",
    },
  });

  assert.equal(parsed.body.studentId, "201071001");
  assert.equal(parsed.body.name, "Tanvir Hasan");
  assert.equal(parsed.body.email, "tanvir@smuct.edu.bd");
  assert.equal(parsed.body.phone, "+8801712345678");
  assert.equal(parsed.body.degree, null);
  assert.equal(parsed.body.currentCompany, null);
  assert.equal(parsed.body.linkedInUrl, "https://linkedin.com/in/tanvir");
  assert.equal(parsed.body.personalWebsiteUrl, null);
  assert.deepEqual(parsed.body.skills, ["React", "Node.js", "TypeScript"]);

  const badInputs: Array<Record<string, unknown>> = [
    { studentId: "abc123" },
    { studentId: "123" },
    { phone: "invalid-phone-abc" },
    { linkedInUrl: "http://localhost:3000/in/x" },
    { personalWebsiteUrl: "http://127.0.0.1/admin" },
    { linkedInUrl: "javascript:alert(1)" },
    { image: "http://example.com/non-https.jpg" },
    { image: "data:image/png;base64,iVBORw0KGgo=" },
    { image: "https://192.168.1.10/avatar.jpg" },
    {
      skills: Array.from(
        { length: ALUMNI_LIMITS.skillsMaxCount + 1 },
        (_, i) => `Skill-${i}`,
      ),
    },
    {
      skills: Array.from(
        { length: ALUMNI_LIMITS.skillsRawMaxCount + 1 },
        () => "React",
      ),
    },
    {
      skills: "React,".repeat(600),
    },
  ];

  for (const override of badInputs) {
    const res = createAlumniSchema.safeParse({
      body: {
        name: "Test Alumnus",
        batch: "16th",
        graduationYear: 2021,
        department: "CSE",
        ...override,
      },
    });
    assert.equal(
      res.success,
      false,
      `Expected failure for ${JSON.stringify(override)}`,
    );
  }

  // U1: User-friendly missing-field messages
  const missingReq = createAlumniSchema.safeParse({
    body: { graduationYear: 2021 },
  });
  assert.equal(missingReq.success, false);
  if (!missingReq.success) {
    const messages = missingReq.error.issues.map((i) => i.message);
    assert.ok(messages.includes("Name is required"));
    assert.ok(messages.includes("Batch is required"));
    assert.ok(messages.includes("Department is required"));
  }
});

test("F3 & API-16: getAlumniQuerySchema and alumniIdParamSchema reject malformed params and retire ?all=true", () => {
  const validQuery = getAlumniQuerySchema.parse({
    query: { page: "2", limit: "15", department: "CSE", search: "Tanvir", all: "true" },
  });
  assert.equal(validQuery.query.page, 2);
  assert.equal(validQuery.query.limit, 15);
  assert.equal(validQuery.query.department, "CSE");
  assert.equal(validQuery.query.search, "Tanvir");
  assert.equal("all" in validQuery.query, false);

  assert.equal(
    getAlumniQuerySchema.safeParse({ query: { search: ["a", "b"] } }).success,
    false,
  );
  assert.equal(
    getAlumniQuerySchema.safeParse({ query: { limit: "100" } }).success,
    false,
  );
  assert.equal(
    getAlumniQuerySchema.safeParse({ query: { page: "201" } }).success,
    false,
  );
  assert.equal(
    alumniIdParamSchema.safeParse({ params: { id: "bad-id" } }).success,
    false,
  );
  assert.equal(
    alumniIdParamSchema.safeParse({ params: { id: VALID_UUID } }).success,
    true,
  );
  assert.equal(
    bulkCreateAlumniSchema.safeParse({ body: [] }).success,
    false,
  );
});

test("F4 & F5: department alias expansion, cache key gating, and department count merging hold", () => {
  assert.deepEqual(expandAlumniDepartmentFilter("all"), []);
  const cseAliases = expandAlumniDepartmentFilter("CSE");
  assert.ok(cseAliases.includes("CSE"));
  assert.ok(cseAliases.includes("Computer Science and Engineering"));
  assert.ok(cseAliases.includes("Computer Science & Engineering"));

  // S2: symmetric '&' <-> 'and' expansion and cache key resolution
  const ampersandAliases = expandAlumniDepartmentFilter(
    "Computer Science & Engineering",
  );
  assert.ok(ampersandAliases.includes("CSE"));
  assert.ok(ampersandAliases.includes("Computer Science and Engineering"));
  assert.equal(
    resolveAlumniListCacheKey({
      department: "Computer Science & Engineering",
      search: "",
      page: 1,
      limit: 20,
    }),
    "alumni:list:d=cse:p=1:l=20",
  );

  assert.equal(
    resolveAlumniListCacheKey({ department: "CSE", search: "", page: 1, limit: 20 }),
    "alumni:list:d=cse:p=1:l=20",
  );
  assert.equal(
    resolveAlumniListCacheKey({ department: null, search: "", page: 1, limit: 15 }),
    "alumni:list:d=all:p=1:l=15",
  );
  assert.equal(
    resolveAlumniListCacheKey({ department: "CSE", search: "tanvir", page: 1, limit: 20 }),
    null,
  );
  assert.equal(
    resolveAlumniListCacheKey({ department: "CSE", search: "", page: 11, limit: 20 }),
    null,
  );
  assert.equal(
    resolveAlumniListCacheKey({ department: "CSE", search: "", page: 1, limit: 25 }),
    null,
  );
  assert.equal(
    resolveAlumniListCacheKey({ department: "Custom Dept", search: "", page: 1, limit: 20 }),
    null,
  );

  const merged = aggregateNormalizedDepartments([
    { department: "CSE", count: 3 },
    { department: " cse ", count: 2 },
    { department: "BBA", count: 4 },
  ]);
  assert.deepEqual(merged, [
    { department: "BBA", count: 4 },
    { department: "CSE", count: 5 },
  ]);
});

test("F8: deduplicateBulkAlumniBatch preserves same-name alumni with distinct identifiers", () => {
  const { candidates, skippedRecords, studentIds, emails } =
    deduplicateBulkAlumniBatch([
      {
        name: "Md. Tanvir Ahmed",
        department: "CSE",
        batch: "16th",
        studentId: "201071001",
        email: "tanvir1@smuct.edu.bd",
      },
      {
        name: "Md. Tanvir Ahmed",
        department: "CSE",
        batch: "16th",
        studentId: "201071002",
        email: "tanvir2@smuct.edu.bd",
      },
      {
        name: "Duplicate ID",
        department: "CSE",
        batch: "16th",
        studentId: "201071001",
        email: "other@smuct.edu.bd",
      },
      {
        name: "Duplicate Email",
        department: "CSE",
        batch: "16th",
        studentId: "201071009",
        email: "TANVIR2@SMUCT.EDU.BD",
      },
      {
        name: "No ID One",
        department: "BBA",
        batch: "18th",
        studentId: null,
        email: null,
      },
      {
        name: "No ID One",
        department: "BBA",
        batch: "18th",
        studentId: null,
        email: null,
      },
    ]);

  assert.equal(candidates.length, 3);
  assert.equal(skippedRecords.length, 3);
  assert.deepEqual(studentIds, ["201071001", "201071002"]);
  assert.deepEqual(emails, ["tanvir1@smuct.edu.bd", "tanvir2@smuct.edu.bd"]);
});

test("F7: alumniReadLimiter, alumniWriteLimiter, and alumniBulkLimiter isolate per-user quotas behind campus NAT", () => {
  const runMiddleware = (
    mw: (req: Request, res: Response, next: NextFunction) => void,
    userId: string,
  ) => {
    const req = {
      ip: "103.10.10.1",
      user: { id: userId },
      headers: {},
    } as unknown as Request;
    const res = createMockRes();
    let calledNext = false;
    mw(req, res as unknown as Response, () => {
      calledNext = true;
    });
    return { calledNext, statusCode: res.statusCode };
  };

  for (let i = 0; i < 10; i++) {
    assert.equal(runMiddleware(alumniBulkLimiter, "admin-nat-a").calledNext, true);
  }
  assert.equal(runMiddleware(alumniBulkLimiter, "admin-nat-a").statusCode, 429);
  assert.equal(runMiddleware(alumniBulkLimiter, "admin-nat-b").calledNext, true);

  assert.equal(runMiddleware(alumniReadLimiter, "student-nat-a").calledNext, true);
  assert.equal(runMiddleware(alumniWriteLimiter, "admin-nat-b").calledNext, true);
});

test("F2, F4, F9: service caching, phone search exclusion, P2002->409 mapping, concurrent bulk skips, and Cache-Control headers hold", async (t) => {
  appCache.clear();
  const alumniDelegate = prisma.alumni as unknown as Record<string, unknown>;
  const origFindMany = alumniDelegate.findMany;
  const origCount = alumniDelegate.count;
  const origCreate = alumniDelegate.create;
  const origUpdate = alumniDelegate.update;
  const origFindUnique = alumniDelegate.findUnique;
  const origDelete = alumniDelegate.delete;
  const origCreateMany = alumniDelegate.createMany;
  const origGroupBy = alumniDelegate.groupBy;

  t.after(() => {
    alumniDelegate.findMany = origFindMany;
    alumniDelegate.count = origCount;
    alumniDelegate.create = origCreate;
    alumniDelegate.update = origUpdate;
    alumniDelegate.findUnique = origFindUnique;
    alumniDelegate.delete = origDelete;
    alumniDelegate.createMany = origCreateMany;
    alumniDelegate.groupBy = origGroupBy;
    appCache.clear();
  });

  let findManyCalls = 0;
  let countCalls = 0;
  let capturedWhere: Record<string, unknown> | undefined;
  alumniDelegate.findMany = async (args: { where?: Record<string, unknown> }) => {
    findManyCalls += 1;
    capturedWhere = args.where;
    return [makeAlumniRow()];
  };
  alumniDelegate.count = async () => {
    countCalls += 1;
    return 1;
  };
  alumniDelegate.groupBy = async () => [{ department: "CSE", _count: { department: 2 } }];

  // 1. List caching + S3 page-1 count skip when alumni.length < limit
  const first = await getAllAlumniService({ department: "CSE", page: 1, limit: 20 });
  const second = await getAllAlumniService({ department: "CSE", page: 1, limit: 20 });
  assert.equal(first.data.length, 1);
  assert.equal(second.data.length, 1);
  assert.equal(findManyCalls, 1);
  assert.equal(countCalls, 0);

  // S3: page-1 count IS invoked when alumni.length === limit
  alumniDelegate.findMany = async () => [makeAlumniRow(), makeAlumniRow({ id: VALID_UUID_2 })];
  alumniDelegate.count = async () => {
    countCalls += 1;
    return 5;
  };
  const fullPageOne = await getAllAlumniService({ search: "Tanvir", page: 1, limit: 2 });
  assert.equal(fullPageOne.meta.total, 5);
  assert.equal(countCalls, 1);

  // Restore findMany for search phone-exclusion check
  alumniDelegate.findMany = async (args: { where?: Record<string, unknown> }) => {
    findManyCalls += 1;
    capturedWhere = args.where;
    return [makeAlumniRow()];
  };

  // 2. Search excludes phone
  await getAllAlumniService({ search: "01712345678", page: 1, limit: 20 });
  const serializedWhere = JSON.stringify(capturedWhere);
  assert.equal(serializedWhere.includes('"phone"'), false);

  // 3. Departments caching
  await getAlumniDepartmentsService();
  assert.ok(appCache.get("alumni:departments"));

  // 4. P2002 -> 409 mapping (standard target & Prisma 7 driverAdapterError) & cache invalidation
  const p2002StudentId = new Prisma.PrismaClientKnownRequestError(
    "Unique constraint failed",
    { code: "P2002", clientVersion: "7.10.0", meta: { target: ["studentId"] } },
  );
  assert.equal(mapAlumniUniqueConstraintError(p2002StudentId)?.statusCode, 409);

  const p2002AdapterEmail = new Prisma.PrismaClientKnownRequestError(
    "Unique constraint failed",
    {
      code: "P2002",
      clientVersion: "7.10.0",
      meta: {
        driverAdapterError: {
          cause: { constraint: { fields: ["email"] } },
        },
      },
    },
  );
  const mappedAdapterErr = mapAlumniUniqueConstraintError(p2002AdapterEmail);
  assert.equal(mappedAdapterErr?.statusCode, 409);
  assert.match(mappedAdapterErr?.message ?? "", /email/i);

  alumniDelegate.findMany = async () => [];
  alumniDelegate.create = async () => {
    throw p2002StudentId;
  };
  await assert.rejects(
    () =>
      createAlumniService({
        studentId: "201071001",
        name: "Race Alumnus",
        batch: "16th",
        graduationYear: 2021,
        department: "CSE",
        skills: [],
      }),
    (err: unknown) => err instanceof AppError && err.statusCode === 409,
  );

  // Successful create invalidates cache
  alumniDelegate.create = async () => makeAlumniRow({ id: VALID_UUID_2 });
  await createAlumniService({
    studentId: "201071002",
    name: "Fresh Alumnus",
    batch: "17th",
    graduationYear: 2022,
    department: "CSE",
    skills: [],
  });
  assert.equal(appCache.get("alumni:departments"), undefined);

  // 5. Concurrent bulk skip reconciliation
  alumniDelegate.findMany = async () => [];
  alumniDelegate.createMany = async () => ({ count: 1 });
  const bulkRes = await bulkCreateAlumniService([
    {
      studentId: "201071010",
      name: "Bulk One",
      batch: "18th",
      graduationYear: 2023,
      department: "CSE",
      skills: [],
    },
    {
      studentId: "201071011",
      name: "Bulk Two",
      batch: "18th",
      graduationYear: 2023,
      department: "CSE",
      skills: [],
    },
  ]);
  assert.equal(bulkRes.totalReceived, 2);
  assert.equal(bulkRes.insertedCount, 1);
  assert.equal(bulkRes.skippedCount, 1);

  // 6. Update P2002->409, Update P2025->404 & single-query delete P2025->404
  alumniDelegate.findUnique = async () => makeAlumniRow();
  alumniDelegate.update = async () => makeAlumniRow({ currentCompany: "Google" });
  const updated = await updateAlumniService(VALID_UUID, { currentCompany: "Google" });
  assert.equal(updated.currentCompany, "Google");

  alumniDelegate.update = async () => {
    throw p2002AdapterEmail;
  };
  await assert.rejects(
    () => updateAlumniService(VALID_UUID, { currentCompany: "Meta" }),
    (err: unknown) => err instanceof AppError && err.statusCode === 409,
  );

  const p2025NotFound = new Prisma.PrismaClientKnownRequestError(
    "Record not found",
    { code: "P2025", clientVersion: "7.10.0" },
  );
  alumniDelegate.update = async () => {
    throw p2025NotFound;
  };
  await assert.rejects(
    () => updateAlumniService(VALID_UUID, { currentCompany: "Meta" }),
    (err: unknown) => err instanceof AppError && err.statusCode === 404,
  );

  alumniDelegate.delete = async () => ({ id: VALID_UUID });
  await deleteAlumniService(VALID_UUID);

  alumniDelegate.delete = async () => {
    throw p2025NotFound;
  };
  await assert.rejects(
    () => deleteAlumniService(VALID_UUID),
    (err: unknown) => err instanceof AppError && err.statusCode === 404,
  );

  // 7. Controller Cache-Control headers
  const invokeController = (
    handler: (req: Request, res: Response, next: NextFunction) => void,
    req: Request,
  ) =>
    new Promise<ReturnType<typeof createMockRes>>((resolve, reject) => {
      const res = createMockRes();
      const origJson = res.json.bind(res);
      res.json = (payload: unknown) => {
        const ret = origJson(payload);
        resolve(res);
        return ret;
      };
      handler(req, res as unknown as Response, ((err?: unknown) => {
        if (err) reject(err);
        else resolve(res);
      }) as NextFunction);
    });

  alumniDelegate.findMany = async () => [makeAlumniRow()];
  const resList = await invokeController(getAllAlumni, {
    query: { page: 1, limit: 20 },
  } as unknown as Request);
  assert.equal(resList.headers["Cache-Control"], "private, no-cache");

  const resById = await invokeController(getAlumniById, {
    params: { id: VALID_UUID },
  } as unknown as Request);
  assert.equal(resById.headers["Cache-Control"], "private, no-cache");

  const resDepts = await invokeController(
    getAlumniDepartments,
    {} as Request,
  );
  assert.equal(resDepts.headers["Cache-Control"], "private, no-cache");
});

test("Source & Prisma guards: deterministic orderBy, public select, skipDuplicates, @unique, and composite indexes hold", () => {
  assert.deepEqual(ALUMNI_DEFAULT_ORDER_BY, [
    { graduationYear: "desc" },
    { createdAt: "desc" },
    { id: "desc" },
  ]);
  assert.equal(alumniPublicSelect.id, true);
  assert.equal(alumniPublicSelect.skills, true);

  const repoSrc = readApiFile("src/modules/alumni/alumni.repository.ts");
  assert.ok(repoSrc.includes("skipDuplicates: true"));
  assert.ok(repoSrc.includes("select: alumniPublicSelect"));

  const routesSrc = readApiFile("src/modules/alumni/alumni.routes.ts");
  assert.ok(routesSrc.includes("validateRequest(getAlumniQuerySchema)"));
  assert.ok(routesSrc.includes("validateRequest(alumniIdParamSchema)"));
  assert.ok(routesSrc.includes("alumniReadLimiter"));
  assert.ok(routesSrc.includes("alumniWriteLimiter"));
  assert.ok(routesSrc.includes("alumniBulkLimiter"));

  const schemaSrc = readApiFile("prisma/schema/services.prisma");
  assert.ok(schemaSrc.includes("studentId          String?  @unique"));
  assert.ok(schemaSrc.includes("email              String?  @unique"));
  assert.ok(
    schemaSrc.includes(
      "@@index([department, graduationYear(sort: Desc), createdAt(sort: Desc), id(sort: Desc)])",
    ),
  );
  assert.ok(
    schemaSrc.includes(
      "@@index([graduationYear(sort: Desc), createdAt(sort: Desc), id(sort: Desc)])",
    ),
  );
});
