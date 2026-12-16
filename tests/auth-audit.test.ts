import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { EventEmitter } from "node:events";
import type { Request, Response } from "express";

// Safe synthetic test defaults before importing config-dependent modules
process.env.DATABASE_URL ??= "postgresql://user:pass@localhost:5432/testdb";
process.env.DIRECT_URL ??= "postgresql://user:pass@localhost:5432/testdb";
process.env.BETTER_AUTH_SECRET ??= "test-secret-minimum-32-characters-long";
process.env.BETTER_AUTH_URL ??= "http://localhost:5000";
process.env.FRONTEND_URL ??= "http://localhost:8081";
process.env.BREVO_API_KEY ??= "test-brevo-key";
process.env.EMAIL_FROM ??= "no-reply@example.com";
process.env.NODE_ENV ??= "test";

const {
  evaluateSignUpAccountCollision,
  evaluateAuthPathPolicy,
  validatePasswordForAuthPath,
} = await import("../src/lib/auth-hooks");
const { createAuthBodySizeGuard } = await import(
  "../src/middleware/auth-body-limit.middleware"
);
const { mapStudentOnboardingConflictError } = await import(
  "../src/modules/student/student.service"
);
const {
  maskEmail,
  sanitizeEmailSubject,
  htmlToPlainText,
  consumeTransactionalEmailBudget,
  resetTransactionalEmailBudget,
} = await import("../src/lib/email");
const {
  recordVerificationOtpDelivered,
  clearVerificationOtpDelivered,
  hasActiveVerificationOtpCooldown,
  renderVerificationOtpEmail,
  renderVerificationOtpText,
  renderPasswordResetOtpEmail,
  renderPasswordResetOtpText,
  renderTeacherWelcomeEmail,
  renderTeacherWelcomeText,
  UNICOMPANION_SPLASH_LOGO_URL,
  DEVELOPER_CREDIT,
} = await import("../src/services/auth-email.service");
const {
  buildNewClaimEmail,
  buildHandoverClaimantEmail,
  buildHandoverAuthorEmail,
  buildClaimRejectedEmail,
} = await import("../src/modules/lost-found/lost-found.email-templates");
const {
  consumeIdentifierRateLimit,
  resetIdentifierRateLimitStore,
  onboardLimiter,
} = await import("../src/middleware/rateLimit.middleware");
const { onboardStudentSchema } = await import(
  "../src/modules/student/student.schema"
);
const { validatePassword } = await import("../src/utils/password-validator");

function createMockRes() {
  const headers: Record<string, unknown> = {};
  let statusCode = 200;
  let body: unknown = null;
  const res = {
    setHeader(name: string, value: unknown) {
      headers[name] = value;
      return this;
    },
    status(code: number) {
      statusCode = code;
      return this;
    },
    json(payload: unknown) {
      body = payload;
      return this;
    },
  } as unknown as Response;

  return { res, getStatus: () => statusCode, getBody: () => body, headers };
}

test("API-2: evaluateSignUpAccountCollision never deletes verified users (even when studentProfile is null)", () => {
  // 1. Verified student currently on Onboarding screen (studentProfile === null)
  const verifiedUnonboarded = evaluateSignUpAccountCollision(
    {
      id: "user-verified-1",
      role: "STUDENT",
      emailVerified: true,
      isRestricted: false,
      studentProfile: null,
      teacherProfile: null,
    },
    false,
  );
  assert.equal(verifiedUnonboarded.action, "reject_existing");

  // 2. Restricted user -> forbidden
  const restricted = evaluateSignUpAccountCollision(
    {
      id: "user-restricted-1",
      role: "STUDENT",
      emailVerified: false,
      isRestricted: true,
      studentProfile: null,
      teacherProfile: null,
    },
    false,
  );
  assert.equal(restricted.action, "forbidden");

  // 3. Unverified user with active OTP cooldown -> reject_active_otp (protects pending verification)
  const unverifiedActiveOtp = evaluateSignUpAccountCollision(
    {
      id: "user-unverified-1",
      role: "STUDENT",
      emailVerified: false,
      isRestricted: false,
      studentProfile: null,
      teacherProfile: null,
    },
    true,
  );
  assert.equal(unverifiedActiveOtp.action, "reject_active_otp");

  // 4. Stale unverified user with no profile and no active OTP cooldown -> purge_stale_unverified
  const staleUnverified = evaluateSignUpAccountCollision(
    {
      id: "user-stale-1",
      role: "STUDENT",
      emailVerified: false,
      isRestricted: false,
      studentProfile: null,
      teacherProfile: null,
    },
    false,
  );
  assert.deepEqual(staleUnverified, {
    action: "purge_stale_unverified",
    userId: "user-stale-1",
  });
});

