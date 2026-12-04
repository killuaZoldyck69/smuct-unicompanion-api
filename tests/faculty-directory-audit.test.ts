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

import {
  deduplicateDepartmentNames,
  DIRECTORY_LIMITS,
  expandDirectoryDepartmentAliases,
  normalizeDirectoryPagination,
  parseDepartmentFilterValues,
  resolveCanonicalDepartmentCode,
  resolveDirectoryListCacheKey,
} from "../src/modules/directory/directory.domain";
import { getTeachersDirectoryQuerySchema } from "../src/modules/directory/directory.schema";
import { directoryReadLimiter } from "../src/modules/directory/directory.routes";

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

test("Directory domain parses, deduplicates, expands aliases, and prevents cache pollution (S2, Q1)", () => {
  assert.deepEqual(
    parseDepartmentFilterValues(" CSE , all, bba , cse , , Law "),
    ["CSE", "bba", "Law"],
  );
  assert.deepEqual(
    parseDepartmentFilterValues(["CSE,BBA", "cse", "ALL", "English"]),
    ["CSE", "BBA", "English"],
  );

  const expandedCse = expandDirectoryDepartmentAliases(["CSE"]);
  assert.equal(expandedCse.includes("CSE"), true);
  assert.equal(
    expandedCse.includes("Computer Science and Engineering"),
    true,
  );
  assert.equal(expandedCse.includes("computer science"), true);

  const expandedMulti = expandDirectoryDepartmentAliases([
    "CSE",
    "Custom Robotics",
  ]);
  assert.equal(expandedMulti.includes("Custom Robotics"), true);
  assert.equal(expandedMulti.includes("Computer Science and Engineering"), true);

  assert.deepEqual(
    deduplicateDepartmentNames(["  cse ", "BBA", "CSE", "", "Architecture"]),
    ["Architecture", "BBA", "cse"],
  );

  assert.deepEqual(normalizeDirectoryPagination({ page: -5, limit: 999 }), {
    page: 1,
    limit: DIRECTORY_LIMITS.maxLimit,
  });

  assert.equal(
    resolveCanonicalDepartmentCode("Computer Science and Engineering"),
    "cse",
  );
  assert.equal(resolveCanonicalDepartmentCode("noise-123"), null);

  assert.equal(
    resolveDirectoryListCacheKey({ departments: [], page: 1, limit: 15 }),
    "directory:teachers:list:d=all:p=1:l=15",
  );
  assert.equal(
    resolveDirectoryListCacheKey({ departments: ["CSE"], page: 2, limit: 15 }),
    resolveDirectoryListCacheKey({
      departments: ["Computer Science and Engineering"],
      page: 2,
      limit: 15,
    }),
  );
  assert.equal(
    resolveDirectoryListCacheKey({
      search: "rahman",
      departments: [],
      page: 1,
      limit: 15,
    }),
    null,
  );
  assert.equal(
    resolveDirectoryListCacheKey({
      departments: ["CSE", "BBA"],
      page: 1,
      limit: 15,
    }),
    null,
  );
  assert.equal(
    resolveDirectoryListCacheKey({
      departments: ["noise-123"],
      page: 1,
      limit: 15,
    }),
    null,
  );
  assert.equal(
    resolveDirectoryListCacheKey({
      departments: [],
      page: DIRECTORY_LIMITS.maxCachedPage + 1,
      limit: 15,
    }),
    null,
  );
});

