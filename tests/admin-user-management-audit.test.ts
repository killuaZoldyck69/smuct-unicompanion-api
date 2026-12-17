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

const {
  userIdParamSchema,
  updateRoleSchema,
  restrictUserSchema,
  updateTeacherPositionSchema,
  adminUpdateTeacherProfileSchema,
  adminUpdateStudentProfileSchema,
  maintenanceCleanupSchema,
  getUsersQuerySchema,
} = await import("../src/modules/user/user.schema");

const {
  expandAdminDepartmentAliases,
  resolveAdminUsersListCacheKey,
  restrictUserService,
  updateStudentRoleService,
  adminUpdateStudentProfileService,
} = await import("../src/modules/user/user.service");

const {
  adminUsersReadLimiter,
  adminUsersWriteLimiter,
  adminCleanupLimiter,
  userRoutes,
} = await import("../src/modules/user/user.routes");

const { updateTeacherProfileSchema } = await import(
  "../src/modules/teacher/teacher.schema"
);
const { updateTeacherProfileData } = await import(
  "../src/modules/teacher/teacher.service"
);
const { cleanupStaleData } = await import("../src/services/cleanup.service");
const cloudinaryModule = await import("../src/lib/cloudinary");
const { envConfig } = await import("../src/config/env");

const { getAllUsers } = await import("../src/modules/user/user.controller");
const { prisma } = await import("../src/lib/prisma");
const { appCache } = await import("../src/lib/cache");
const { Prisma } = await import("../generated/prisma/client");

const VALID_UUID = "11111111-1111-4111-8111-111111111111";

function readApiFile(relPath: string): string {
  return fs.readFileSync(path.resolve(process.cwd(), relPath), "utf8");
}

