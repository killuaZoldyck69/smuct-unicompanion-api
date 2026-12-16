import { Router } from "express";
import { requireAuth } from "../../middleware/auth.middleware";
import { requireAdmin } from "../../middleware/role.middleware";
import { validateRequest } from "../../middleware/validateRequest";
import {
  createUserKeyGenerator,
  rateLimit,
} from "../../middleware/rateLimit.middleware";
import {
  adminCourseHubsQuerySchema,
  adminForumReportsQuerySchema,
  adminResolveReportSchema,
  adminSystemDiagnosticsQuerySchema,
} from "./admin.schema";
import {
  getDashboardStats,
  getSystemDiagnostics,
  getAdminCourseHubs,
  getForumReportsQueue,
  resolveForumReport,
} from "./admin.controller";

const router = Router();

export const adminDiagnosticsLimiter = rateLimit({
  windowMs: 5 * 60 * 1000,
  limit: 30,
  keyGenerator: createUserKeyGenerator("admin-system-diagnostics"),
  message: {
    success: false,
    message:
      "Too many system diagnostics requests. Please wait a few minutes before refreshing.",
  },
});

export const adminCourseHubsLimiter = rateLimit({
  windowMs: 5 * 60 * 1000,
  limit: 60,
  keyGenerator: createUserKeyGenerator("admin-course-hubs"),
  message: {
    success: false,
    message:
      "Too many course hub directory requests. Please wait a moment and try again.",
  },
});

// GET /api/admin/dashboard-stats - Live aggregate dashboard metrics & activity feed (Admin Only)
router.get("/dashboard-stats", requireAuth, requireAdmin, getDashboardStats);

// GET /api/admin/system-diagnostics - Full infrastructure diagnostics (Postgres, Cloudinary, Brevo, Node)
router.get(
  "/system-diagnostics",
  requireAuth,
  requireAdmin,
  adminDiagnosticsLimiter,
  validateRequest(adminSystemDiagnosticsQuerySchema),
  getSystemDiagnostics,
);

// GET /api/admin/course-hubs - Paginated, searchable, filterable directory of all course hubs (Admin Only)
router.get(
  "/course-hubs",
  requireAuth,
  requireAdmin,
  adminCourseHubsLimiter,
  validateRequest(adminCourseHubsQuerySchema),
  getAdminCourseHubs,
);

// GET /api/admin/forum/reports - Paginated Forum UGC Moderation Queue (Admin Only)
router.get(
  "/forum/reports",
  requireAuth,
  requireAdmin,
  validateRequest(adminForumReportsQuerySchema),
  getForumReportsQueue,
);

// PATCH /api/admin/forum/reports/:reportId - Dismiss / Hide / Delete / Restrict Author (Admin Only)
router.patch(
  "/forum/reports/:reportId",
  requireAuth,
  requireAdmin,
  validateRequest(adminResolveReportSchema),
  resolveForumReport,
);

export const adminRoutes = router;
