import { Router } from "express";
import { requireAuth } from "../../middleware/auth.middleware";
import { requireAdmin } from "../../middleware/role.middleware";
import {
  createUserKeyGenerator,
  rateLimit,
} from "../../middleware/rateLimit.middleware";
import { validateRequest } from "../../middleware/validateRequest";
import {
  createNoticeSchema,
  updateNoticeSchema,
  getNoticesQuerySchema,
  noticeIdParamSchema,
} from "./notice.schema";
import {
  createNotice,
  updateNotice,
  getNotices,
  getNoticeById,
  deleteNotice,
} from "./notice.controller";

export const noticeReadLimiter = rateLimit({
  windowMs: 5 * 60 * 1000,
  limit: 120,
  keyGenerator: createUserKeyGenerator("notice-read"),
  message: {
    success: false,
    message: "Too many notice requests. Please try again in a few minutes.",
  },
});

export const noticeWriteLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 20,
  keyGenerator: createUserKeyGenerator("notice-write"),
  message: {
    success: false,
    message: "Too many notice management requests. Please try again later.",
  },
});

const router = Router();

// POST /api/notices - Create Notice (Admin Only)
router.post(
  "/",
  requireAuth,
  requireAdmin,
  noticeWriteLimiter,
  validateRequest(createNoticeSchema),
  createNotice,
);

// GET /api/notices - Get All Notices with Pagination & Search (All Authenticated Users)
router.get(
  "/",
  requireAuth,
  noticeReadLimiter,
  validateRequest(getNoticesQuerySchema),
  getNotices,
);

// GET /api/notices/:id - Get Notice Details (All Authenticated Users)
router.get(
  "/:id",
  requireAuth,
  noticeReadLimiter,
  validateRequest(noticeIdParamSchema),
  getNoticeById,
);

// PATCH /api/notices/:id - Update Notice (Admin Only)
router.patch(
  "/:id",
  requireAuth,
  requireAdmin,
  noticeWriteLimiter,
  validateRequest(updateNoticeSchema),
  updateNotice,
);

// DELETE /api/notices/:id - Delete Notice (Admin Only)
router.delete(
  "/:id",
  requireAuth,
  requireAdmin,
  noticeWriteLimiter,
  validateRequest(noticeIdParamSchema),
  deleteNotice,
);

export const noticeRoutes = router;

