import { NextFunction, Request, Response, Router } from "express";
import { requireAuth } from "../../middleware/auth.middleware";
import {
  createUserKeyGenerator,
  rateLimit,
} from "../../middleware/rateLimit.middleware";
import { validateRequest } from "../../middleware/validateRequest";
import {
  getNotifications,
  getUnreadCount,
  markAllNotificationsRead,
  markNotificationRead,
  registerPushToken,
  unregisterPushToken,
} from "./notification.controller";
import {
  getNotificationsQuerySchema,
  markNotificationReadSchema,
  registerPushTokenSchema,
  unregisterPushTokenSchema,
} from "./notification.schema";

const router = Router();

export const setNotificationNoStoreHeaders = (
  _req: Request,
  res: Response,
  next: NextFunction,
): void => {
  res.setHeader("Cache-Control", "private, no-store");
  res.setHeader("Pragma", "no-cache");
  next();
};

export const notificationMutationLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 60,
  keyGenerator: createUserKeyGenerator("notif-mutation"),
  message: {
    success: false,
    message: "Too many notification updates. Please try again later.",
  },
});

export const pushTokenMutationLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 30,
  keyGenerator: createUserKeyGenerator("push-token"),
  message: {
    success: false,
    message: "Too many push token updates. Please try again later.",
  },
});

router.use(setNotificationNoStoreHeaders);
router.use(requireAuth);

router.get("/", validateRequest(getNotificationsQuerySchema), getNotifications);
router.get("/unread-count", getUnreadCount);
router.patch("/read-all", notificationMutationLimiter, markAllNotificationsRead);
router.patch(
  "/:id/read",
  notificationMutationLimiter,
  validateRequest(markNotificationReadSchema),
  markNotificationRead,
);
router.post(
  "/push-token",
  pushTokenMutationLimiter,
  validateRequest(registerPushTokenSchema),
  registerPushToken,
);
router.delete(
  "/push-token",
  pushTokenMutationLimiter,
  validateRequest(unregisterPushTokenSchema),
  unregisterPushToken,
);

export const notificationRoutes = router;
