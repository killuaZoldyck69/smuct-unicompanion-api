import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { Prisma } from "../generated/prisma/client";

process.env.DATABASE_URL ??= "postgresql://user:pass@localhost:5432/testdb";
process.env.DIRECT_URL ??= "postgresql://user:pass@localhost:5432/testdb";
process.env.BETTER_AUTH_SECRET ??= "test-secret-minimum-32-characters-long";
process.env.BETTER_AUTH_URL ??= "http://localhost:5000";
process.env.FRONTEND_URL ??= "http://localhost:8081";
process.env.BREVO_API_KEY ??= "test-brevo-key";
process.env.EMAIL_FROM ??= "no-reply@example.com";
process.env.NODE_ENV ??= "test";

const { isSafePublicHttpsUrl, isSafePublicHttpUrl, urlSanitizer } =
  await import("../src/utils/url-validators");
const { validatePassword, MAX_PASSWORD_LENGTH } = await import(
  "../src/utils/password-validator"
);
const { sortQualifications } = await import(
  "../src/utils/qualification-order"
);
const { formatErrorResponse, globalErrorHandler } = await import(
  "../src/middleware/globalErrorHandler"
);
const { requireAuth } = await import("../src/middleware/auth.middleware");
const { requireRole } = await import("../src/middleware/role.middleware");
const { rateLimit } = await import("../src/middleware/rateLimit.middleware");
const uploadMiddleware = await import("../src/middleware/upload.middleware");
const { cleanupOrphanImages, hasCloudinaryCredentials, MAX_CLOUDINARY_PAGES } =
  await import("../src/services/orphan-cleanup.service");
const {
  recordVerificationOtpDelivered,
  hasActiveVerificationOtpCooldown,
  MAX_TRACKED_OTP_EMAILS,
} = await import("../src/services/auth-email.service");

