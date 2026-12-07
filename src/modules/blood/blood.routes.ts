import { NextFunction, Request, Response, Router } from "express";
import { requireAuth } from "../../middleware/auth.middleware";
import {
  createUserKeyGenerator,
  rateLimit,
} from "../../middleware/rateLimit.middleware";
import { validateRequest } from "../../middleware/validateRequest";
import {
  bloodPostIdParamSchema,
  createBloodPostSchema,
  createBloodReportSchema,
  getBloodFeedQuerySchema,
  respondBloodPostSchema,
} from "./blood.schema";
import {
  createBloodPost,
  deleteBloodPost,
  getBloodFeed,
  getBloodPostById,
  markBloodPostResolved,
  reportBloodPost,
  respondToBloodPost,
} from "./blood.controller";

export const setBloodNoStoreHeaders = (
  _req: Request,
  res: Response,
  next: NextFunction,
): void => {
  res.setHeader("Cache-Control", "private, no-store");
  next();
};

export const bloodReadLimiter = rateLimit({
  windowMs: 5 * 60 * 1000,
  limit: 120,
  keyGenerator: createUserKeyGenerator("blood-read"),
  message: {
    success: false,
    message: "Too many blood request lookups. Please try again shortly.",
  },
});

export const bloodCreateLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 5,
  keyGenerator: createUserKeyGenerator("blood-create"),
  message: {
    success: false,
    message:
      "Too many blood requests submitted. Please wait before posting another request.",
  },
});

export const bloodRespondLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 20,
  keyGenerator: createUserKeyGenerator("blood-respond"),
  message: {
    success: false,
    message: "Too many volunteer responses. Please try again shortly.",
  },
});

export const bloodWriteLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 30,
  keyGenerator: createUserKeyGenerator("blood-write"),
  message: {
    success: false,
    message: "Too many blood request modifications. Please try again shortly.",
  },
});

export const bloodReportLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 10,
  keyGenerator: createUserKeyGenerator("blood-report"),
  message: {
    success: false,
    message: "Too many reports submitted. Please try again later.",
  },
});

const router = Router();
router.use(setBloodNoStoreHeaders);

// POST /api/blood - Create a Blood Request
router.post(
  "/",
  requireAuth,
  bloodCreateLimiter,
  validateRequest(createBloodPostSchema),
  createBloodPost,
);

// GET /api/blood - Get All Blood Requests (Feed)
router.get(
  "/",
  requireAuth,
  bloodReadLimiter,
  validateRequest(getBloodFeedQuerySchema),
  getBloodFeed,
);

// GET /api/blood/:id - Get Single Blood Request Details
router.get(
  "/:id",
  requireAuth,
  bloodReadLimiter,
  validateRequest(bloodPostIdParamSchema),
  getBloodPostById,
);

// POST /api/blood/:id/respond - Volunteer/Respond to a Request
router.post(
  "/:id/respond",
  requireAuth,
  bloodRespondLimiter,
  validateRequest(respondBloodPostSchema),
  respondToBloodPost,
);

// POST /api/blood/:id/reports - Report a Blood Request for Moderator Review
router.post(
  "/:id/reports",
  requireAuth,
  bloodReportLimiter,
  validateRequest(createBloodReportSchema),
  reportBloodPost,
);

// PATCH /api/blood/:id/resolve - Mark Request as Fulfilled
router.patch(
  "/:id/resolve",
  requireAuth,
  bloodWriteLimiter,
  validateRequest(bloodPostIdParamSchema),
  markBloodPostResolved,
);

// DELETE /api/blood/:id - Delete Request
router.delete(
  "/:id",
  requireAuth,
  bloodWriteLimiter,
  validateRequest(bloodPostIdParamSchema),
  deleteBloodPost,
);

export const bloodRoutes = router;
