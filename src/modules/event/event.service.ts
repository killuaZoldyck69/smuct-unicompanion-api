import { appCache } from "../../lib/cache";
import { AppError } from "../../utils/AppError";
import {
  createNotifications,
  createNotificationsForAllUsers,
} from "../notification/notification.service";
import {
  EVENT_CACHE_INVALIDATION_PATTERN,
  EVENT_INTEREST_LIST_INVALIDATION_PATTERN,
  EVENT_LIMITS,
  eventDetailCacheKey,
  getEventDhakaDayBounds,
  hasMaterialEventUpdate,
  isEventPastInDhaka,
  normalizeEventPagination,
  resolveEventListCacheKey,
  sanitizeEventPlainTextField,
  validateAndSanitizeEventDescription,
} from "./event.domain";
import * as eventRepository from "./event.repository";
import type {
  CampusEventBaseDto,
  CampusEventDto,
  PaginatedEventsBaseResult,
  PaginatedEventsResult,
} from "./event.repository";
import {
  CreateEventPayload,
  GetEventsQuery,
  UpdateEventPayload,
} from "./event.schema";

export const invalidateEventCaches = (): void => {
  appCache.delPattern(EVENT_CACHE_INVALIDATION_PATTERN);
};

export const invalidateEventInterestCaches = (eventId: string): void => {
  appCache.del(eventDetailCacheKey(eventId));
  appCache.delPattern(EVENT_INTEREST_LIST_INVALIDATION_PATTERN);
};

function sanitizeRequiredPlainField(
  value: string,
  fieldLabel: string,
  minLength: number,
  maxLength: number,
): string {
  const clean = sanitizeEventPlainTextField(value);
  if (clean.length < minLength) {
    throw new AppError(
      `${fieldLabel} must be at least ${minLength} characters.`,
      400,
    );
  }
  if (clean.length > maxLength) {
    throw new AppError(
      `${fieldLabel} must not exceed ${maxLength} characters.`,
      400,
    );
  }
  return clean;
}

function sanitizeOptionalPlainField(
  value: string | null | undefined,
  fieldLabel: string,
  maxLength: number,
): string | null {
  if (value === null || value === undefined) return null;
  const clean = sanitizeEventPlainTextField(value);
  if (!clean) return null;
  if (clean.length > maxLength) {
    throw new AppError(
      `${fieldLabel} must not exceed ${maxLength} characters.`,
      400,
    );
  }
  return clean;
}

export function sanitizeCreateEventPayload(
  data: CreateEventPayload,
): CreateEventPayload {
  const descriptionResult = validateAndSanitizeEventDescription(data.description);
  if (descriptionResult.error) {
    throw new AppError(descriptionResult.error, 400);
  }

  return {
    title: sanitizeRequiredPlainField(
      data.title,
      "Event title",
      EVENT_LIMITS.titleMin,
      EVENT_LIMITS.titleMax,
    ),
    category: data.category,
    description: descriptionResult.cleanHtml,
    location: sanitizeRequiredPlainField(
      data.location,
      "Event location",
      EVENT_LIMITS.locationMin,
      EVENT_LIMITS.locationMax,
    ),
    organizer: sanitizeOptionalPlainField(
      data.organizer,
      "Organizer name",
      EVENT_LIMITS.organizerMax,
    ),
    eventDate: data.eventDate,
    ...(data.idempotencyKey ? { idempotencyKey: data.idempotencyKey } : {}),
  };
}

