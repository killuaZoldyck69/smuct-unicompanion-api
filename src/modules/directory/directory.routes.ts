import { Router } from "express";
import { requireAuth } from "../../middleware/auth.middleware";
import {
  createUserKeyGenerator,
  rateLimit,
} from "../../middleware/rateLimit.middleware";
import { validateRequest } from "../../middleware/validateRequest";
import {
  getAllTeachers,
  getTeacherDepartments,
} from "./directory.controller";
import { getTeachersDirectoryQuerySchema } from "./directory.schema";

export const directoryReadLimiter = rateLimit({
  windowMs: 5 * 60 * 1000,
  limit: 60,
  keyGenerator: createUserKeyGenerator("directory-read"),
  message: {
    success: false,
    message: "Too many directory requests. Please try again in a few minutes.",
  },
});

const router = Router();

// GET /api/directory/teachers/departments - Get distinct departments
router.get(
  "/teachers/departments",
  requireAuth,
  directoryReadLimiter,
  getTeacherDepartments,
);

// GET /api/directory/teachers - Get all teachers with search, department filter, and pagination
router.get(
  "/teachers",
  requireAuth,
  directoryReadLimiter,
  validateRequest(getTeachersDirectoryQuerySchema),
  getAllTeachers,
);

export const directoryRoutes = router;
