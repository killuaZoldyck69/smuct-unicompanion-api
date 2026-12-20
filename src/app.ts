import crypto from "node:crypto";
import express, { Application, NextFunction, Request, Response } from "express";
import cors from "cors";
import helmet from "helmet";
import { toNodeHandler } from "better-auth/node";
import { auth } from "./lib/auth";
import { studentRoutes } from "./modules/student/student.routes";
import { globalErrorHandler } from "./middleware/globalErrorHandler";
import { teacherRoutes } from "./modules/teacher/teacher.routes";
import { calendarRoutes } from "./modules/calendar/calendar.routes";
import { busRoutes } from "./modules/bus/bus.routes";
import { noticeRoutes } from "./modules/notice/notice.routes";
import { eventRoutes } from "./modules/event/event.routes";
import { userRoutes } from "./modules/user/user.routes";
import { forumRoutes } from "./modules/forum/forum.routes";
import { bloodRoutes } from "./modules/blood/blood.routes";
import { directoryRoutes } from "./modules/directory/directory.routes";
import { complaintRoutes } from "./modules/complaint/complaint.routes";
import { alumniRoutes } from "./modules/alumni/alumni.routes";
import { fieldRoutes } from "./modules/field/field.routes";
import { hubRoutes } from "./modules/hub/hub.routes";
import { uploadRoutes } from "./modules/upload/upload.routes";
import { lostFoundRoutes } from "./modules/lost-found/lost-found.routes";
import { marketplaceRoutes } from "./modules/marketplace/marketplace.routes";
import { memeRoutes } from "./modules/meme/meme.routes";
import { adminRoutes } from "./modules/admin/admin.routes";
import { notificationRoutes } from "./modules/notification/notification.routes";
import { googleDriveRoutes } from "./modules/google-drive/google-drive.routes";
import { publicPagesRoutes } from "./modules/public-pages/public-pages.routes";

import {
  envConfig,
  isOriginAllowed,
  parseAllowedOrigins,
  resolveTrustProxyHops,
} from "./config/env";
import { prisma } from "./lib/prisma";
import { AppError } from "./utils/AppError";
import { runAcademicReminderPassLocked } from "./services/academic-reminder.service";
import { requireAuth } from "./middleware/auth.middleware";
import { authBodySizeGuard } from "./middleware/auth-body-limit.middleware";
import {
  globalLimiter,
  authLimiter,
  authActionLimiter,
  otpEmailLimiter,
  changePasswordLimiter,
  rateLimit,
  resolveClientIp,
} from "./middleware/rateLimit.middleware";

export const cronRemindersLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 30,
  keyGenerator: (req) => `cron-reminders:ip:${resolveClientIp(req)}`,
  message: {
    success: false,
    message: "Too many reminder cron requests.",
  },
});

function timingSafeSecretEqual(provided: string, expected: string): boolean {
  const providedHash = crypto.createHash("sha256").update(provided).digest();
  const expectedHash = crypto.createHash("sha256").update(expected).digest();
  return crypto.timingSafeEqual(providedHash, expectedHash);
}

export const createAcademicReminderCronHandler = (
  runPass: () => Promise<{ ran: boolean; skipped: boolean }>,
  getSecret: () => string | undefined,
) => {
  return async (req: Request, res: Response): Promise<void> => {
    res.setHeader("Cache-Control", "no-store");
    const secret = getSecret();
    if (!secret) {
      res.status(503).json({
        success: false,
        message: "Cron secret not configured.",
      });
      return;
    }

    const authHeader =
      typeof req.headers.authorization === "string"
        ? req.headers.authorization
        : "";
    const bearerToken = authHeader.startsWith("Bearer ")
      ? authHeader.slice(7).trim()
      : "";
    const headerSecret =
      typeof req.headers["x-cron-secret"] === "string"
        ? req.headers["x-cron-secret"].trim()
        : "";
    const provided = bearerToken || headerSecret;

    if (!provided || !timingSafeSecretEqual(provided, secret)) {
      res.status(401).json({
        success: false,
        message: "Unauthorized cron trigger.",
      });
      return;
    }

    const result = await runPass();
    res.status(200).json({
      success: true,
      ...result,
    });
  };
};

export const createReadinessHandler = (
  checkDb: () => Promise<unknown>,
  timeoutMs: number = 3000,
) => {
  return async (_req: Request, res: Response): Promise<void> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        checkDb(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error("Readiness check timed out")),
            timeoutMs,
          );
        }),
      ]);
      res.setHeader("Cache-Control", "no-store");
      res.status(200).json({
        status: "ok",
        db: "connected",
        timestamp: new Date().toISOString(),
      });
    } catch (error) {
      console.error(
        "[Health Readiness Error]:",
        error instanceof Error ? error.message : "Database readiness check failed",
      );
      res.setHeader("Cache-Control", "no-store");
      res.status(503).json({
        status: "degraded",
        db: "unavailable",
        timestamp: new Date().toISOString(),
      });
    } finally {
      if (timer) clearTimeout(timer);
    }
  };
};

