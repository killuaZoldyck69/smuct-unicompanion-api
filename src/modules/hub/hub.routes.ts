import { Router } from "express";
import { requireAuth } from "../../middleware/auth.middleware";
import {
  createUserKeyGenerator,
  rateLimit,
} from "../../middleware/rateLimit.middleware";
import { validateRequest } from "../../middleware/validateRequest";
import {
  createHubSchema,
  joinHubSchema,
  archiveHubSchema,
  hubIdParamSchema,
  updateHubSchema,
  toggleLiveClassSchema,
  getMyHubsQuerySchema,
  getAvailableTeachersQuerySchema,
  createClassNoticeSchema,
  deleteClassNoticeSchema,
} from "./hub.schema";
import {
  createHub,
  joinHub,
  getMyHubs,
  getHubDetails,
  archiveHub,
  getAvailableTeachers,
  updateHub,
  deleteHub,
  toggleLiveClass,
  createClassNotice,
  deleteClassNotice,
} from "./hub.controller";

import { memberRoutes } from "./members/members.routes";
import { resourceRoutes } from "../hub/resources/resources.routes";
import { contentRoutes } from "../hub/content/content.routes";
import { assessmentRoutes } from "./assessments/assessments.routes";
import { reviewRoutes } from "./reviews/reviews.routes";

const router = Router();

export const hubWriteLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 30,
  keyGenerator: createUserKeyGenerator("hub-write"),
  message: {
    success: false,
    message:
      "Too many course hub updates. Please wait a few minutes before trying again.",
  },
});

export const hubJoinLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 15,
  keyGenerator: createUserKeyGenerator("hub-join"),
  message: {
    success: false,
    message:
      "Too many join attempts. Please wait a few minutes before trying again.",
  },
});

export const classNoticeWriteLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 20,
  keyGenerator: createUserKeyGenerator("hub-class-notice"),
  message: {
    success: false,
    message:
      "Too many class notice updates. Please wait a few minutes before trying again.",
  },
});

export const hubTeachersReadLimiter = rateLimit({
  windowMs: 5 * 60 * 1000,
  limit: 60,
  keyGenerator: createUserKeyGenerator("hub-teachers"),
  message: {
    success: false,
    message:
      "Too many faculty directory searches. Please wait a moment and try again.",
  },
});

// --- Core Hub Routes ---
router.post(
  "/",
  requireAuth,
  hubWriteLimiter,
  validateRequest(createHubSchema),
  createHub,
);
router.post(
  "/join",
  requireAuth,
  hubJoinLimiter,
  validateRequest(joinHubSchema),
  joinHub,
);
router.get(
  "/teachers",
  requireAuth,
  hubTeachersReadLimiter,
  validateRequest(getAvailableTeachersQuerySchema),
  getAvailableTeachers,
);
router.get(
  "/my",
  requireAuth,
  validateRequest(getMyHubsQuerySchema),
  getMyHubs,
);
router.get(
  "/:id",
  requireAuth,
  validateRequest(hubIdParamSchema),
  getHubDetails,
);

router.patch(
  "/:id",
  requireAuth,
  hubWriteLimiter,
  validateRequest(updateHubSchema),
  updateHub,
);
router.patch(
  "/:id/live-class",
  requireAuth,
  hubWriteLimiter,
  validateRequest(toggleLiveClassSchema),
  toggleLiveClass,
);
router.delete(
  "/:id",
  requireAuth,
  hubWriteLimiter,
  validateRequest(hubIdParamSchema),
  deleteHub,
);

router.patch(
  "/:id/archive",
  requireAuth,
  hubWriteLimiter,
  validateRequest(archiveHubSchema),
  archiveHub,
);

// --- Class Routine Notices & Alerts ---
router.post(
  "/:id/class-notices",
  requireAuth,
  classNoticeWriteLimiter,
  validateRequest(createClassNoticeSchema),
  createClassNotice,
);
router.delete(
  "/:id/class-notices/:noticeId",
  requireAuth,
  classNoticeWriteLimiter,
  validateRequest(deleteClassNoticeSchema),
  deleteClassNotice,
);

// Mount the Sub-Routes directly onto the Hub Router
router.use("/", memberRoutes);
router.use("/", resourceRoutes);
router.use("/", contentRoutes);
router.use("/", assessmentRoutes);
router.use("/", reviewRoutes);

export const hubRoutes = router;
