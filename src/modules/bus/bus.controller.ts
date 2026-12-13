import { Request, Response } from "express";
import { catchAsync } from "../../utils/catchAsync";
import { GetBusRoutesQuery } from "./bus.schema";
import * as busService from "./bus.service";

export const createBusRoute = catchAsync(
  async (req: Request, res: Response) => {
    const newBusRoute = await busService.createBusRouteService(req.body);

    res.setHeader("Cache-Control", "no-store");
    res.status(201).json({
      success: true,
      message: "Bus route created successfully.",
      data: newBusRoute,
    });
  },
);

export const getBusRoutes = catchAsync(async (req: Request, res: Response) => {
  const busRoutes = await busService.getAllBusRoutesService(
    req.query as Partial<GetBusRoutesQuery>,
    req.user?.role,
  );

  res.setHeader("Cache-Control", "private, no-cache");
  res.status(200).json({
    success: true,
    message: "Bus routes retrieved successfully.",
    data: busRoutes,
  });
});

export const getBusRouteById = catchAsync(
  async (req: Request, res: Response) => {
    const busRoute = await busService.getBusRouteByIdService(
      req.params.id as string,
      req.user?.role,
    );

    res.setHeader("Cache-Control", "private, no-cache");
    res.status(200).json({
      success: true,
      message: "Bus route retrieved successfully.",
      data: busRoute,
    });
  },
);

export const updateBusRoute = catchAsync(
  async (req: Request, res: Response) => {
    const updatedBusRoute = await busService.updateBusRouteService(
      req.params.id as string,
      req.body,
    );

    res.setHeader("Cache-Control", "no-store");
    res.status(200).json({
      success: true,
      message: "Bus route updated successfully.",
      data: updatedBusRoute,
    });
  },
);

export const deleteBusRoute = catchAsync(
  async (req: Request, res: Response) => {
    await busService.deleteBusRouteService(req.params.id as string);

    res.setHeader("Cache-Control", "no-store");
    res.status(200).json({
      success: true,
      message: "Bus route deleted successfully.",
    });
  },
);
