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

const { registerTeacherSchema } = await import(
  "../src/modules/teacher/teacher.schema"
);
const { registerTeacherService } = await import(
  "../src/modules/teacher/teacher.service"
);
const { registerTeacher } = await import(
  "../src/modules/teacher/teacher.controller"
);
const { teacherRegisterLimiter } = await import(
  "../src/middleware/rateLimit.middleware"
);
const {
  generateTemporaryPassword,
  validatePassword,
} = await import("../src/utils/password-validator");
const {
  markPendingTeacherRegistration,
  unmarkPendingTeacherRegistration,
  isPendingTeacherRegistration,
} = await import("../src/services/auth-email.service");
const { prisma } = await import("../src/lib/prisma");
const { auth } = await import("../src/lib/auth");
const { appCache } = await import("../src/lib/cache");
const { Prisma } = await import("../generated/prisma/client");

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

const VALID_BASE_BODY = {
  teacherId: "20240010123",
  name: "dr. jane doe",
  email: "  Jane.Doe@smuct.ac.bd ",
  password: "Strong!TempPass1",
  designation: "Assistant Professor",
  department: "Computer Science & Engineering",
  faculty: "Faculty of Science & Engineering",
};

test("S1: generateTemporaryPassword generates non-deterministic 12-char CSPRNG passwords satisfying validatePassword", () => {
  const p1 = generateTemporaryPassword(12);
  const p2 = generateTemporaryPassword(12);
  assert.equal(p1.length, 12);
  assert.equal(p2.length, 12);
  assert.notEqual(p1, p2);
  assert.equal(validatePassword(p1).isValid, true);
  assert.equal(validatePassword(p2).isValid, true);
});

test("S3: ref-counted pending teacher registration suppresses OTPs until all concurrent calls finish", () => {
  const email = "Concurrent.Teacher@smuct.ac.bd";
  assert.equal(isPendingTeacherRegistration(email), false);
  markPendingTeacherRegistration(email);
  markPendingTeacherRegistration("  concurrent.teacher@smuct.ac.bd ");
  assert.equal(isPendingTeacherRegistration(email), true);
  unmarkPendingTeacherRegistration(email);
  assert.equal(isPendingTeacherRegistration(email), true);
  unmarkPendingTeacherRegistration(email);
  assert.equal(isPendingTeacherRegistration(email), false);
});

test("API-16 & S1: registerTeacherSchema supports omitted/blank password and enforces bounds on supplied fields", () => {
  const valid128 = `${"Aa1!".repeat(32)}`;
  assert.equal(valid128.length, 128);
  const parsed = registerTeacherSchema.parse({
    body: {
      ...VALID_BASE_BODY,
      password: valid128,
      advisoryBatch: "58",
      consultationSlots: [
        { day: "Sunday", startTime: "10:00 AM", endTime: "11:00 AM" },
      ],
      academicQualifications: [
        {
          degree: "PhD",
          field: "Computer Science",
          institution: "BUET",
          passingYear: 2022,
        },
      ],
      linkedInUrl: "linkedin.com/in/janedoe",
    },
  }).body;

  assert.equal(parsed.name, "Dr. Jane Doe");
  assert.equal(parsed.email, "jane.doe@smuct.ac.bd");
  assert.equal(parsed.advisoryBatch, 58);
  assert.equal(parsed.linkedInUrl, "https://linkedin.com/in/janedoe");

  // Omitted or blank password transforms cleanly to undefined (server CSPRNG path)
  const omittedPwd = registerTeacherSchema.parse({
    body: {
      teacherId: VALID_BASE_BODY.teacherId,
      name: VALID_BASE_BODY.name,
      email: VALID_BASE_BODY.email,
      designation: VALID_BASE_BODY.designation,
      department: VALID_BASE_BODY.department,
      faculty: VALID_BASE_BODY.faculty,
    },
  }).body;
  assert.equal(omittedPwd.password, undefined);

  const blankPwd = registerTeacherSchema.parse({
    body: { ...VALID_BASE_BODY, password: "" },
  }).body;
  assert.equal(blankPwd.password, undefined);

  // Weak non-empty password still rejected
  assert.equal(
    registerTeacherSchema.safeParse({
      body: { ...VALID_BASE_BODY, password: "weak" },
    }).success,
    false,
  );

  // Password 129 chars rejected
  assert.equal(
    registerTeacherSchema.safeParse({
      body: { ...VALID_BASE_BODY, password: `${valid128}x` },
    }).success,
    false,
  );

  // Empty consultation slot fields rejected
  assert.equal(
    registerTeacherSchema.safeParse({
      body: {
        ...VALID_BASE_BODY,
        consultationSlots: [{ day: "Sunday", startTime: "", endTime: "11:00 AM" }],
      },
    }).success,
    false,
  );

  // Empty qualification object rejected
  assert.equal(
    registerTeacherSchema.safeParse({
      body: {
        ...VALID_BASE_BODY,
        academicQualifications: [{}],
      },
    }).success,
    false,
  );

  // Out-of-range passingYear rejected
  assert.equal(
    registerTeacherSchema.safeParse({
      body: {
        ...VALID_BASE_BODY,
        academicQualifications: [{ field: "CS", passingYear: 1899 }],
      },
    }).success,
    false,
  );

  // Zero or negative advisoryBatch rejected
  assert.equal(
    registerTeacherSchema.safeParse({
      body: { ...VALID_BASE_BODY, advisoryBatch: 0 },
    }).success,
    false,
  );
});

