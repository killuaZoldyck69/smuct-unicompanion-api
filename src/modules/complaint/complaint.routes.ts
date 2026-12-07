import { NextFunction, Request, Response, Router } from "express";
import { requireAuth } from "../../middleware/auth.middleware";
import {
  createUserKeyGenerator,
  rateLimit,
} from "../../middleware/rateLimit.middleware";
import { requireAdmin, requireRole } from "../../middleware/role.middleware";
import { validateRequest } from "../../middleware/validateRequest";
import {
  adminComplaintsQuerySchema,
  complaintIdParamSchema,
  createComplaintSchema,
  getMyComplaintsQuerySchema,
  updateComplaintSchema,
  updateComplaintStatusSchema,
} from "./complaint.schema";
import {
  createComplaint,
  deleteComplaint,
  getAdminComplaintStats,
  getAllComplaints,
  getComplaintById,
  getMyComplaints,
  getMyComplaintStats,
  updateComplaint,
  updateComplaintStatus,
} from "./complaint.controller";

export const setComplaintNoStoreHeaders = (
  _req: Request,
  res: Response,
  next: NextFunction,
): void => {
  res.setHeader("Cache-Control", "private, no-store");
  next();
};

export const complaintReadLimiter = rateLimit({
  windowMs: 5 * 60 * 1000,
  limit: 120,
  keyGenerator: createUserKeyGenerator("complaint-read"),
  message: {
    success: false,
    message: "Too many complaint lookup requests. Please try again shortly.",
  },
});

export const complaintCreateLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 10,
  keyGenerator: createUserKeyGenerator("complaint-create"),
  message: {
    success: false,
    message: "Too many complaint submissions. Please try again later.",
  },
});

export const complaintWriteLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 30,
  keyGenerator: createUserKeyGenerator("complaint-write"),
  message: {
    success: false,
    message: "Too many complaint modification requests. Please try again shortly.",
  },
});

const requireStudentOrTeacher = requireRole("STUDENT", "TEACHER");

const router = Router();
router.use(setComplaintNoStoreHeaders);

// Student/Teacher routes
router.post(
  "/",
  requireAuth,
  requireStudentOrTeacher,
  complaintCreateLimiter,
  validateRequest(createComplaintSchema),
  createComplaint,
);

router.get(
  "/my",
  requireAuth,
  requireStudentOrTeacher,
  complaintReadLimiter,
  validateRequest(getMyComplaintsQuerySchema),
  getMyComplaints,
);

router.get(
  "/my/stats",
  requireAuth,
  requireStudentOrTeacher,
  complaintReadLimiter,
  getMyComplaintStats,
);

// Admin-only endpoints (must come before generic /:id parameter)
router.get(
  "/admin/stats",
  requireAuth,
  requireAdmin,
  complaintReadLimiter,
  getAdminComplaintStats,
);

router.get(
  "/",
  requireAuth,
  requireAdmin,
  complaintReadLimiter,
  validateRequest(adminComplaintsQuerySchema),
  getAllComplaints,
);

router.patch(
  "/:id/status",
  requireAuth,
  requireAdmin,
  complaintWriteLimiter,
  validateRequest(updateComplaintStatusSchema),
  updateComplaintStatus,
);

// Individual complaint operations
router.get(
  "/:id",
  requireAuth,
  complaintReadLimiter,
  validateRequest(complaintIdParamSchema),
  getComplaintById,
);

router.patch(
  "/:id",
  requireAuth,
  requireStudentOrTeacher,
  complaintWriteLimiter,
  validateRequest(updateComplaintSchema),
  updateComplaint,
);

router.delete(
  "/:id",
  requireAuth,
  complaintWriteLimiter,
  validateRequest(complaintIdParamSchema),
  deleteComplaint,
);

export const complaintRoutes = router;