function createMockRes() {
  const res: Record<string, unknown> & {
    statusCode: number;
    headers: Record<string, string | number>;
    body: unknown;
    setHeader: (k: string, v: string | number) => unknown;
    status: (code: number) => unknown;
    json: (payload: unknown) => unknown;
  } = {
    statusCode: 200,
    headers: {},
    body: undefined,
    setHeader(k: string, v: string | number) {
      this.headers[k] = v;
      return this;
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

test("API-16 user.schema validates strict UUIDs, query bounds, URL safety, and profile caps", () => {
  assert.equal(userIdParamSchema.safeParse({ id: VALID_UUID }).success, true);
  assert.equal(userIdParamSchema.safeParse({ id: "not-a-uuid" }).success, false);

  assert.equal(
    updateRoleSchema.safeParse({
      params: { id: "bad-id" },
      body: { action: "MAKE_CR" },
    }).success,
    false,
  );
  assert.equal(
    restrictUserSchema.safeParse({
      params: { id: VALID_UUID },
      body: {},
    }).success,
    true,
  );

  // Empty teacher-position body must fail refine
  assert.equal(
    updateTeacherPositionSchema.safeParse({
      params: { id: VALID_UUID },
      body: {},
    }).success,
    false,
  );
  assert.equal(
    updateTeacherPositionSchema.safeParse({
      params: { id: VALID_UUID },
      body: { designation: "A" },
    }).success,
    false,
  );
  assert.equal(
    updateTeacherPositionSchema.safeParse({
      params: { id: VALID_UUID },
      body: { administrativeRole: null },
    }).success,
    true,
  );

  // adminUpdateTeacherProfileSchema validation
  assert.equal(
    adminUpdateTeacherProfileSchema.safeParse({
      params: { id: VALID_UUID },
      body: { advisoryBatch: 0 },
    }).success,
    false,
  );
  assert.equal(
    adminUpdateTeacherProfileSchema.safeParse({
      params: { id: VALID_UUID },
      body: { linkedInUrl: "javascript:alert(1)" },
    }).success,
    false,
  );
  assert.equal(
    adminUpdateTeacherProfileSchema.safeParse({
      params: { id: VALID_UUID },
      body: {
        expertiseFields: Array.from({ length: 51 }, (_, i) => `Field ${i}`),
      },
    }).success,
    false,
  );

  // adminUpdateStudentProfileSchema validation
  assert.equal(
    adminUpdateStudentProfileSchema.safeParse({
      params: { id: VALID_UUID },
      body: { name: "A" },
    }).success,
    false,
  );
  assert.equal(
    adminUpdateStudentProfileSchema.safeParse({
      params: { id: VALID_UUID },
      body: { personalWebsiteUrl: "javascript:alert(1)" },
    }).success,
    false,
  );
  assert.equal(
    adminUpdateStudentProfileSchema.safeParse({
      params: { id: VALID_UUID },
      body: {
        skills: Array.from({ length: 51 }, (_, i) => `Skill ${i}`),
      },
    }).success,
    false,
  );

  // maintenanceCleanupSchema bounds & default
  const cleanupDefault = maintenanceCleanupSchema.safeParse({ query: {} });
  assert.equal(cleanupDefault.success, true);
  if (cleanupDefault.success) {
    assert.equal(cleanupDefault.data.query.hours, 24);
  }
  assert.equal(
    maintenanceCleanupSchema.safeParse({ query: { hours: "0" } }).success,
    false,
  );
  assert.equal(
    maintenanceCleanupSchema.safeParse({ query: { hours: "721" } }).success,
    false,
  );

  // getUsersQuerySchema bounds
  assert.equal(
    getUsersQuerySchema.safeParse({ query: { page: "201" } }).success,
    false,
  );
  assert.equal(
    getUsersQuerySchema.safeParse({ query: { limit: "101" } }).success,
    false,
  );
  assert.equal(
    getUsersQuerySchema.safeParse({ query: { search: "a".repeat(101) } }).success,
    false,
  );
  assert.equal(
    getUsersQuerySchema.safeParse({
      query: { page: "2", limit: "25", department: "CSE", tag: "CR" },
    }).success,
    true,
  );
});

test("resolveAdminUsersListCacheKey prevents search/deep-page/unknown-dept cache pollution & expands catalog aliases", () => {
  const aliases = expandAdminDepartmentAliases("CSE");
  assert.equal(
    aliases.some((a) => a.toLowerCase().includes("computer science")),
    true,
  );
  assert.deepEqual(expandAdminDepartmentAliases("All"), []);

  assert.equal(
    resolveAdminUsersListCacheKey({
      role: "STUDENT",
      department: "CSE",
      tag: "CR",
      page: 1,
      limit: 20,
    }),
    "users:list:STUDENT:cse:CR:1:20",
  );
  assert.equal(
    resolveAdminUsersListCacheKey({
      role: "TEACHER",
      department: "All",
      page: 2,
      limit: 20,
    }),
    "users:list:TEACHER:ALL:ALL:2:20",
  );
  assert.equal(
    resolveAdminUsersListCacheKey({
      search: "alice",
      page: 1,
      limit: 20,
    }),
    null,
  );
  assert.equal(
    resolveAdminUsersListCacheKey({
      page: 11,
      limit: 20,
    }),
    null,
  );
  assert.equal(
    resolveAdminUsersListCacheKey({
      department: "Unrecognized Custom Department",
      page: 1,
      limit: 20,
    }),
    null,
  );
});

test("API-8 exports NAT-safe per-admin rate limiters and controller sets private no-cache header", async () => {
  assert.equal(typeof adminUsersReadLimiter, "function");
  assert.equal(typeof adminUsersWriteLimiter, "function");
  assert.equal(typeof adminCleanupLimiter, "function");
  assert.notEqual(adminUsersReadLimiter, adminUsersWriteLimiter);

  const origFindMany = prisma.user.findMany;
  const origCount = prisma.user.count;
  prisma.user.findMany = (async () => []) as unknown as typeof prisma.user.findMany;
  prisma.user.count = (async () => 0) as unknown as typeof prisma.user.count;

  try {
    const req = {
      query: { page: 1, limit: 20, search: "cache-bypass-check" },
    } as unknown as Parameters<typeof getAllUsers>[0];
    const res = createMockRes();
    let nextErr: unknown = null;
    await new Promise<void>((resolve) => {
      const origJson = res.json.bind(res);
      res.json = (payload: unknown) => {
        origJson(payload);
        resolve();
        return res;
      };
      getAllUsers(req, res as unknown as Parameters<typeof getAllUsers>[1], (err?: unknown) => {
        nextErr = err ?? null;
        resolve();
      });
    });

    assert.equal(nextErr, null);
    assert.equal(res.statusCode, 200);
    assert.equal(res.headers["Cache-Control"], "private, no-cache");
  } finally {
    prisma.user.findMany = origFindMany;
    prisma.user.count = origCount;
  }
});

test("restrictUserService runs atomic session revocation, invalidates admin:dashboard-stats, and enforces role/self guards", async () => {
  await assert.rejects(
    () => restrictUserService(VALID_UUID, VALID_UUID, true),
    (err: unknown) =>
      typeof err === "object" &&
      err !== null &&
      "statusCode" in err &&
      (err as { statusCode: number }).statusCode === 400,
  );

  const origFindUnique = prisma.user.findUnique;
  const origTransaction = prisma.$transaction;
  const deletedPatterns: string[] = [];
  const deletedKeys: string[] = [];
  const origDelPattern = appCache.delPattern.bind(appCache);
  const origDel = appCache.del.bind(appCache);

  let sessionDeleteCalled = false;
  let pushTokenDeleteCalled = false;
  let restrictedWriteValue: boolean | undefined;
  let txUserRole: "ADMIN" | "STUDENT" = "ADMIN";

  prisma.$transaction = (async (fn: unknown) => {
    const tx = {
      user: {
        findUnique: async () => ({
          id: VALID_UUID,
          role: txUserRole,
        }),
        update: async ({ data }: { data: { isRestricted: boolean } }) => {
          restrictedWriteValue = data.isRestricted;
          return {
            id: VALID_UUID,
            name: "Student One",
            email: "s1@smuct.ac.bd",
            role: "STUDENT",
            isRestricted: data.isRestricted,
          };
        },
      },
      session: {
        deleteMany: async () => {
          sessionDeleteCalled = true;
          return { count: 2 };
        },
      },
      pushToken: {
        deleteMany: async () => {
          pushTokenDeleteCalled = true;
          return { count: 1 };
        },
      },
    };
    return (fn as (client: typeof tx) => Promise<unknown>)(tx);
  }) as unknown as typeof prisma.$transaction;

  try {
    await assert.rejects(
      () => restrictUserService(VALID_UUID, "22222222-2222-4222-8222-222222222222", true),
      (err: unknown) =>
        typeof err === "object" &&
        err !== null &&
        "statusCode" in err &&
        (err as { statusCode: number }).statusCode === 403,
    );

    txUserRole = "STUDENT";

    appCache.delPattern = ((pattern: RegExp) => {
      deletedPatterns.push(String(pattern));
      return origDelPattern(pattern);
    }) as typeof appCache.delPattern;
    appCache.del = ((key: string) => {
      deletedKeys.push(key);
      return origDel(key);
    }) as typeof appCache.del;

    const updated = await restrictUserService(
      VALID_UUID,
      "22222222-2222-4222-8222-222222222222",
      true,
    );

    assert.equal(updated.isRestricted, true);
    assert.equal(restrictedWriteValue, true);
    assert.equal(sessionDeleteCalled, true);
    assert.equal(pushTokenDeleteCalled, true);
    assert.equal(deletedKeys.includes("admin:dashboard-stats"), true);
    assert.equal(
      deletedPatterns.some((p) => p.includes("users:list")),
      true,
    );
    assert.equal(
      deletedPatterns.some((p) => p.includes("directory:teachers")),
      true,
    );
    assert.equal(
      deletedPatterns.some((p) => p.includes("hub:")),
      true,
    );

    sessionDeleteCalled = false;
    pushTokenDeleteCalled = false;
    const unrestrict = await restrictUserService(
      VALID_UUID,
      "22222222-2222-4222-8222-222222222222",
      false,
    );
    assert.equal(unrestrict.isRestricted, false);
    assert.equal(restrictedWriteValue, false);
    assert.equal(sessionDeleteCalled, false);
    assert.equal(pushTokenDeleteCalled, false);
  } finally {
    prisma.user.findUnique = origFindUnique;
    prisma.$transaction = origTransaction;
    appCache.delPattern = origDelPattern;
    appCache.del = origDel;
  }
});

test("adminUpdateStudentProfileService maps Prisma P2002 studentId conflict to HTTP 409", async () => {
  const origFindUnique = prisma.user.findUnique;
  const origTransaction = prisma.$transaction;

  prisma.user.findUnique = (async () => ({
    id: VALID_UUID,
    role: "STUDENT",
    studentProfile: { id: "sp-1" },
  })) as unknown as typeof prisma.user.findUnique;

  prisma.$transaction = (async () => {
    throw new Prisma.PrismaClientKnownRequestError("Unique constraint failed", {
      code: "P2002",
      clientVersion: "test",
    });
  }) as unknown as typeof prisma.$transaction;

  try {
    await assert.rejects(
      () =>
        adminUpdateStudentProfileService(VALID_UUID, {
          studentId: "DUPLICATE123",
        }),
      (err: unknown) =>
        typeof err === "object" &&
        err !== null &&
        "statusCode" in err &&
        (err as { statusCode: number }).statusCode === 409,
    );
  } finally {
    prisma.user.findUnique = origFindUnique;
    prisma.$transaction = origTransaction;
  }
});

test("API-26 & source guards confirm DELETE /api/users/:id removal, catalog alias reuse, deterministic ordering, and post-commit invalidation", () => {
  const routesSrc = readApiFile("src/modules/user/user.routes.ts");
  const controllerSrc = readApiFile("src/modules/user/user.controller.ts");
  const serviceSrc = readApiFile("src/modules/user/user.service.ts");
  const repoSrc = readApiFile("src/modules/user/user.repository.ts");
  const studentRepoSrc = readApiFile("src/modules/student/student.repository.ts");

  // Legacy DELETE /:id and delete helpers removed completely — verify via Express router stack
  const routeLayers = (
    userRoutes as unknown as {
      stack: Array<{ route?: { path: string; methods: Record<string, boolean> } }>;
    }
  ).stack
    .filter((layer) => Boolean(layer.route))
    .map((layer) => layer.route!);
  assert.equal(
    routeLayers.some((route) => route.path === "/:id" && route.methods.delete),
    false,
  );
  assert.equal(controllerSrc.includes("deleteUser"), false);
  assert.equal(serviceSrc.includes("deleteUserService"), false);
  assert.equal(repoSrc.includes("deleteUserById"), false);

  // Route middleware & limiters mounted
  assert.equal(
    routesSrc.includes("validateRequest(adminUpdateTeacherProfileSchema)"),
    true,
  );
  assert.equal(routesSrc.includes("adminUsersReadLimiter"), true);
  assert.equal(routesSrc.includes("adminUsersWriteLimiter"), true);
  assert.equal(routesSrc.includes("adminCleanupLimiter"), true);

  // No local duplicated alias map & no `return await`
  assert.equal(serviceSrc.includes("DEPARTMENT_ALIASES"), false);
  assert.equal(
    serviceSrc.includes('from "../directory/directory.domain"'),
    true,
  );
  const adminRepoSlice = repoSrc.slice(
    0,
    repoSrc.indexOf("export const executeSelfAccountDeletionTx"),
  );
  assert.equal(adminRepoSlice.includes("return await"), false);

  // Deterministic ordering & transactional student lookup
  assert.equal(
    repoSrc.includes('orderBy: [{ createdAt: "desc" }, { id: "desc" }]'),
    true,
  );
  assert.equal(
    /export const findStudentUserById\s*=\s*\(\s*userId:\s*string,\s*db:\s*Prisma\.TransactionClient\s*\|\s*typeof prisma\s*=\s*prisma/m.test(
      studentRepoSrc,
    ),
    true,
  );
  assert.equal(studentRepoSrc.includes("findStudentUserById(userId, tx)"), true);

  // Cache invalidations happen after DB mutations in updateStudentRoleService & updateTeacherPositionService
  assert.equal(
    serviceSrc.includes("function invalidateUserDirectoryCaches("),
    true,
  );
  assert.equal(
    serviceSrc.includes("appCache.delPattern(/^users:list/)"),
    true,
  );
  assert.equal(serviceSrc.includes("appCache.delPattern(/^hub:/)"), true);
  assert.equal(serviceSrc.includes('appCache.del("admin:dashboard-stats")'), true);

  const roleStart = serviceSrc.indexOf("export const updateStudentRoleService");
  const roleEnd = serviceSrc.indexOf("export const updateTeacherPositionService");
  const roleBlock = serviceSrc.slice(roleStart, roleEnd);
  assert.equal(
    roleBlock.indexOf("updateStudentProfileByUserId") <
      roleBlock.indexOf("invalidateUserDirectoryCaches("),
    true,
  );

  const posStart = roleEnd;
  const posEnd = serviceSrc.indexOf("export const adminUpdateTeacherProfileService");
  const posBlock = serviceSrc.slice(posStart, posEnd);
  assert.equal(
    posBlock.indexOf("updateTeacherProfileByUserId") <
      posBlock.indexOf("invalidateUserDirectoryCaches("),
    true,
  );
});

test("S1: teacher self-update schema strips admin fields and service gates allowAdminFields", async () => {
  const selfParsed = updateTeacherProfileSchema.safeParse({
    body: {
      officeRoom: "",
      dayOff: "",
      linkedInUrl: "",
      personalWebsiteUrl: "",
      designation: "Professor",
      administrativeRole: "Dean",
      department: "CSE",
      faculty: "FACULTY OF ENGINEERING & TECHNOLOGY",
    },
  });
  assert.equal(selfParsed.success, true);
  if (selfParsed.success) {
    assert.equal("designation" in selfParsed.data.body, false);
    assert.equal("administrativeRole" in selfParsed.data.body, false);
    assert.equal("department" in selfParsed.data.body, false);
    assert.equal("faculty" in selfParsed.data.body, false);
  }

  const origTransaction = prisma.$transaction;
  const origDelPattern = appCache.delPattern.bind(appCache);
  const origDel = appCache.del.bind(appCache);
  const recordedProfileUpdates: Array<Record<string, unknown>> = [];
  const deletedPatterns: string[] = [];
  const deletedKeys: string[] = [];

  prisma.$transaction = (async (fn: unknown) => {
    const tx = {
      user: {
        update: async () => ({ id: VALID_UUID }),
        findUnique: async () => ({
          id: VALID_UUID,
          name: "Prof One",
          email: "t1@smuct.ac.bd",
          role: "TEACHER",
        }),
      },
      teacherProfile: {
        update: async ({ data }: { data: Record<string, unknown> }) => {
          recordedProfileUpdates.push(data);
          return data;
        },
      },
    };
    return (fn as (client: typeof tx) => Promise<unknown>)(tx);
  }) as unknown as typeof prisma.$transaction;

  appCache.delPattern = ((pattern: RegExp) => {
    deletedPatterns.push(String(pattern));
    return origDelPattern(pattern);
  }) as typeof appCache.delPattern;
  appCache.del = ((key: string) => {
    deletedKeys.push(key);
    return origDel(key);
  }) as typeof appCache.del;

  try {
    await updateTeacherProfileData(VALID_UUID, {
      officeRoom: "",
      dayOff: " ",
      linkedInUrl: "",
      personalWebsiteUrl: "",
      designation: "Professor",
      administrativeRole: "Dean",
      department: "CSE",
      faculty: "FACULTY OF ENGINEERING & TECHNOLOGY",
    } as Record<string, unknown>);

    assert.equal(recordedProfileUpdates.length, 1);
    assert.equal(recordedProfileUpdates[0].officeRoom, null);
    assert.equal(recordedProfileUpdates[0].dayOff, null);
    assert.equal(recordedProfileUpdates[0].linkedInUrl, null);
    assert.equal(recordedProfileUpdates[0].personalWebsiteUrl, null);
    assert.equal("designation" in recordedProfileUpdates[0], false);
    assert.equal("administrativeRole" in recordedProfileUpdates[0], false);
    assert.equal("department" in recordedProfileUpdates[0], false);
    assert.equal("faculty" in recordedProfileUpdates[0], false);

    await updateTeacherProfileData(
      VALID_UUID,
      {
        designation: "Associate Professor",
        administrativeRole: "",
        department: "EEE",
        faculty: "FACULTY OF ENGINEERING & TECHNOLOGY",
      },
      { allowAdminFields: true },
    );

    assert.equal(recordedProfileUpdates.length, 2);
    assert.equal(recordedProfileUpdates[1].designation, "Associate Professor");
    assert.equal(recordedProfileUpdates[1].administrativeRole, null);
    assert.equal(recordedProfileUpdates[1].department, "EEE");
    assert.equal(
      recordedProfileUpdates[1].faculty,
      "FACULTY OF ENGINEERING & TECHNOLOGY",
    );
    assert.equal(deletedKeys.includes("admin:dashboard-stats"), true);
    assert.equal(
      deletedPatterns.some((p) => p.includes("hub:")),
      true,
    );
  } finally {
    prisma.$transaction = origTransaction;
    appCache.delPattern = origDelPattern;
    appCache.del = origDel;
  }
});

test("S2: cleanupStaleData enforces shared mutex, safety predicate avatar skip, batched deletes, and cache invalidation", async () => {
  const origTransaction = prisma.$transaction;
  const origVerificationFindMany = prisma.verification.findMany;
  const origVerificationDeleteMany = prisma.verification.deleteMany;
  const origSessionFindMany = prisma.session.findMany;
  const origSessionDeleteMany = prisma.session.deleteMany;
  const origDelPattern = appCache.delPattern.bind(appCache);
  const origDel = appCache.del.bind(appCache);
  const origDestroy = cloudinaryModule.default.uploader.destroy;
  const origCloudName = process.env.CLOUDINARY_CLOUD_NAME;
  const origApiKey = process.env.CLOUDINARY_API_KEY;
  const origApiSecret = process.env.CLOUDINARY_API_SECRET;

  const cloudName =
    (envConfig.CLOUDINARY_CLOUD_NAME || process.env.CLOUDINARY_CLOUD_NAME || "").trim() ||
    "demo";
  process.env.CLOUDINARY_CLOUD_NAME = cloudName;
  process.env.CLOUDINARY_API_KEY =
    process.env.CLOUDINARY_API_KEY || "key";
  process.env.CLOUDINARY_API_SECRET =
    process.env.CLOUDINARY_API_SECRET || "secret";

  const deletedPublicIds: string[] = [];
  const deletedPatterns: string[] = [];
  const deletedKeys: string[] = [];
  let deleteManyWhere: Record<string, unknown> | undefined;

  let releaseFirstTx!: () => void;
  const firstTxGate = new Promise<void>((resolve) => {
    releaseFirstTx = resolve;
  });

  cloudinaryModule.default.uploader.destroy = (async (publicId: string) => {
    deletedPublicIds.push(publicId);
    return { result: "ok" };
  }) as unknown as typeof cloudinaryModule.default.uploader.destroy;

  let userFindCount = 0;
  prisma.$transaction = (async (fn: unknown) => {
    await firstTxGate;
    const tx = {
      user: {
        findMany: async () => {
          userFindCount += 1;
          if (userFindCount === 1) {
            return [
              {
                id: "u-deleted",
                image:
                  `https://res.cloudinary.com/${cloudName}/image/upload/v1/smuct-unicompanion/avatars/deleted.jpg`,
              },
              {
                id: "u-surviving",
                image:
                  `https://res.cloudinary.com/${cloudName}/image/upload/v1/smuct-unicompanion/avatars/surviving.jpg`,
              },
            ];
          }
          return [{ id: "u-surviving" }];
        },
        deleteMany: async ({ where }: { where: Record<string, unknown> }) => {
          deleteManyWhere = where;
          return { count: 1 };
        },
      },
    };
    return (fn as (client: typeof tx) => Promise<unknown>)(tx);
  }) as unknown as typeof prisma.$transaction;

  let verificationBatch = 0;
  prisma.verification.findMany = (async () => {
    verificationBatch += 1;
    return verificationBatch === 1 ? [{ id: "v1" }, { id: "v2" }] : [];
  }) as unknown as typeof prisma.verification.findMany;
  prisma.verification.deleteMany = (async () => ({
    count: 2,
  })) as unknown as typeof prisma.verification.deleteMany;

  prisma.session.findMany = (async () => [
    { id: "s1" },
  ]) as unknown as typeof prisma.session.findMany;
  prisma.session.deleteMany = (async () => ({
    count: 1,
  })) as unknown as typeof prisma.session.deleteMany;

  appCache.delPattern = ((pattern: RegExp) => {
    deletedPatterns.push(String(pattern));
    return origDelPattern(pattern);
  }) as typeof appCache.delPattern;
  appCache.del = ((key: string) => {
    deletedKeys.push(key);
    return origDel(key);
  }) as typeof appCache.del;

  try {
    const firstRun = cleanupStaleData(24, { throwIfInFlight: true });

    await assert.rejects(
      () => cleanupStaleData(24, { throwIfInFlight: true }),
      (err: unknown) =>
        typeof err === "object" &&
        err !== null &&
        "statusCode" in err &&
        (err as { statusCode: number }).statusCode === 409,
    );

    releaseFirstTx();
    const res = await firstRun;
    await new Promise((resolve) => setTimeout(resolve, 20));

    assert.equal(res.unverifiedUsersDeleted, 1);
    assert.equal(res.expiredVerificationsDeleted, 2);
    assert.equal(res.expiredSessionsDeleted, 1);
    assert.equal(Boolean(deleteManyWhere && "emailVerified" in deleteManyWhere), true);
    assert.equal(Boolean(deleteManyWhere && "studentProfile" in deleteManyWhere), true);
    assert.equal(Boolean(deleteManyWhere && "teacherProfile" in deleteManyWhere), true);
    assert.deepEqual(deletedPublicIds, ["smuct-unicompanion/avatars/deleted"]);
    assert.equal(deletedKeys.includes("admin:dashboard-stats"), true);
    assert.equal(
      deletedPatterns.some((p) => p.includes("users:list")),
      true,
    );
  } finally {
    prisma.$transaction = origTransaction;
    prisma.verification.findMany = origVerificationFindMany;
    prisma.verification.deleteMany = origVerificationDeleteMany;
    prisma.session.findMany = origSessionFindMany;
    prisma.session.deleteMany = origSessionDeleteMany;
    appCache.delPattern = origDelPattern;
    appCache.del = origDel;
    cloudinaryModule.default.uploader.destroy = origDestroy;
    process.env.CLOUDINARY_CLOUD_NAME = origCloudName;
    process.env.CLOUDINARY_API_KEY = origApiKey;
    process.env.CLOUDINARY_API_SECRET = origApiSecret;
  }
});

test("S6: non-empty admin profile schemas and role pagination composite index exist", () => {
  assert.equal(adminUpdateStudentProfileSchema.safeParse({}).success, false);
  assert.equal(
    adminUpdateStudentProfileSchema.safeParse({ studentId: "" }).success,
    false,
  );
  assert.equal(
    adminUpdateStudentProfileSchema.safeParse({ department: "" }).success,
    false,
  );
  assert.equal(
    adminUpdateStudentProfileSchema.safeParse({ faculty: "" }).success,
    false,
  );
  assert.equal(adminUpdateTeacherProfileSchema.safeParse({}).success, false);

  const authSchemaSrc = fs.readFileSync(
    path.resolve(process.cwd(), "prisma/schema/auth.prisma"),
    "utf8",
  );
  assert.equal(
    authSchemaSrc.includes(
      "@@index([role, createdAt(sort: Desc), id(sort: Desc)])",
    ),
    true,
  );

  const migrationSrc = fs.readFileSync(
    path.resolve(
      process.cwd(),
      "prisma/migrations/20261205000000_add_user_role_created_at_id_index/migration.sql",
    ),
    "utf8",
  );
  assert.equal(
    migrationSrc.includes('CREATE INDEX IF NOT EXISTS "user_role_createdAt_id_idx"'),
    true,
  );
});

test("Q3: updateStudentRoleService skips cache invalidation when DB mutation fails", async () => {
  const origFindUnique = prisma.user.findUnique;
  const origStudentUpdate = prisma.studentProfile.update;
  const origDelPattern = appCache.delPattern.bind(appCache);
  const origDel = appCache.del.bind(appCache);

  let cacheTouched = false;

  prisma.user.findUnique = (async () => ({
    id: VALID_UUID,
    role: "STUDENT",
    studentProfile: { id: "sp-1" },
  })) as unknown as typeof prisma.user.findUnique;
  prisma.studentProfile.update = (async () => {
    throw new Error("DB write error");
  }) as unknown as typeof prisma.studentProfile.update;

  appCache.delPattern = ((pattern: RegExp) => {
    cacheTouched = true;
    return origDelPattern(pattern);
  }) as typeof appCache.delPattern;
  appCache.del = ((key: string) => {
    cacheTouched = true;
    return origDel(key);
  }) as typeof appCache.del;

  try {
    await assert.rejects(
      () => updateStudentRoleService(VALID_UUID, "MAKE_CR"),
      /DB write error/,
    );
    assert.equal(cacheTouched, false);
  } finally {
    prisma.user.findUnique = origFindUnique;
    prisma.studentProfile.update = origStudentUpdate;
    appCache.delPattern = origDelPattern;
    appCache.del = origDel;
  }
});
