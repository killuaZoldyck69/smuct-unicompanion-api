import { Request, Response } from "express";
import { AppError } from "../../utils/AppError";
import { catchAsync } from "../../utils/catchAsync";
import type {
  GetNotificationsQuery,
  RegisterPushTokenBody,
  UnregisterPushTokenBody,
} from "./notification.schema";
import * as notificationService from "./notification.service";

function requireUserId(req: Request): string {
  const userId = req.user?.id;
  if (!userId) {
    throw new AppError("Unauthorized. Please log in first.", 401);
  }
  return userId;
}

export const getNotifications = catchAsync(
  async (req: Request, res: Response) => {
    const userId = requireUserId(req);
    const { page, limit } = req.query as unknown as GetNotificationsQuery;
    const result = await notificationService.getNotifications(
      userId,
      page,
      limit,
    );
    res.status(200).json({
      success: true,
      data: result.items,
      pagination: result.pagination,
      unreadCount: result.unreadCount,
    });
  },
);

export const getUnreadCount = catchAsync(
  async (req: Request, res: Response) => {
    const userId = requireUserId(req);
    const unreadCount =
      await notificationService.getUnreadNotificationCount(userId);
    res.status(200).json({ success: true, data: { unreadCount } });
  },
);

export const markNotificationRead = catchAsync(
  async (req: Request, res: Response) => {
    const userId = requireUserId(req);
    const notification = await notificationService.markNotificationRead(
      userId,
      req.params.id as string,
    );
    if (!notification) {
      res
        .status(404)
        .json({ success: false, message: "Notification not found." });
      return;
    }
    res.status(200).json({ success: true, data: notification });
  },
);

export const markAllNotificationsRead = catchAsync(
  async (req: Request, res: Response) => {
    const userId = requireUserId(req);
    const updatedCount =
      await notificationService.markAllNotificationsRead(userId);
    res.status(200).json({ success: true, data: { updatedCount } });
  },
);

export const registerPushToken = catchAsync(
  async (req: Request, res: Response) => {
    const userId = requireUserId(req);
    const { token, platform } = req.body as RegisterPushTokenBody;
    const record = await notificationService.registerPushToken(
      userId,
      token,
      platform,
    );

    res.status(200).json({
      success: true,
      message: "Push token registered successfully.",
      data: record,
    });
  },
);

export const unregisterPushToken = catchAsync(
  async (req: Request, res: Response) => {
    const userId = requireUserId(req);
    const { token } = (req.body ?? {}) as UnregisterPushTokenBody;
    await notificationService.unregisterPushToken(userId, token);
    res.status(200).json({
      success: true,
      message: "Push token unregistered successfully.",
    });
  },
);