test("API-16, API-18 & S1: getTeachersDirectoryQuerySchema enforces pre-transform raw bounds and multi-department parsing", () => {
  const defaults = getTeachersDirectoryQuerySchema.parse({ query: {} }).query;
  assert.equal(defaults.page, 1);
  assert.equal(defaults.limit, DIRECTORY_LIMITS.defaultLimit);
  assert.deepEqual(defaults.department, []);
  assert.equal(defaults.search, undefined);

  const multiComma = getTeachersDirectoryQuerySchema.parse({
    query: { search: "  rahman  ", department: "CSE, BBA", page: "2", limit: "25" },
  }).query;
  assert.equal(multiComma.search, "rahman");
  assert.deepEqual(multiComma.department, ["CSE", "BBA"]);
  assert.equal(multiComma.page, 2);
  assert.equal(multiComma.limit, 25);

  const multiArray = getTeachersDirectoryQuerySchema.parse({
    query: { department: ["CSE", "ENG,Law"] },
  }).query;
  assert.deepEqual(multiArray.department, ["CSE", "ENG", "Law"]);

  assert.equal(
    getTeachersDirectoryQuerySchema.safeParse({
      query: { search: "a".repeat(DIRECTORY_LIMITS.searchMax + 1) },
    }).success,
    false,
  );
  assert.equal(
    getTeachersDirectoryQuerySchema.safeParse({
      query: { limit: DIRECTORY_LIMITS.maxLimit + 1 },
    }).success,
    false,
  );
  assert.equal(
    getTeachersDirectoryQuerySchema.safeParse({
      query: { page: DIRECTORY_LIMITS.maxPage + 1 },
    }).success,
    false,
  );
  assert.equal(
    getTeachersDirectoryQuerySchema.safeParse({
      query: { department: "all,".repeat(300) },
    }).success,
    false,
  );
  assert.equal(
    getTeachersDirectoryQuerySchema.safeParse({
      query: {
        department: Array.from(
          { length: DIRECTORY_LIMITS.maxDepartments + 1 },
          (_, i) => `Dept${i}`,
        ),
      },
    }).success,
    false,
  );
  assert.equal(
    getTeachersDirectoryQuerySchema.safeParse({
      query: { department: "d".repeat(DIRECTORY_LIMITS.departmentItemMax + 1) },
    }).success,
    false,
  );
});

test("API-8: directoryReadLimiter isolates users behind a shared campus NAT IP", async () => {
  const sharedIp = "203.0.113.42";
  const userA = `dir-user-a-${Date.now()}`;
  const userB = `dir-user-b-${Date.now()}`;

  for (let i = 0; i < 60; i++) {
    let nextCalled = false;
    await directoryReadLimiter(
      { ip: sharedIp, user: { id: userA } } as never,
      createMockRes() as never,
      () => {
        nextCalled = true;
      },
    );
    assert.equal(nextCalled, true);
  }

  const blockedRes = createMockRes();
  let blockedNext = false;
  await directoryReadLimiter(
    { ip: sharedIp, user: { id: userA } } as never,
    blockedRes as never,
    () => {
      blockedNext = true;
    },
  );
  assert.equal(blockedNext, false);
  assert.equal(blockedRes.statusCode, 429);

  let userBNext = false;
  await directoryReadLimiter(
    { ip: sharedIp, user: { id: userB } } as never,
    createMockRes() as never,
    () => {
      userBNext = true;
    },
  );
  assert.equal(userBNext, true);
});

test("Source guards: Faculty Directory repository, service, controller, and routes enforce security & code quality invariants", () => {
  const repoSrc = readApiFile("src/modules/directory/directory.repository.ts");
  assert.equal(repoSrc.includes("isRestricted: false"), true);
  assert.equal(repoSrc.includes("teacherProfile: { isNot: null }"), true);
  assert.equal(repoSrc.includes("bloodGroup: true"), true);
  assert.equal(repoSrc.includes("createdAt: true"), false);
  assert.equal(repoSrc.includes('orderBy: [{ name: "asc" }, { id: "asc" }]'), true);
  assert.equal(repoSrc.includes("take: DIRECTORY_LIMITS.maxDistinctDepartments"), true);
  assert.equal(repoSrc.includes("normalizeDirectoryPagination"), true);
  assert.equal(repoSrc.includes("Array.isArray(query?.department)"), false);
  const searchSectionMatch = repoSrc.match(
    /if \(query\?\.search\?\.trim\(\)\) \{([\s\S]*?)if \(conditions\.length > 0\)/,
  );
  assert.ok(searchSectionMatch, "Expected search filter block in directory.repository.ts");
  assert.equal(searchSectionMatch[1].includes("phoneNumber"), false);

  const serviceSrc = readApiFile("src/modules/directory/directory.service.ts");
  assert.equal(serviceSrc.includes("appCache.getOrSet("), true);
  assert.equal(serviceSrc.includes("resolveDirectoryListCacheKey"), true);
  assert.equal(serviceSrc.includes("normalizeDirectoryPagination"), true);
  assert.equal(serviceSrc.includes('"directory:teachers:departments"'), true);
  assert.equal(serviceSrc.includes("return await"), false);

  const controllerSrc = readApiFile("src/modules/directory/directory.controller.ts");
  assert.equal(
    controllerSrc.includes('res.setHeader("Cache-Control", "private, no-cache")'),
    true,
  );

  const routesSrc = readApiFile("src/modules/directory/directory.routes.ts");
  assert.equal(routesSrc.includes("directoryReadLimiter"), true);
});
