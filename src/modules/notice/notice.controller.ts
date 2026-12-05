import { Request, Response } from "express";
import { AppError } from "../../utils/AppError";
import { catchAsync } from "../../utils/catchAsync";
import * as noticeService from "./notice.service";
import { GetNoticesQuery } from "./notice.schema";

export const createNotice = catchAsync(async (req: Request, res: Response) => {
  if (!req.user?.id) {
    throw new AppError("Unauthorized.", 401);
  }

  const newNotice = await noticeService.createNoticeService(
    req.body,
    req.user.id,
  );

  res.status(201).json({
    success: true,
    message: "Notice created successfully.",
    data: newNotice,
  });
});

export const getNotices = catchAsync(async (req: Request, res: Response) => {
  const query = req.query as unknown as GetNoticesQuery;
  const result = await noticeService.getAllNoticesService(query);

  res.setHeader("Cache-Control", "private, no-cache");
  res.status(200).json({
    success: true,
    message: "Notices retrieved successfully.",
    data: result.items,
    pagination: result.pagination,
  });
});

export const getNoticeById = catchAsync(async (req: Request, res: Response) => {
  const id = req.params.id as string;
  const notice = await noticeService.getNoticeByIdService(id);

  res.setHeader("Cache-Control", "private, no-cache");
  res.status(200).json({
    success: true,
    message: "Notice retrieved successfully.",
    data: notice,
  });
});

export const updateNotice = catchAsync(async (req: Request, res: Response) => {
  const id = req.params.id as string;
  const updatedNotice = await noticeService.updateNoticeService(id, req.body);

  res.status(200).json({
    success: true,
    message: "Notice updated successfully.",
    data: updatedNotice,
  });
});

export const deleteNotice = catchAsync(async (req: Request, res: Response) => {
  const id = req.params.id as string;

  await noticeService.deleteNoticeService(id);

  res.status(200).json({
    success: true,
    message: "Notice deleted successfully.",
  });
});
