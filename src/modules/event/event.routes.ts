import { Router } from "express";
import { requireAuth } from "../../middleware/auth.middleware";
import { requireAdmin } from "../../middleware/role.middleware";
import {
  createUserKeyGenerator,
  rateLimit,
} from "../../middleware/rateLimit.middleware";
import { validateRequest } from "../../middleware/validateRequest";
import {
  createEventSchema,
  updateEventSchema,
  getEventsQuerySchema,
  eventIdParamSchema,
} from "./event.schema";
import {
  createEvent,
  updateEvent,
  getEvents,
  getEventById,
  toggleInterested,
  deleteEvent,
} from "./event.controller";

export const eventReadLimiter = rateLimit({
  windowMs: 5 * 60 * 1000,
  limit: 120,
  keyGenerator: createUserKeyGenerator("event-read"),
  message: {
    success: false,
    message: "Too many event requests. Please try again in a few minutes.",
  },
});

export const eventInterestLimiter = rateLimit({
  windowMs: 5 * 60 * 1000,
  limit: 30,
  keyGenerator: createUserKeyGenerator("event-interest"),
  message: {
    success: false,
    message: "Too many RSVP updates. Please try again in a few minutes.",
  },
});

export const eventWriteLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 20,
  keyGenerator: createUserKeyGenerator("event-write"),
  message: {
    success: false,
    message: "Too many event management requests. Please try again later.",
  },
});

const router = Router();

// POST /api/events - Create Event (Admin Only)
router.post(
  "/",
  requireAuth,
  requireAdmin,
  eventWriteLimiter,
  validateRequest(createEventSchema),
  createEvent,
);

// GET /api/events - Get Events (All Authenticated Users) with pagination, filter, search
router.get(
  "/",
  requireAuth,
  eventReadLimiter,
  validateRequest(getEventsQuerySchema),
  getEvents,
);

// POST /api/events/:id/interested - Toggle Interested Status (All Authenticated Users)
router.post(
  "/:id/interested",
  requireAuth,
  eventInterestLimiter,
  validateRequest(eventIdParamSchema),
  toggleInterested,
);

// GET /api/events/:id - Get Event by ID (All Authenticated Users)
router.get(
  "/:id",
  requireAuth,
  eventReadLimiter,
  validateRequest(eventIdParamSchema),
  getEventById,
);

// PATCH /api/events/:id - Update Event (Admin Only)
router.patch(
  "/:id",
  requireAuth,
  requireAdmin,
  eventWriteLimiter,
  validateRequest(updateEventSchema),
  updateEvent,
);

// DELETE /api/events/:id - Delete Event (Admin Only)
router.delete(
  "/:id",
  requireAuth,
  requireAdmin,
  eventWriteLimiter,
  validateRequest(eventIdParamSchema),
  deleteEvent,
);

export const eventRoutes = router;
