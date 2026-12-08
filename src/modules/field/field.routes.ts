import { NextFunction, Request, Response, Router } from "express";
import { requireAuth } from "../../middleware/auth.middleware";
import {
  createUserKeyGenerator,
  rateLimit,
} from "../../middleware/rateLimit.middleware";
import { requireAdmin, requireRole } from "../../middleware/role.middleware";
import { validateRequest } from "../../middleware/validateRequest";
import {
  bookField,
  deleteBooking,
  getAllBookings,
  getApprovedSchedule,
  getFieldSettings,
  getMyBookings,
  updateBookingStatus,
  updateFieldSettings,
} from "./field.controller";
import {
  bookFieldSchema,
  bookingIdParamSchema,
  getAllBookingsQuerySchema,
  getMyBookingsQuerySchema,
  getScheduleQuerySchema,
  updateBookingStatusSchema,
  updateFieldSettingsSchema,
} from "./field.schema";

export const setFieldNoStoreHeaders = (
  _req: Request,
  res: Response,
  next: NextFunction,
): void => {
  res.setHeader("Cache-Control", "private, no-store");
  next();
};

export const fieldReadLimiter = rateLimit({
  windowMs: 5 * 60 * 1000,
  limit: 120,
  keyGenerator: createUserKeyGenerator("field-read"),
  message: {
    success: false,
    message: "Too many field booking lookup requests. Please try again shortly.",
  },
});

export const fieldBookLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 10,
  keyGenerator: createUserKeyGenerator("field-book"),
  message: {
    success: false,
    message: "Too many field booking submissions. Please try again later.",
  },
});

export const fieldWriteLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 30,
  keyGenerator: createUserKeyGenerator("field-write"),
  message: {
    success: false,
    message: "Too many field booking update requests. Please try again shortly.",
  },
});

const requireStudentOrTeacher = requireRole("STUDENT", "TEACHER");

const router = Router();
router.use(setFieldNoStoreHeaders);

router.get("/settings", requireAuth, fieldReadLimiter, getFieldSettings);
router.patch(
  "/settings",
  requireAuth,
  requireAdmin,
  fieldWriteLimiter,
  validateRequest(updateFieldSettingsSchema),
  updateFieldSettings,
);

router.get(
  "/schedule",
  requireAuth,
  fieldReadLimiter,
  validateRequest(getScheduleQuerySchema),
  getApprovedSchedule,
);

router.post(
  "/book",
  requireAuth,
  requireStudentOrTeacher,
  fieldBookLimiter,
  validateRequest(bookFieldSchema),
  bookField,
);

router.get(
  "/my-bookings",
  requireAuth,
  requireStudentOrTeacher,
  fieldReadLimiter,
  validateRequest(getMyBookingsQuerySchema),
  getMyBookings,
);

router.delete(
  "/bookings/:id",
  requireAuth,
  fieldWriteLimiter,
  validateRequest(bookingIdParamSchema),
  deleteBooking,
);

router.get(
  "/bookings",
  requireAuth,
  requireAdmin,
  fieldReadLimiter,
  validateRequest(getAllBookingsQuerySchema),
  getAllBookings,
);

router.patch(
  "/bookings/:id/status",
  requireAuth,
  requireAdmin,
  fieldWriteLimiter,
  validateRequest(updateBookingStatusSchema),
  updateBookingStatus,
);

export const fieldRoutes = router;