export function sanitizeUpdateEventPayload(
  data: UpdateEventPayload,
): UpdateEventPayload {
  const sanitized: UpdateEventPayload = {};

  if (data.title !== undefined) {
    sanitized.title = sanitizeRequiredPlainField(
      data.title,
      "Event title",
      EVENT_LIMITS.titleMin,
      EVENT_LIMITS.titleMax,
    );
  }
  if (data.category !== undefined) {
    sanitized.category = data.category;
  }
  if (data.description !== undefined) {
    const descriptionResult = validateAndSanitizeEventDescription(
      data.description,
    );
    if (descriptionResult.error) {
      throw new AppError(descriptionResult.error, 400);
    }
    sanitized.description = descriptionResult.cleanHtml;
  }
  if (data.location !== undefined) {
    sanitized.location = sanitizeRequiredPlainField(
      data.location,
      "Event location",
      EVENT_LIMITS.locationMin,
      EVENT_LIMITS.locationMax,
    );
  }
  if (data.organizer !== undefined) {
    sanitized.organizer = sanitizeOptionalPlainField(
      data.organizer,
      "Organizer name",
      EVENT_LIMITS.organizerMax,
    );
  }
  if (data.eventDate !== undefined) {
    sanitized.eventDate = data.eventDate;
  }

  return sanitized;
}

const withInterestedFlag = (
  ev: CampusEventBaseDto,
  interestedIds: Set<string>,
): CampusEventDto => ({
  ...ev,
  isInterested: interestedIds.has(ev.id),
});

const hydrateListWithUserInterest = async (
  base: PaginatedEventsBaseResult,
  currentUserId?: string,
): Promise<PaginatedEventsResult> => {
  const candidateIds = new Set<string>();
  for (const item of base.items) {
    if (item.interestedCount > 0) {
      candidateIds.add(item.id);
    }
  }
  if (base.nextUpcomingEvent && base.nextUpcomingEvent.interestedCount > 0) {
    candidateIds.add(base.nextUpcomingEvent.id);
  }

  const interestedIds =
    currentUserId && candidateIds.size > 0
      ? await eventRepository.findUserInterestedEventIds(currentUserId, [
          ...candidateIds,
        ])
      : new Set<string>();

  return {
    ...base,
    items: base.items.map((item) => withInterestedFlag(item, interestedIds)),
    nextUpcomingEvent: base.nextUpcomingEvent
      ? withInterestedFlag(base.nextUpcomingEvent, interestedIds)
      : null,
  };
};

export const createEventService = async (
  data: CreateEventPayload,
  creatorId?: string,
): Promise<CampusEventDto> => {
  const sanitized = sanitizeCreateEventPayload(data);
  const { event: newEvent, isReplay } =
    await eventRepository.createCampusEvent(sanitized);

  if (isReplay) {
    return newEvent;
  }

  invalidateEventCaches();

  void createNotificationsForAllUsers(
    {
      type: "CAMPUS_EVENT",
      title: "New campus event",
      body: newEvent.title,
      route: `/(tabs)/events?eventId=${newEvent.id}`,
      dedupeKey: `campus-event:${newEvent.id}`,
    },
    creatorId ? [creatorId] : [],
  ).catch((error: unknown) => {
    console.error(
      JSON.stringify({
        level: "error",
        event: "events.broadcast_notification_failed",
        eventId: newEvent.id,
        errorType: error instanceof Error ? error.name : "UnknownError",
      }),
    );
  });

  return newEvent;
};

export const getAllEventsService = async (
  query?: GetEventsQuery,
  currentUserId?: string,
): Promise<PaginatedEventsResult> => {
  const now = new Date();
  const normalized = normalizeEventPagination(query);
  const { dayKey } = getEventDhakaDayBounds(now);
  const cacheKey = resolveEventListCacheKey(normalized, dayKey);

  const baseResult = cacheKey
    ? await appCache.getOrSet(
        cacheKey,
        () => eventRepository.findPaginatedCampusEventsShared(normalized, now),
        EVENT_LIMITS.cacheTtlSeconds,
      )
    : await eventRepository.findPaginatedCampusEventsShared(normalized, now);

  return hydrateListWithUserInterest(baseResult, currentUserId);
};