test("API-8: teacherRegisterLimiter isolates per-admin quotas behind shared campus NAT IP", async () => {
  const sharedIp = "198.51.100.77";
  const adminA = `admin-reg-a-${Date.now()}`;
  const adminB = `admin-reg-b-${Date.now()}`;

  for (let i = 0; i < 20; i++) {
    let nextCalled = false;
    await teacherRegisterLimiter(
      { ip: sharedIp, user: { id: adminA } } as never,
      createMockRes() as never,
      () => {
        nextCalled = true;
      },
    );
    assert.equal(nextCalled, true);
  }

  const blockedRes = createMockRes();
  let blockedNext = false;
  await teacherRegisterLimiter(
    { ip: sharedIp, user: { id: adminA } } as never,
    blockedRes as never,
    () => {
      blockedNext = true;
    },
  );
  assert.equal(blockedNext, false);
  assert.equal(blockedRes.statusCode, 429);

  let otherAdminNext = false;
  await teacherRegisterLimiter(
    { ip: sharedIp, user: { id: adminB } } as never,
    createMockRes() as never,
    () => {
      otherAdminNext = true;
    },
  );
  assert.equal(otherAdminNext, true);
});

test("API-10 / API-13 / API-21 / S1-S3: server CSPRNG password, welcomeEmailSent fallback, Cache-Control: no-store, masked logs & duplicate 409 normalization", async () => {
  const origFindFirst = prisma.user.findFirst;
  const origFindTeacherUnique = prisma.teacherProfile.findUnique;
  const origTransaction = prisma.$transaction;
  const origUserDelete = prisma.user.delete;
  const origSignUpEmail = auth.api.signUpEmail;
  const origFetch = globalThis.fetch;
  const origWarn = console.warn;
  const origError = console.error;
  const origLog = console.log;

  const warnings: string[] = [];
  const errors: string[] = [];
  let lastSignedUpPassword = "";

  try {
    console.warn = (...args: unknown[]) => {
      warnings.push(args.map((a) => String(a)).join(" "));
    };
    console.error = (...args: unknown[]) => {
      errors.push(args.map((a) => String(a)).join(" "));
    };
    console.log = () => {};

    (prisma.user.findFirst as unknown) = async () => null;
    (prisma.teacherProfile.findUnique as unknown) = async () => null;
    (auth.api as unknown as { signUpEmail: unknown }).signUpEmail = async (arg: {
      body: { password: string };
    }) => {
      lastSignedUpPassword = arg.body.password;
      return {
        user: {
          id: "user-uuid-1",
          name: "Dr. Jane Doe",
          email: "jane.doe@smuct.ac.bd",
        },
      };
    };
    (prisma.$transaction as unknown) = async (
      fn: (tx: unknown) => Promise<unknown>,
    ) => {
      const tx = {
        session: { deleteMany: async () => ({ count: 1 }) },
        user: {
          update: async () => ({
            id: "user-uuid-1",
            name: "Dr. Jane Doe",
            email: "jane.doe@smuct.ac.bd",
            role: "TEACHER",
          }),
        },
        teacherProfile: {
          create: async () => ({
            id: "profile-uuid-1",
            userId: "user-uuid-1",
            teacherId: "20240010123",
            designation: "Assistant Professor",
            department: "Computer Science & Engineering",
            faculty: "Faculty of Science & Engineering",
          }),
        },
      };
      return fn(tx);
    };

    // Case 1: Omitted password + Brevo fails -> server generates CSPRNG password, returns fallback & masks email in logs
    appCache.set("admin:dashboard-stats", { totalTeachers: 10 }, 60);
    appCache.set("users:list:default", [], 60);
    appCache.set("directory:teachers:list:d=all:p=1:l=15", [], 60);

    globalThis.fetch = async () =>
      new Response(JSON.stringify({ message: "Quota exceeded" }), {
        status: 429,
        headers: { "Content-Type": "application/json" },
      });

    const parsedWithoutPassword = registerTeacherSchema.parse({
      body: {
        teacherId: VALID_BASE_BODY.teacherId,
        name: VALID_BASE_BODY.name,
        email: VALID_BASE_BODY.email,
        designation: VALID_BASE_BODY.designation,
        department: VALID_BASE_BODY.department,
        faculty: VALID_BASE_BODY.faculty,
      },
    }).body;

    const resultEmailFailed = await registerTeacherService(parsedWithoutPassword);

    assert.equal(validatePassword(lastSignedUpPassword).isValid, true);
    assert.equal(resultEmailFailed.user.role, "TEACHER");
    assert.equal(resultEmailFailed.welcomeEmailSent, false);
    assert.equal(resultEmailFailed.temporaryPasswordFallback, lastSignedUpPassword);
    assert.equal(appCache.get("admin:dashboard-stats"), undefined);
    assert.equal(appCache.get("users:list:default"), undefined);
    assert.equal(
      appCache.get("directory:teachers:list:d=all:p=1:l=15"),
      undefined,
    );

    const warnOutput = warnings.join("\n");
    const errOutput = errors.join("\n");
    assert.equal(warnOutput.includes("ja***@smuct.ac.bd"), true);
    assert.equal(warnOutput.includes("jane.doe@smuct.ac.bd"), false);
    assert.equal(errOutput.includes("jane.doe@smuct.ac.bd"), false);

    // Case 2: Brevo succeeds -> controller returns 201, Cache-Control: no-store, role TEACHER, and OMITS temporaryPasswordFallback
    globalThis.fetch = async () =>
      new Response(JSON.stringify({ messageId: "<msg-1>" }), {
        status: 201,
        headers: { "Content-Type": "application/json" },
      });

    const res = createMockRes();
    await new Promise<void>((resolve, reject) => {
      const origJson = res.json.bind(res);
      res.json = (payload: unknown) => {
        origJson(payload);
        resolve();
        return res;
      };
      registerTeacher(
        { user: { id: "admin-1", role: "ADMIN" }, body: parsedWithoutPassword } as never,
        res as never,
        ((err: unknown) => {
          if (err) {
            reject(err);
            return;
          }
          resolve();
        }) as never,
      );
    });
    assert.equal(res.statusCode, 201);
    assert.equal(res.headers["Cache-Control"], "no-store");
    const jsonBody = res.body as {
      success: boolean;
      data: {
        role: string;
        welcomeEmailSent: boolean;
        temporaryPasswordFallback?: string;
      };
    };
    assert.equal(jsonBody.success, true);
    assert.equal(jsonBody.data.role, "TEACHER");
    assert.equal(jsonBody.data.welcomeEmailSent, true);
    assert.equal("temporaryPasswordFallback" in jsonBody.data, false);

    // Case 3: Concurrent duplicate email from Better Auth (422) maps cleanly to 409 Conflict
    (auth.api as unknown as { signUpEmail: unknown }).signUpEmail = async () => {
      throw {
        status: 422,
        body: { code: "USER_ALREADY_EXISTS", message: "User already exists" },
      };
    };
    await assert.rejects(
      () => registerTeacherService(parsedWithoutPassword),
      (err: unknown) => {
        return (
          err instanceof Error &&
          "statusCode" in err &&
          (err as { statusCode: number }).statusCode === 409 &&
          err.message.includes("already exists")
        );
      },
    );

    // Restore signUpEmail for P2002 / 500 transaction tests
    (auth.api as unknown as { signUpEmail: unknown }).signUpEmail = async () => ({
      user: {
        id: "user-uuid-1",
        name: "Dr. Jane Doe",
        email: "jane.doe@smuct.ac.bd",
      },
    });

    // Case 4: Transaction P2002 race & failing rollback doesn't mask 409 error
    (prisma.$transaction as unknown) = async () => {
      throw new Prisma.PrismaClientKnownRequestError("Unique failed", {
        code: "P2002",
        clientVersion: "7.10.0",
        meta: { target: ["teacherId"] },
      });
    };
    (prisma.user.delete as unknown) = async () => {
      throw new Error("Transient rollback failure");
    };

    await assert.rejects(
      () => registerTeacherService(parsedWithoutPassword),
      (err: unknown) => {
        return (
          err instanceof Error &&
          "statusCode" in err &&
          (err as { statusCode: number }).statusCode === 409 &&
          err.message.includes("Teacher ID is already registered")
        );
      },
    );

    // Case 5: Unexpected transaction error redacted behind generic 500
    (prisma.$transaction as unknown) = async () => {
      throw new Error("FATAL internal column passwordHash leaked");
    };
    await assert.rejects(
      () => registerTeacherService(parsedWithoutPassword),
      (err: unknown) => {
        return (
          err instanceof Error &&
          "statusCode" in err &&
          (err as { statusCode: number }).statusCode === 500 &&
          !err.message.includes("passwordHash")
        );
      },
    );
  } finally {
    prisma.user.findFirst = origFindFirst;
    prisma.teacherProfile.findUnique = origFindTeacherUnique;
    prisma.$transaction = origTransaction;
    prisma.user.delete = origUserDelete;
    (auth.api as unknown as { signUpEmail: unknown }).signUpEmail = origSignUpEmail;
    globalThis.fetch = origFetch;
    console.warn = origWarn;
    console.error = origError;
    console.log = origLog;
  }
});