function createMockRes(overrides: Partial<{ headersSent: boolean }> = {}) {
  const headers: Record<string, string | number> = {};
  const res = {
    statusCode: 200,
    headersSent: overrides.headersSent ?? false,
    body: undefined as unknown,
    setHeader(name: string, value: string | number) {
      headers[name] = value;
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
  return { res, headers };
}

test("B2-1: url-validators block trailing-dot localhost, credentials, CGNAT, IPv6 private/mapped, and unsafe schemes", () => {
  assert.equal(isSafePublicHttpsUrl("https://localhost./avatar.png"), false);
  assert.equal(
    isSafePublicHttpsUrl("https://user:pass@res.cloudinary.com/demo/a.png"),
    false,
  );
  assert.equal(isSafePublicHttpsUrl("https://100.64.0.1/avatar.png"), false);
  assert.equal(
    isSafePublicHttpsUrl("https://[::ffff:127.0.0.1]/avatar.png"),
    false,
  );
  assert.equal(isSafePublicHttpsUrl("https://[fc00::1]/avatar.png"), false);
  assert.equal(isSafePublicHttpsUrl("https://[fe80::1]/avatar.png"), false);
  assert.equal(
    isSafePublicHttpsUrl("https://res.cloudinary.com/demo/avatar.png"),
    true,
  );

  assert.equal(isSafePublicHttpUrl("http://localhost/foo"), false);
  assert.equal(isSafePublicHttpUrl("http://example.com/portfolio"), true);

  assert.equal(urlSanitizer.parse(""), "");
  assert.equal(
    urlSanitizer.parse("linkedin.com/in/student"),
    "https://linkedin.com/in/student",
  );
  assert.equal(
    urlSanitizer.safeParse("javascript://%0aalert(1)").success,
    false,
  );
  assert.equal(urlSanitizer.safeParse("ftp://example.com/file").success, false);
  assert.equal(
    urlSanitizer.safeParse("https://user:pass@example.com").success,
    false,
  );
  assert.equal(urlSanitizer.safeParse("https://100.64.1.5").success, false);
});

test("B2-2: globalErrorHandler redacts Zod values/query strings, maps P2024 to 503, and respects headersSent", () => {
  const schema = z.object({ password: z.string().min(8) });
  const parsed = schema.safeParse({ password: "short" });
  assert.equal(parsed.success, false);

  const logged: string[] = [];
  const origConsoleError = console.error;
  console.error = (...args: unknown[]) => {
    logged.push(args.map((a) => String(a)).join(" "));
  };
  try {
    const zodPayload = formatErrorResponse(
      parsed.error,
      { method: "POST", originalUrl: "/api/auth/login?token=supersecret" },
      "production",
    );
    assert.equal(zodPayload.statusCode, 400);
    const logLine = logged.join("\n");
    assert.equal(logLine.includes("supersecret"), false);
    assert.equal(logLine.includes("short"), false);
    assert.equal(logLine.includes("/api/auth/login"), true);
  } finally {
    console.error = origConsoleError;
  }

  const p2024 = new Prisma.PrismaClientKnownRequestError("Pool timeout", {
    code: "P2024",
    clientVersion: "7.10.0",
  });
  const poolPayload = formatErrorResponse(
    p2024,
    { method: "GET", originalUrl: "/api/hubs/my" },
    "production",
  );
  assert.equal(poolPayload.statusCode, 503);
  assert.equal(
    poolPayload.body.message,
    "Database temporarily busy. Please try again shortly.",
  );

  const { res } = createMockRes({ headersSent: true });
  let nextErr: unknown;
  globalErrorHandler(
    new Error("late failure"),
    { method: "GET", originalUrl: "/test" } as any,
    res as any,
    (err?: unknown) => {
      nextErr = err;
    },
  );
  assert.ok(nextErr instanceof Error);
});

test("B2-3 & B2-7: auth & role middlewares use fromNodeHeaders, return consistent fields, and avoid role enumeration", async () => {
  const apiRoot = path.resolve(import.meta.dirname, "..");
  const authMiddlewareSrc = fs.readFileSync(
    path.join(apiRoot, "src/middleware/auth.middleware.ts"),
    "utf8",
  );
  assert.equal(authMiddlewareSrc.includes("fromNodeHeaders"), true);
  assert.equal(authMiddlewareSrc.includes("req.headers as Record"), false);

  const { res: unauthRes } = createMockRes();
  await requireAuth({ headers: {} } as any, unauthRes as any, () => {});
  assert.equal(unauthRes.statusCode, 401);
  assert.equal(
    (unauthRes.body as Record<string, unknown>).message,
    (unauthRes.body as Record<string, unknown>).error,
  );

  const roleGuard = requireRole("ADMIN");
  let passedErr: unknown;
  roleGuard(
    { user: { id: "u1", role: "STUDENT" } } as any,
    {} as any,
    (err?: unknown) => {
      passedErr = err;
    },
  );
  const errMsg = (passedErr as { message: string; statusCode: number }).message;
  assert.equal((passedErr as { statusCode: number }).statusCode, 403);
  assert.equal(errMsg.includes("ADMIN"), false);
  assert.equal(errMsg.includes("STUDENT"), false);
});

test("B2-4: upload.middleware exposes only profileImageUpload and normalizeSingleFile", () => {
  assert.equal(typeof uploadMiddleware.profileImageUpload, "function");
  assert.equal(typeof uploadMiddleware.normalizeSingleFile, "function");
  assert.equal("upload" in uploadMiddleware, false);
  assert.equal("singleUpload" in uploadMiddleware, false);
});

test("B2-5 & B2-6: rateLimit Retry-After clamping, orphan cleanup guard, OTP map cap, and bounded services", async () => {
  const limiter = rateLimit({ windowMs: 1, limit: 1 });
  const req: any = { ip: "198.51.100.11", headers: {}, socket: {} };
  limiter(req, createMockRes().res as any, () => {});
  const blocked = createMockRes();
  limiter(req, blocked.res as any, () => {});
  assert.equal(blocked.res.statusCode, 429);
  assert.ok(Number(blocked.headers["Retry-After"]) >= 1);

  assert.equal(MAX_CLOUDINARY_PAGES, 50);
  assert.equal(
    hasCloudinaryCredentials({
      CLOUDINARY_CLOUD_NAME: "",
      CLOUDINARY_API_KEY: "k",
      CLOUDINARY_API_SECRET: "s",
    }),
    false,
  );
  const origWarn = console.warn;
  console.warn = () => {};
  try {
    let queriedDb = false;
    const emptyReport = await cleanupOrphanImages({
      prefix: "smuct-unicompanion/campus-hub/marketplace",
      logTag: "Test-Cleanup",
      olderThanHours: 24,
      dryRun: true,
      hasCredentials: () => false,
      collectReferencedIdentifiers: async () => {
        queriedDb = true;
        return new Set<string>();
      },
    });
    assert.equal(queriedDb, false);
    assert.equal(emptyReport.scannedCount, 0);
    assert.equal(emptyReport.deletedCount, 0);
  } finally {
    console.warn = origWarn;
  }

  // Fill OTP cooldown map beyond MAX_TRACKED_OTP_EMAILS with fresh timestamps to trigger fallback eviction
  const now = Date.now();
  for (let i = 0; i < MAX_TRACKED_OTP_EMAILS + 10; i++) {
    recordVerificationOtpDelivered(`student${i}@smuct.edu.bd`, now);
  }
  assert.equal(
    hasActiveVerificationOtpCooldown("student0@smuct.edu.bd", now),
    false,
  );
  assert.equal(
    hasActiveVerificationOtpCooldown(
      `student${MAX_TRACKED_OTP_EMAILS + 9}@smuct.edu.bd`,
      now,
    ),
    true,
  );

  const apiRoot = path.resolve(import.meta.dirname, "..");
  const cleanupSrc = fs.readFileSync(
    path.join(apiRoot, "src/services/cleanup.service.ts"),
    "utf8",
  );
  const reminderSrc = fs.readFileSync(
    path.join(apiRoot, "src/services/academic-reminder.service.ts"),
    "utf8",
  );
  const pushSrc = fs.readFileSync(
    path.join(apiRoot, "src/services/push-notification.service.ts"),
    "utf8",
  );

  assert.equal(cleanupSrc.includes("take: 500"), true);
  assert.equal(cleanupSrc.includes("staleCleanupInFlight"), true);
  assert.equal(cleanupSrc.includes("orphanCleanupInFlight"), true);
  assert.equal(reminderSrc.includes("take: 200"), true);
  assert.equal(reminderSrc.includes("take: 500"), true);
  assert.equal(reminderSrc.includes("take: 5000"), true);
  assert.equal(pushSrc.includes("envConfig.EXPO_ACCESS_TOKEN"), true);
  assert.equal(pushSrc.includes("sendChunkWithTimeout"), true);
});

test("B2-7: password max length, qualification sorting, and cross-repo SHARED_CONTRACT sync hold", () => {
  const longPassword = `Aa1!${"x".repeat(MAX_PASSWORD_LENGTH)}`;
  const res = validatePassword(longPassword);
  assert.equal(res.isValid, false);
  assert.ok(res.error?.includes("128"));

  const sorted = sortQualifications(
    [
      { degree: "B.Sc. in CSE", year: 2018 },
      { degree: "Ph.D. in CS", year: "2024" },
      { degree: "M.Sc. in CSE", year: 2020 },
    ],
    (item) => item.degree,
    (item) => item.year,
  );
  assert.deepEqual(
    sorted.map((s) => s.degree),
    ["Ph.D. in CS", "M.Sc. in CSE", "B.Sc. in CSE"],
  );

  const apiRoot = path.resolve(import.meta.dirname, "..");
  const apiContract = fs.readFileSync(
    path.join(apiRoot, ".agent/SHARED_CONTRACT.md"),
    "utf8",
  );
  const mobileContract = fs.readFileSync(
    path.resolve(apiRoot, "../smuct-unicompanion-moblie/.agent/SHARED_CONTRACT.md"),
    "utf8",
  );
  const h1 = crypto.createHash("sha256").update(apiContract).digest("hex");
  const h2 = crypto.createHash("sha256").update(mobileContract).digest("hex");
  assert.equal(h1, h2);
  assert.equal(apiContract.includes("`authLimiter` (`600` req / 15 min per IP)"), true);
});