test("API-10 & API-2: verification OTP delivery cooldown tracks delivered emails and clears on failure", () => {
  const email = "Student223@smuct.ac.bd";
  const t0 = 1_700_000_000_000;

  clearVerificationOtpDelivered(email);
  assert.equal(hasActiveVerificationOtpCooldown(email, t0), false);

  recordVerificationOtpDelivered(email, t0);
  assert.equal(hasActiveVerificationOtpCooldown(email, t0 + 30_000), true);
  assert.equal(hasActiveVerificationOtpCooldown(email, t0 + 121_000), false);

  // If delivery fails, clearing removes the cooldown immediately so user can retry
  recordVerificationOtpDelivered(email, t0);
  clearVerificationOtpDelivered(email);
  assert.equal(hasActiveVerificationOtpCooldown(email, t0 + 1_000), false);
});

test("API-21: maskEmail redacts PII before console logging", () => {
  assert.equal(maskEmail("student223071066@smuct.ac.bd"), "st***@smuct.ac.bd");
  assert.equal(maskEmail("a@smuct.ac.bd"), "a***@smuct.ac.bd");
  assert.equal(maskEmail("invalid-email"), "***");
});

test("API-8: consumeIdentifierRateLimit isolates per-email OTP/action quotas and onboardLimiter keys by user.id", () => {
  resetIdentifierRateLimitStore();
  const windowMs = 15 * 60 * 1000;
  const now = 1_700_000_000_000;

  // Student A hits 3 OTP limit
  assert.equal(
    consumeIdentifierRateLimit("a@smuct.ac.bd", "auth-otp-email", 3, windowMs, now).allowed,
    true,
  );
  assert.equal(
    consumeIdentifierRateLimit("a@smuct.ac.bd", "auth-otp-email", 3, windowMs, now + 100).allowed,
    true,
  );
  assert.equal(
    consumeIdentifierRateLimit("a@smuct.ac.bd", "auth-otp-email", 3, windowMs, now + 200).allowed,
    true,
  );
  assert.equal(
    consumeIdentifierRateLimit("a@smuct.ac.bd", "auth-otp-email", 3, windowMs, now + 300).allowed,
    false,
  );

  // Student B on the same campus Wi-Fi is unaffected
  assert.equal(
    consumeIdentifierRateLimit("b@smuct.ac.bd", "auth-otp-email", 3, windowMs, now + 300).allowed,
    true,
  );

  // Onboard limiter isolates users sharing one campus NAT IP
  const sharedIp = "103.112.54.10";
  for (let i = 0; i < 10; i++) {
    const { res, getStatus } = createMockRes();
    let nextCalled = false;
    onboardLimiter(
      { ip: sharedIp, user: { id: "student-onboard-1" } } as unknown as Request,
      res,
      () => {
        nextCalled = true;
      },
    );
    assert.equal(nextCalled, true);
    assert.equal(getStatus(), 200);
  }

  // 11th onboarding request by student-onboard-1 is 429
  {
    const { res, getStatus } = createMockRes();
    let nextCalled = false;
    onboardLimiter(
      { ip: sharedIp, user: { id: "student-onboard-1" } } as unknown as Request,
      res,
      () => {
        nextCalled = true;
      },
    );
    assert.equal(nextCalled, false);
    assert.equal(getStatus(), 429);
  }

  // student-onboard-2 on the exact same campus NAT IP succeeds
  {
    const { res, getStatus } = createMockRes();
    let nextCalled = false;
    onboardLimiter(
      { ip: sharedIp, user: { id: "student-onboard-2" } } as unknown as Request,
      res,
      () => {
        nextCalled = true;
      },
    );
    assert.equal(nextCalled, true);
    assert.equal(getStatus(), 200);
  }
});

