import { Router } from "express";
import { requireAuth } from "../../middleware/auth.middleware";
import {
  createUserKeyGenerator,
  rateLimit,
} from "../../middleware/rateLimit.middleware";
import { requireAdmin } from "../../middleware/role.middleware";
import { validateRequest } from "../../middleware/validateRequest";
import {
  alumniIdParamSchema,
  bulkCreateAlumniSchema,
  createAlumniSchema,
  getAlumniQuerySchema,
  updateAlumniSchema,
} from "./alumni.schema";
import {
  bulkCreateAlumni,
  createAlumni,
  deleteAlumni,
  getAllAlumni,
  getAlumniById,
  getAlumniDepartments,
  updateAlumni,
} from "./alumni.controller";

export const alumniReadLimiter = rateLimit({
  windowMs: 5 * 60 * 1000,
  limit: 120,
  keyGenerator: createUserKeyGenerator("alumni-read"),
  message: {
    success: false,
    message: "Too many alumni directory requests. Please try again shortly.",
  },
});

export const alumniWriteLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 30,
  keyGenerator: createUserKeyGenerator("alumni-write"),
  message: {
    success: false,
    message:
      "Too many alumni profile modification requests. Please try again shortly.",
  },
});

export const alumniBulkLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 10,
  keyGenerator: createUserKeyGenerator("alumni-bulk"),
  message: {
    success: false,
    message: "Too many bulk alumni import requests. Please try again later.",
  },
});

const router = Router();

router.get(
  "/departments",
  requireAuth,
  alumniReadLimiter,
  getAlumniDepartments,
);

router.get(
  "/",
  requireAuth,
  alumniReadLimiter,
  validateRequest(getAlumniQuerySchema),
  getAllAlumni,
);

router.get(
  "/:id",
  requireAuth,
  alumniReadLimiter,
  validateRequest(alumniIdParamSchema),
  getAlumniById,
);

router.post(
  "/",
  requireAuth,
  requireAdmin,
  alumniWriteLimiter,
  validateRequest(createAlumniSchema),
  createAlumni,
);

router.post(
  "/bulk",
  requireAuth,
  requireAdmin,
  alumniBulkLimiter,
  validateRequest(bulkCreateAlumniSchema),
  bulkCreateAlumni,
);

router.patch(
  "/:id",
  requireAuth,
  requireAdmin,
  alumniWriteLimiter,
  validateRequest(updateAlumniSchema),
  updateAlumni,
);

router.delete(
  "/:id",
  requireAuth,
  requireAdmin,
  alumniWriteLimiter,
  validateRequest(alumniIdParamSchema),
  deleteAlumni,
);

export const alumniRoutes = router;
