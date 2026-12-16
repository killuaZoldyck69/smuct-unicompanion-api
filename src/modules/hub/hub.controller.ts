import { Request, Response } from "express";
import { catchAsync } from "../../utils/catchAsync";
import { MY_HUBS_VIEWS, type MyHubsView } from "./hub.schema";
import * as hubService from "./hub.service";

export const createHub = catchAsync(async (req: Request, res: Response) => {
  const hub = await hubService.createHubService(req.user.id, req.body);
  res
    .status(201)
    .json({ success: true, message: "Hub created successfully", data: hub });
});

export const getAvailableTeachers = catchAsync(
  async (req: Request, res: Response) => {
    const result = await hubService.getAvailableTeachersService(req.query);
    res.setHeader("Cache-Control", "private, no-cache");
    res.status(200).json({
      success: true,
      data: result.teachers,
      meta: result.meta,
    });
  },
);

export const joinHub = catchAsync(async (req: Request, res: Response) => {
  const member = await hubService.joinHubService(
    req.user.id,
    req.body.joinCode,
  );
  res
    .status(200)
    .json({ success: true, message: "Joined hub successfully", data: member });
});

export const getMyHubs = catchAsync(async (req: Request, res: Response) => {
  const rawView = req.query.view;
  const view: MyHubsView =
    typeof rawView === "string" &&
    (MY_HUBS_VIEWS as readonly string[]).includes(rawView)
      ? (rawView as MyHubsView)
      : "default";
  const hubs = await hubService.getMyHubsService(req.user.id, view);
  res.setHeader("Cache-Control", "private, no-cache");
  res.status(200).json({ success: true, data: hubs });
});

export const getHubDetails = catchAsync(async (req: Request, res: Response) => {
  const hub = await hubService.getHubDetailsService(
    req.user.id,
    req.params.id as string,
  );
  res.setHeader("Cache-Control", "private, no-store");
  res.status(200).json({ success: true, data: hub });
});

export const updateHub = catchAsync(async (req: Request, res: Response) => {
  const updatedHub = await hubService.updateHubService(
    req.user.id,
    req.params.id as string,
    req.body,
  );

  res.status(200).json({
    success: true,
    message: "Hub updated successfully",
    data: updatedHub,
  });
});

export const archiveHub = catchAsync(async (req: Request, res: Response) => {
  const hub = await hubService.archiveHubService(
    req.user.id,
    req.params.id as string,
    req.body.isArchived,
  );
  res
    .status(200)
    .json({ success: true, message: "Hub archive status updated", data: hub });
});

export const deleteHub = catchAsync(async (req: Request, res: Response) => {
  await hubService.deleteHubService(req.user.id, req.params.id as string);

  res.status(200).json({
    success: true,
    message: "Course Hub and all associated data deleted successfully.",
  });
});

export const toggleLiveClass = catchAsync(
  async (req: Request, res: Response) => {
    const hub = await hubService.toggleLiveClassService(
      req.user.id,
      req.params.id as string,
      req.body.isClassLive,
      req.body.meetUrl,
    );
    res.status(200).json({
      success: true,
      message: req.body.isClassLive
        ? "Class is now live"
        : "Live class ended",
      data: hub,
    });
  },
);

export const createClassNotice = catchAsync(
  async (req: Request, res: Response) => {
    const notice = await hubService.createClassNoticeService(
      req.user.id,
      req.params.id as string,
      req.body,
    );
    res.status(201).json({
      success: true,
      message: "Class notice published successfully.",
      data: notice,
    });
  },
);

export const deleteClassNotice = catchAsync(
  async (req: Request, res: Response) => {
    await hubService.deleteClassNoticeService(
      req.user.id,
      req.params.id as string,
      req.params.noticeId as string,
    );
    res.status(200).json({
      success: true,
      message: "Class notice removed successfully.",
    });
  },
);