test("onboardStudentSchema validates 9-digit studentId, numeric batch, uppercase section, and atomic phoneNumber/bloodGroup", () => {
  const parsed = onboardStudentSchema.parse({
    body: {
      studentId: "223071066",
      faculty: "Design & Technology",
      department: "CSE",
      program: "B.Sc. in CSE",
      batch: "31",
      currentSemester: 8,
      section: "b",
      phoneNumber: "01712345678",
      bloodGroup: "O_POSITIVE",
    },
  });

  assert.equal(parsed.body.studentId, "223071066");
  assert.equal(parsed.body.section, "B");
  assert.equal(parsed.body.phoneNumber, "+8801712345678");
  assert.equal(parsed.body.bloodGroup, "O_POSITIVE");

  // Rejects non-9-digit studentId
  assert.equal(
    onboardStudentSchema.safeParse({
      body: {
        studentId: "12345",
        faculty: "Design & Technology",
        department: "CSE",
        program: "B.Sc. in CSE",
        batch: "31",
        currentSemester: 8,
        section: "A",
      },
    }).success,
    false,
  );
});

test("validatePassword enforces institutional password complexity rules", () => {
  assert.equal(validatePassword("Short1!").isValid, false);
  assert.equal(validatePassword("alllowercase1!").isValid, false);
  assert.equal(validatePassword("ALLUPPERCASE1!").isValid, false);
  assert.equal(validatePassword("NoNumbersHere!").isValid, false);
  assert.equal(validatePassword("NoSpecialChar123").isValid, false);
  assert.equal(validatePassword("ValidPass123!").isValid, true);
});

test("Email templates include Splash Screen logo, 5-minute OTP validity, and Developer GitHub/LinkedIn attribution", () => {
  const verifyHtml = renderVerificationOtpEmail("649882");
  assert.ok(verifyHtml.includes(UNICOMPANION_SPLASH_LOGO_URL));
  assert.ok(verifyHtml.includes("649882"));
  assert.ok(verifyHtml.includes("Valid for 5 minutes"));
  assert.ok(verifyHtml.includes(DEVELOPER_CREDIT.name));
  assert.ok(verifyHtml.includes(DEVELOPER_CREDIT.githubUrl));
  assert.ok(verifyHtml.includes(DEVELOPER_CREDIT.linkedInUrl));

  const resetHtml = renderPasswordResetOtpEmail("123456");
  assert.ok(resetHtml.includes(UNICOMPANION_SPLASH_LOGO_URL));
  assert.ok(resetHtml.includes("123456"));
  assert.ok(resetHtml.includes("Valid for 5 minutes"));
  assert.ok(resetHtml.includes(DEVELOPER_CREDIT.name));
  assert.ok(resetHtml.includes(DEVELOPER_CREDIT.githubUrl));
  assert.ok(resetHtml.includes(DEVELOPER_CREDIT.linkedInUrl));

  const teacherHtml = renderTeacherWelcomeEmail({
    name: "Dr. A & B",
    email: "teacher@smuct.ac.bd",
    teacherId: "T-1001",
    temporaryPassword: "Temp<Pass>123!",
    designation: "Associate Professor",
    department: "CSE",
    faculty: "Design & Technology",
    officeRoom: "Room 402",
  });
  assert.ok(teacherHtml.includes(UNICOMPANION_SPLASH_LOGO_URL));
  assert.ok(teacherHtml.includes("Dr. A &amp; B"));
  assert.ok(teacherHtml.includes("Temp&lt;Pass&gt;123!"));
  assert.ok(teacherHtml.includes(DEVELOPER_CREDIT.name));
  assert.ok(teacherHtml.includes(DEVELOPER_CREDIT.githubUrl));
  assert.ok(teacherHtml.includes(DEVELOPER_CREDIT.linkedInUrl));
});

