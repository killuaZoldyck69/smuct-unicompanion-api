import { Request, Response } from "express";
import { AppError } from "../../utils/AppError";
import { catchAsync } from "../../utils/catchAsync";
import { GetEventsQuery } from "./event.schema";
import * as eventService from "./event.service";

const requireAuthenticatedUserId = (req: Request): string => {
  const userId = req.user?.id;
  if (!userId) {
    throw new AppError("Unauthorized. Please log in to continue.", 401);
  }
  return userId;
};

export const createEvent = catchAsync(async (req: Request, res: Response) => {
  const actorId = requireAuthenticatedUserId(req);
  const newEvent = await eventService.createEventService(req.body, actorId);

  res.status(201).json({
    success: true,
    message: "Campus event created successfully.",
    data: newEvent,
  });
});

export const getEvents = catchAsync(async (req: Request, res: Response) => {
  const currentUserId = requireAuthenticatedUserId(req);
  const query = req.query as unknown as GetEventsQuery;
  const events = await eventService.getAllEventsService(query, currentUserId);

  res.setHeader("Cache-Control", "private, no-cache");
  res.status(200).json({
    success: true,
    message: "Campus events retrieved successfully.",
    data: events,
  });
});

export const getEventById = catchAsync(async (req: Request, res: Response) => {
  const currentUserId = requireAuthenticatedUserId(req);
  const event = await eventService.getEventByIdService(
    String(req.params.id),
    currentUserId,
  );

  res.setHeader("Cache-Control", "private, no-cache");
  res.status(200).json({
    success: true,
    message: "Campus event retrieved successfully.",
    data: event,
  });
});

export const toggleInterested = catchAsync(
  async (req: Request, res: Response) => {
    const userId = requireAuthenticatedUserId(req);
    const eventId = String(req.params.id);
    const result = await eventService.toggleEventInterestedService(
      eventId,
      userId,
    );

    res.status(200).json({
      success: true,
      message: result.isInterested
        ? "Event marked as interested."
        : "Event removed from interested.",
      data: result,
    });
  },
);

export const updateEvent = catchAsync(async (req: Request, res: Response) => {
  const actorId = requireAuthenticatedUserId(req);
  const id = String(req.params.id);
  const updatedEvent = await eventService.updateEventService(
    id,
    req.body,
    actorId,
  );

  res.status(200).json({
    success: true,
    message: "Campus event updated successfully.",
    data: updatedEvent,
  });
});

export const deleteEvent = catchAsync(async (req: Request, res: Response) => {
  const actorId = requireAuthenticatedUserId(req);
  const id = String(req.params.id);

  await eventService.deleteEventService(id, actorId);

  res.status(200).json({
    success: true,
    message: "Campus event deleted successfully.",
  });
});