test("Source guards: S2 repository projections/tx, dead code removal, and rate limiter mount hold", () => {
  const routesSrc = readApiFile("src/modules/teacher/teacher.routes.ts");
  assert.equal(routesSrc.includes("teacherRegisterLimiter"), true);

  const schemaSrc = readApiFile("src/modules/teacher/teacher.schema.ts");
  assert.equal(schemaSrc.includes("updateTeacherImageSchema"), false);
  assert.equal(schemaSrc.includes("MAX_PASSWORD_LENGTH"), true);

  const repoSrc = readApiFile("src/modules/teacher/teacher.repository.ts");
  for (const deadName of [
    "deleteUserSessions",
    "createTeacherProfileRecord",
    "updateUserEmailVerified",
    "updateTeacherUserImage",
  ]) {
    assert.equal(repoSrc.includes(deadName), false, `Found dead export ${deadName}`);
  }
  assert.equal(repoSrc.includes("return await"), false);
  assert.equal(repoSrc.includes("select: { id: true }"), true);
  assert.equal(repoSrc.includes("findTeacherUserById(userId, tx)"), true);

  const serviceSrc = readApiFile("src/modules/teacher/teacher.service.ts");
  assert.equal(serviceSrc.includes("updateTeacherProfileImageService"), false);
  assert.equal(serviceSrc.includes("envConfig"), false);
  assert.equal(serviceSrc.includes("maskEmail"), true);
  assert.equal(serviceSrc.includes("markPendingTeacherRegistration"), true);
  assert.equal(serviceSrc.includes('typeof data.advisoryBatch === "string"'), false);
});