test("evaluateAuthPathPolicy blocks /update-user, /sign-in/email-otp, /check-verification-otp, and unsupported OTP types", () => {
  assert.deepEqual(evaluateAuthPathPolicy("/update-user"), {
    allowed: false,
    status: "FORBIDDEN",
    message:
      "Direct profile updates via auth endpoint are disabled. Use the profile API.",
  });
  assert.equal(evaluateAuthPathPolicy("/api/auth/update-user").allowed, false);
  assert.equal(evaluateAuthPathPolicy("/sign-in/email-otp").allowed, false);
  assert.equal(
    evaluateAuthPathPolicy("/email-otp/check-verification-otp").allowed,
    false,
  );
  assert.deepEqual(
    evaluateAuthPathPolicy("/email-otp/send-verification-otp", {
      type: "sign-in",
    }),
    {
      allowed: false,
      status: "BAD_REQUEST",
      message: "Unsupported verification OTP type.",
    },
  );
  assert.deepEqual(
    evaluateAuthPathPolicy("/email-otp/send-verification-otp", {
      type: "email-verification",
    }),
    { allowed: true },
  );
  assert.deepEqual(
    evaluateAuthPathPolicy("/email-otp/send-verification-otp", {
      type: "forget-password",
    }),
    { allowed: true },
  );
});

