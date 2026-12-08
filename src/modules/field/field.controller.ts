import { Request, Response } from "express";
import { AppError } from "../../utils/AppError";
import { catchAsync } from "../../utils/catchAsync";
import type {
  BookFieldPayload,
  GetAllBookingsQuery,
  GetMyBookingsQuery,
  GetScheduleQuery,
  UpdateBookingStatusPayload,
  UpdateFieldSettingsPayload,
} from "./field.schema";
import * as fieldService from "./field.service";

const requireAuthenticatedUserId = (req: Request): string => {
  const userId = req.user?.id;
  if (!userId) {
    throw new AppError("Authentication required.", 401);
  }
  return userId;
};

export const getFieldSettings = catchAsync(
  async (req: Request, res: Response) => {
    requireAuthenticatedUserId(req);
    const settings = await fieldService.getFieldSettingsService();
    res.status(200).json({ success: true, data: settings });
  },
);

export const updateFieldSettings = catchAsync(
  async (req: Request, res: Response) => {
    requireAuthenticatedUserId(req);
    const settings = await fieldService.updateFieldSettingsService(
      req.body as UpdateFieldSettingsPayload,
    );
    res
      .status(200)
      .json({ success: true, message: "Settings updated", data: settings });
  },
);

export const bookField = catchAsync(async (req: Request, res: Response) => {
  const userId = requireAuthenticatedUserId(req);
  const booking = await fieldService.bookFieldService(
    userId,
    req.body as BookFieldPayload,
  );
  res
    .status(201)
    .json({ success: true, message: "Booking requested", data: booking });
});

export const getMyBookings = catchAsync(async (req: Request, res: Response) => {
  const userId = requireAuthenticatedUserId(req);
  const query = req.query as unknown as GetMyBookingsQuery;

  const result = await fieldService.getMyBookingsService(userId, query);

  res.status(200).json({
    success: true,
    data: result.data,
    meta: result.meta,
  });
});

export const getAllBookings = catchAsync(
  async (req: Request, res: Response) => {
    requireAuthenticatedUserId(req);
    const query = req.query as unknown as GetAllBookingsQuery;

    const result = await fieldService.getAllBookingsService(query);

    res.status(200).json({
      success: true,
      data: result.data,
      meta: result.meta,
    });
  },
);

export const getApprovedSchedule = catchAsync(
  async (req: Request, res: Response) => {
    requireAuthenticatedUserId(req);
    const query = req.query as unknown as GetScheduleQuery;

    const schedule = await fieldService.getApprovedScheduleService(query);

    res.status(200).json({ success: true, data: schedule });
  },
);

export const updateBookingStatus = catchAsync(
  async (req: Request, res: Response) => {
    const actorId = requireAuthenticatedUserId(req);
    const id = req.params.id as string;
    const { status } = req.body as UpdateBookingStatusPayload;

    const booking = await fieldService.updateBookingStatusService(
      id,
      status,
      actorId,
    );
    res.status(200).json({
      success: true,
      message: "Booking status updated",
      data: booking,
    });
  },
);

export const deleteBooking = catchAsync(async (req: Request, res: Response) => {
  const userId = requireAuthenticatedUserId(req);
  const id = req.params.id as string;
  await fieldService.deleteBookingService(id, userId, req.user?.role);
  res.status(200).json({
    success: true,
    message: "Booking deleted successfully",
  });
});