export const getEventByIdService = async (
  id: string,
  currentUserId?: string,
): Promise<CampusEventDto> => {
  const baseEvent = await appCache.getOrSet(
    eventDetailCacheKey(id),
    async () => {
      const ev = await eventRepository.findCampusEventByIdShared(id);
      if (!ev) {
        throw new AppError("Campus event not found.", 404);
      }
      return ev;
    },
    EVENT_LIMITS.cacheTtlSeconds,
  );

  const interestedIds =
    currentUserId && baseEvent.interestedCount > 0
      ? await eventRepository.findUserInterestedEventIds(currentUserId, [id])
      : new Set<string>();

  return withInterestedFlag(baseEvent, interestedIds);
};

export const toggleEventInterestedService = async (
  eventId: string,
  userId: string,
) => {
  const existingEvent = await eventRepository.findEventSummaryForToggle(eventId);

  if (!existingEvent) {
    throw new AppError("Campus event not found.", 404);
  }

  if (isEventPastInDhaka(existingEvent.eventDate)) {
    throw new AppError("Cannot mark interest in past events.", 400);
  }

  const result = await eventRepository.toggleEventInterested(eventId, userId);
  invalidateEventInterestCaches(eventId);
  return result;
};

const notifyInterestedUsersOnMaterialUpdate = async (
  event: CampusEventBaseDto,
  actorId?: string,
): Promise<void> => {
  try {
    const interestedUserIds =
      await eventRepository.findActiveInterestedUserIds(event.id, actorId);
    if (!interestedUserIds.length) return;

    await createNotifications(interestedUserIds, {
      type: "CAMPUS_EVENT_UPDATED",
      title: "Campus event updated",
      body: event.title,
      route: `/(tabs)/events?eventId=${event.id}`,
      dedupeKey: `campus-event:${event.id}:updated:${event.updatedAt.toISOString()}`,
    });
  } catch (error) {
    console.error(
      JSON.stringify({
        level: "error",
        event: "events.update_notify_failed",
        eventId: event.id,
        errorType: error instanceof Error ? error.name : "UnknownError",
      }),
    );
  }
};

export const updateEventService = async (
  id: string,
  data: UpdateEventPayload,
  actorId?: string,
): Promise<CampusEventDto> => {
  const sanitized = sanitizeUpdateEventPayload(data);
  const existingEvent = await eventRepository.findEventMetadataById(id);

  if (!existingEvent) {
    throw new AppError("Campus event not found.", 404);
  }

  const updatedEvent = await eventRepository.updateCampusEvent(id, sanitized);
  invalidateEventCaches();

  if (
    !isEventPastInDhaka(updatedEvent.eventDate) &&
    hasMaterialEventUpdate(existingEvent, updatedEvent)
  ) {
    void notifyInterestedUsersOnMaterialUpdate(updatedEvent, actorId);
  }

  const interestedIds =
    actorId && updatedEvent.interestedCount > 0
      ? await eventRepository.findUserInterestedEventIds(actorId, [id])
      : new Set<string>();

  return withInterestedFlag(updatedEvent, interestedIds);
};

export const deleteEventService = async (id: string, actorId?: string) => {
  const existingEvent = await eventRepository.findEventMetadataById(id);

  if (!existingEvent) {
    throw new AppError("Campus event not found.", 404);
  }

  const shouldNotifyCancelled = !isEventPastInDhaka(existingEvent.eventDate);
  const interestedUserIds = shouldNotifyCancelled
    ? await eventRepository.findActiveInterestedUserIds(id, actorId)
    : [];

  const deleted = await eventRepository.deleteCampusEventById(id);
  invalidateEventCaches();

  if (shouldNotifyCancelled && interestedUserIds.length > 0) {
    void createNotifications(interestedUserIds, {
      type: "CAMPUS_EVENT_CANCELLED",
      title: "Campus event cancelled",
      body: existingEvent.title,
      route: "/(tabs)/events",
      dedupeKey: `campus-event:${id}:cancelled`,
    }).catch((error: unknown) => {
      console.error(
        JSON.stringify({
          level: "error",
          event: "events.cancel_notification_failed",
          eventId: id,
          errorType: error instanceof Error ? error.name : "UnknownError",
        }),
      );
    });
  }

  return deleted;
};