test("Better Auth config, Express rate limiters, and notification routes enforce auth hardening", () => {
  const authSrc = fs.readFileSync(
    path.resolve(process.cwd(), "src/lib/auth.ts"),
    "utf8",
  );
  assert.match(authSrc, /rateLimit:\s*\{\s*enabled:\s*false/s);
  assert.match(authSrc, /revokeSessionsOnPasswordReset:\s*true/);
  assert.match(authSrc, /storeOTP:\s*"hashed"/);
  assert.match(authSrc, /disableSignUp:\s*true/);
  assert.match(authSrc, /phoneNumber:\s*\{[^}]*input:\s*false/);
  assert.match(authSrc, /bloodGroup:\s*\{[^}]*input:\s*false/);

  const appSrc = fs.readFileSync(
    path.resolve(process.cwd(), "src/app.ts"),
    "utf8",
  );
  assert.ok(appSrc.includes('"/api/auth/forget-password"'));
  assert.ok(appSrc.includes('"/api/auth/change-password"'));
  assert.ok(appSrc.includes("changePasswordLimiter"));

  const notifRoutesSrc = fs.readFileSync(
    path.resolve(process.cwd(), "src/modules/notification/notification.routes.ts"),
    "utf8",
  );
  assert.equal(notifRoutesSrc.includes("router.use(authenticatedUserLimiter)"), false);
});

test("validatePasswordForAuthPath blocks dual-field complexity bypass and requires target field", () => {
  // Attacker sends strong `password` to trick hook while weak `newPassword` goes to Better Auth
  assert.throws(
    () =>
      validatePasswordForAuthPath("/change-password", {
        currentPassword: "OldPassword1!",
        newPassword: "aaaaaaaa",
        password: "ValidPassword1!",
      }),
    /Password must/i,
  );
  assert.throws(
    () =>
      validatePasswordForAuthPath("/reset-password", {
        newPassword: "weak",
        password: "ValidPassword1!",
      }),
    /Password must/i,
  );
  assert.throws(
    () =>
      validatePasswordForAuthPath("/change-password", {
        password: "ValidPassword1!",
      }),
    /Password is required/i,
  );
  assert.doesNotThrow(() =>
    validatePasswordForAuthPath("/change-password", {
      currentPassword: "OldPassword1!",
      newPassword: "ValidPassword1!",
    }),
  );

  // Sign-up & email-otp reset read `password` strictly
  assert.throws(
    () =>
      validatePasswordForAuthPath("/sign-up/email", {
        password: "weak",
        newPassword: "ValidPassword1!",
      }),
    /Password must/i,
  );
  assert.throws(
    () =>
      validatePasswordForAuthPath("/email-otp/reset-password", {
        newPassword: "ValidPassword1!",
      }),
    /Password is required/i,
  );
  assert.throws(
    () =>
      validatePasswordForAuthPath("/api/auth/email-otp/reset-password", {
        password: "weak",
        newPassword: "ValidPassword1!",
      }),
    /Password must/i,
  );
  assert.doesNotThrow(() =>
    validatePasswordForAuthPath("/email-otp/reset-password", {
      password: "ValidPassword1!",
    }),
  );
});

test("createAuthBodySizeGuard rejects oversized Content-Length and chunked streams with 413", () => {
  const guard = createAuthBodySizeGuard(64);

  // GET passes immediately
  {
    const { res, getStatus } = createMockRes();
    let nextCalled = false;
    guard(
      { method: "GET", headers: { "content-length": "999999" } } as unknown as Request,
      res,
      () => {
        nextCalled = true;
      },
    );
    assert.equal(nextCalled, true);
    assert.equal(getStatus(), 200);
  }

  // POST with oversized Content-Length rejects immediately with 413
  {
    const { res, getStatus, getBody } = createMockRes();
    let nextCalled = false;
    guard(
      { method: "POST", headers: { "content-length": "128" } } as unknown as Request,
      res,
      () => {
        nextCalled = true;
      },
    );
    assert.equal(nextCalled, false);
    assert.equal(getStatus(), 413);
    assert.equal((getBody() as { success?: boolean })?.success, false);
  }

  // Chunked POST exceeding limit returns 413 and destroys request stream
  {
    const reqEmitter = new EventEmitter() as EventEmitter & {
      method: string;
      headers: Record<string, string>;
      readableFlowing: boolean | null;
      pause: () => void;
      destroy: () => void;
      prependListener: EventEmitter["prependListener"];
    };
    reqEmitter.method = "POST";
    reqEmitter.headers = { "transfer-encoding": "chunked" };
    reqEmitter.readableFlowing = null;
    let destroyed = false;
    reqEmitter.pause = () => {
      reqEmitter.readableFlowing = false;
    };
    reqEmitter.destroy = () => {
      destroyed = true;
    };

    const resEmitter = new EventEmitter();
    let statusCode = 200;
    let payload: unknown = null;
    const mockRes = Object.assign(resEmitter, {
      headersSent: false,
      status(code: number) {
        statusCode = code;
        return this;
      },
      json(body: unknown) {
        this.headersSent = true;
        payload = body;
        return this;
      },
    }) as unknown as Response;

    let nextCalled = false;
    guard(reqEmitter as unknown as Request, mockRes, () => {
      nextCalled = true;
    });
    assert.equal(nextCalled, true);
    assert.equal(reqEmitter.readableFlowing, false);

    reqEmitter.emit("data", Buffer.alloc(40));
    assert.equal(statusCode, 200);
    assert.equal(destroyed, false);

    reqEmitter.emit("data", Buffer.alloc(40));
    assert.equal(statusCode, 413);
    assert.equal(destroyed, true);
    assert.equal((payload as { success?: boolean })?.success, false);
  }
});

test("mapStudentOnboardingConflictError distinguishes userId vs studentId P2002 targets", () => {
  const userConflict = mapStudentOnboardingConflictError({
    code: "P2002",
    meta: { target: ["userId"] },
  });
  assert.equal(userConflict?.statusCode, 409);
  assert.match(userConflict?.message || "", /already exists for this user/i);

  const studentIdConflict = mapStudentOnboardingConflictError({
    code: "P2002",
    meta: {
      driverAdapterError: {
        cause: { constraint: { fields: ["studentId"] } },
      },
    },
  });
  assert.equal(studentIdConflict?.statusCode, 409);
  assert.match(studentIdConflict?.message || "", /Student ID is already registered/i);

  assert.equal(mapStudentOnboardingConflictError({ code: "P2025" }), null);
});

test("Auth hardening regressions: cross-site cookies, body limit, pool cap, DB indexes, and FOR UPDATE lock", () => {
  const authSrc = fs.readFileSync(
    path.resolve(process.cwd(), "src/lib/auth.ts"),
    "utf8",
  );
  assert.match(authSrc, /defaultCookieAttributes:/);
  assert.match(authSrc, /sameSite:\s*isProd\s*\?\s*"none"\s*:\s*"lax"/);

  const appSrc = fs.readFileSync(
    path.resolve(process.cwd(), "src/app.ts"),
    "utf8",
  );
  assert.match(appSrc, /app\.all\("\/api\/auth\/\{\*any\}",\s*authBodySizeGuard,\s*toNodeHandler\(auth\)/);

  const prismaSrc = fs.readFileSync(
    path.resolve(process.cwd(), "src/lib/prisma.ts"),
    "utf8",
  );
  assert.match(prismaSrc, /max:\s*5/);
  assert.match(prismaSrc, /idleTimeoutMillis:/);

  const authSchemaSrc = fs.readFileSync(
    path.resolve(process.cwd(), "prisma/schema/auth.prisma"),
    "utf8",
  );
  assert.match(authSchemaSrc, /@@index\(\[identifier,\s*expiresAt\]\)/);

  const authHooksSrc = fs.readFileSync(
    path.resolve(process.cwd(), "src/lib/auth-hooks.ts"),
    "utf8",
  );
  assert.equal(
    authHooksSrc.includes("include: {\n        studentProfile: true"),
    false,
  );
  assert.equal(authHooksSrc.includes("body.email = normalizedEmail;"), true);

  const studentSvcSrc = fs.readFileSync(
    path.resolve(process.cwd(), "src/modules/student/student.service.ts"),
    "utf8",
  );
  assert.equal(
    studentSvcSrc.includes("include: { studentProfile: true, teacherProfile: true }"),
    false,
  );
  assert.equal(studentSvcSrc.includes('appCache.del("admin:dashboard-stats")'), true);

  const userRepoSrc = fs.readFileSync(
    path.resolve(process.cwd(), "src/modules/user/user.repository.ts"),
    "utf8",
  );
  assert.match(userRepoSrc, /role\s*=\s*'ADMIN'.*FOR UPDATE/s);
});

test("Email consistency: plain-text fallbacks, subject sanitization, transactional quota cap, branded Lost & Found templates, and accurate reset failure copy", () => {
  assert.equal(
    sanitizeEmailSubject("Hello\r\nBcc: evil@example.com\nWorld"),
    "Hello Bcc: evil@example.com World",
  );

  const plain = htmlToPlainText(
    "<head><style>body{color:red}</style></head><div><p>Code &amp; &lt;123456&gt;</p><br/>Line 2</div>",
  );
  assert.equal(plain, "Code & <123456>\n\nLine 2");

  resetTransactionalEmailBudget();
  const day1 = new Date("2026-12-16T10:00:00.000Z");
  const day2 = new Date("2026-12-17T00:00:01.000Z");
  assert.equal(consumeTransactionalEmailBudget(day1, 2), true);
  assert.equal(consumeTransactionalEmailBudget(day1, 2), true);
  assert.equal(consumeTransactionalEmailBudget(day1, 2), false);
  assert.equal(consumeTransactionalEmailBudget(day2, 2), true);
  resetTransactionalEmailBudget();

  assert.match(renderVerificationOtpText("649882"), /649882.*5 minutes/s);
  assert.match(renderPasswordResetOtpText("123456"), /123456.*5 minutes/s);
  assert.match(
    renderTeacherWelcomeText({
      name: "Dr. Rahman",
      email: "teacher@smuct.ac.bd",
      teacherId: "T-1002",
      temporaryPassword: "TempPass#123",
      designation: "Lecturer",
      department: "CSE",
      faculty: "FSIT",
    }),
    /T-1002.*TempPass#123/s,
  );

  for (const built of [
    buildNewClaimEmail({
      authorName: "Alice",
      postTitle: "Wallet\r\nInject",
      claimantName: "Bob",
      message: "Found",
    }),
    buildHandoverClaimantEmail({
      postTitle: "Keys",
      authorName: "Alice",
      authorEmail: "alice@smuct.ac.bd",
      authorPhone: null,
    }),
    buildHandoverAuthorEmail({
      postTitle: "Keys",
      claimantName: "Bob",
      claimantEmail: "bob@smuct.ac.bd",
      claimantPhone: "01712345678",
    }),
    buildClaimRejectedEmail({
      claimantName: "Bob",
      postTitle: "Keys",
    }),
  ]) {
    assert.ok(built.html.includes("<!DOCTYPE html>"));
    assert.ok(built.html.includes(UNICOMPANION_SPLASH_LOGO_URL));
    assert.ok(built.html.includes(DEVELOPER_CREDIT.name));
    assert.ok(built.text.trim().length > 20);
  }

  const emailLibSrc = fs.readFileSync(
    path.resolve(process.cwd(), "src/lib/email.ts"),
    "utf8",
  );
  assert.equal(emailLibSrc.includes("textContent"), true);
  assert.equal(emailLibSrc.includes("errorData):"), false);

  const authEmailSvcSrc = fs.readFileSync(
    path.resolve(process.cwd(), "src/services/auth-email.service.ts"),
    "utf8",
  );
  assert.equal(
    authEmailSvcSrc.includes(
      "Unable to send password reset email right now. Please try again shortly.",
    ),
    true,
  );
  assert.match(authEmailSvcSrc, /category:\s*"auth"/);
});