const app: Application = express();

app.disable("x-powered-by");

// Trust upstream reverse proxies (Cloudflare + Render = 2 hops on Render, 1 hop locally)
// so req.ip resolves the real client IP instead of colliding on shared Cloudflare edge IPs.
app.set("trust proxy", resolveTrustProxyHops(envConfig.TRUST_PROXY_HOPS));

// Apply baseline security headers globally while preserving route-specific HTML CSP on public/OAuth pages
app.use(
  helmet({
    contentSecurityPolicy: false,
    frameguard: { action: "deny" },
    referrerPolicy: { policy: "no-referrer" },
    crossOriginResourcePolicy: { policy: "cross-origin" },
  }),
);

// Parse and construct the CORS allowed origins whitelist
const allowedOrigins = parseAllowedOrigins(
  envConfig.FRONTEND_URL,
  envConfig.TRUSTED_ORIGINS,
);

app.use(
  cors({
    origin: function (origin, callback) {
      return callback(null, isOriginAllowed(origin, allowedOrigins));
    },
    credentials: true,
    methods: ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    exposedHeaders: ["set-auth-token"],
  }),
);

// Apply Targeted Rate Limiters
// 1. OTP Email Dispatch Limiter (Campus-NAT-safe IP shield + per-email 3/15m limit in authBeforeHook)
app.use(
  [
    "/api/auth/email-otp/send-verification-otp",
    "/api/auth/email-otp/request-password-reset",
    "/api/auth/forget-password/email-otp",
    "/api/auth/forget-password",
  ],
  otpEmailLimiter,
);

// 2. Auth Actions Limiter for Login, Register, Verify OTP, Reset Password & Change Password
// (Note: /api/students/onboard is rate-limited per authenticated user by onboardLimiter in student.routes.ts)
app.use(
  [
    "/api/auth/sign-in/email",
    "/api/auth/sign-up/email",
    "/api/auth/email-otp/verify-email",
    "/api/auth/email-otp/reset-password",
    "/api/auth/email-otp/check-verification-otp",
    "/api/auth/sign-in/email-otp",
    "/api/auth/change-password",
  ],
  authActionLimiter,
);

// 3. Baseline Limiter for General Auth Routes (sessions, tokens, sign-out)
app.use("/api/auth", authLimiter);

// 4. Verified session + per-user brute-force guard for password change before Better Auth handler
app.post("/api/auth/change-password", requireAuth, changePasswordLimiter);

// 5. Global API Rate Limiter
app.use("/api", globalLimiter);

app.all("/api/auth/{*any}", authBodySizeGuard, toNodeHandler(auth));

app.use(express.json({ limit: "1mb" }));
app.use(express.urlencoded({ extended: true, limit: "1mb" }));

app.get("/health", (_req: Request, res: Response) => {
  res.setHeader("Cache-Control", "no-store");
  res.status(200).json({
    status: "ok",
    message: "SMUCT UniCompanion Engine is online",
    timestamp: new Date().toISOString(),
  });
});

app.use("/", publicPagesRoutes);

app.get(
  "/health/ready",
  createReadinessHandler(() => prisma.$queryRaw`SELECT 1`),
);

app.post(
  "/api/internal/cron/reminders",
  cronRemindersLimiter,
  createAcademicReminderCronHandler(
    runAcademicReminderPassLocked,
    () => envConfig.CRON_SECRET,
  ),
);

app.use("/api/students", studentRoutes);
app.use("/api/teachers", teacherRoutes);
app.use("/api/calendars", calendarRoutes);
app.use("/api/buses", busRoutes);
app.use("/api/notices", noticeRoutes);
app.use("/api/users", userRoutes);
app.use("/api/notifications", notificationRoutes);
app.use("/api/events", eventRoutes);
app.use("/api/forum", forumRoutes);
app.use("/api/blood", bloodRoutes);
app.use("/api/directory", directoryRoutes);
app.use("/api/complaints", complaintRoutes);
app.use("/api/alumni", alumniRoutes);
app.use("/api/field", fieldRoutes);
app.use("/api/admin", adminRoutes);

// 2. MOUNT THE HUB ROUTES
app.use("/api/hubs", hubRoutes);
app.use("/api/google-drive", googleDriveRoutes);

// 3. MOUNT UPLOAD ROUTES
app.use("/api/upload", uploadRoutes);

// 4. MOUNT CAMPUS HUB COMMUNITY ROUTES
app.use("/api/lost-found", lostFoundRoutes);
app.use("/api/marketplace", marketplaceRoutes);
app.use("/api/memes", memeRoutes);

// Catch-all 404 handler so unmatched endpoints return consistent JSON
app.use((_req: Request, _res: Response, next: NextFunction) => {
  next(new AppError("Route not found.", 404));
});

// Global Error Handler
app.use(globalErrorHandler);

export default app;
