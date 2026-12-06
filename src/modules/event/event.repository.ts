import { Prisma } from "../../../generated/prisma/client";
import { prisma } from "../../lib/prisma";
import { AppError } from "../../utils/AppError";
import {
  EVENT_LIMITS,
  NormalizedEventsQuery,
  getEventDhakaDayBounds,
} from "./event.domain";
import { CreateEventPayload, UpdateEventPayload } from "./event.schema";

export const eventPublicSelect = {
  id: true,
  title: true,
  category: true,
  description: true,
  location: true,
  organizer: true,
  eventDate: true,
  createdAt: true,
  updatedAt: true,
} satisfies Prisma.CampusEventSelect;

export const eventWithCountSelect = {
  ...eventPublicSelect,
  _count: {
    select: {
      interested: true,
    },
  },
} satisfies Prisma.CampusEventSelect;

type EventWithCountRow = Prisma.CampusEventGetPayload<{
  select: typeof eventWithCountSelect;
}>;

export type CampusEventBaseDto = Prisma.CampusEventGetPayload<{
  select: typeof eventPublicSelect;
}> & {
  interestedCount: number;
};

export type CampusEventDto = CampusEventBaseDto & {
  isInterested: boolean;
};

export interface PaginatedEventsBaseResult {
  items: CampusEventBaseDto[];
  pagination: {
    page: number;
    limit: number;
    totalCount: number;
    totalPages: number;
    hasNextPage: boolean;
    hasPrevPage: boolean;
    nextPage: number | null;
  };
  counts: {
    upcoming: number;
    today: number;
    past: number;
    all: number;
  };
  nextUpcomingEvent: CampusEventBaseDto | null;
}

export interface PaginatedEventsResult
  extends Omit<PaginatedEventsBaseResult, "items" | "nextUpcomingEvent"> {
  items: CampusEventDto[];
  nextUpcomingEvent: CampusEventDto | null;
}

const mapEventNotFound = (error: unknown): never => {
  if (
    error instanceof Prisma.PrismaClientKnownRequestError &&
    error.code === "P2025"
  ) {
    throw new AppError("Campus event not found.", 404);
  }
  throw error;
};

const toBaseDto = (ev: EventWithCountRow): CampusEventBaseDto => ({
  id: ev.id,
  title: ev.title,
  category: ev.category,
  description: ev.description,
  location: ev.location,
  organizer: ev.organizer,
  eventDate: ev.eventDate,
  createdAt: ev.createdAt,
  updatedAt: ev.updatedAt,
  interestedCount: ev._count.interested,
});

export const createCampusEvent = async (
  data: CreateEventPayload,
): Promise<{ event: CampusEventDto; isReplay: boolean }> => {
  const createData: Prisma.CampusEventCreateInput = {
    title: data.title,
    category: data.category,
    description: data.description ?? null,
    location: data.location,
    organizer: data.organizer ?? null,
    eventDate: data.eventDate,
    ...(data.idempotencyKey ? { idempotencyKey: data.idempotencyKey } : {}),
  };

  if (data.idempotencyKey) {
    const existing = await prisma.campusEvent.findUnique({
      where: { idempotencyKey: data.idempotencyKey },
      select: eventWithCountSelect,
    });
    if (existing) {
      return {
        event: { ...toBaseDto(existing), isInterested: false },
        isReplay: true,
      };
    }
  }

  try {
    const created = await prisma.campusEvent.create({
      data: createData,
      select: eventWithCountSelect,
    });
    return {
      event: { ...toBaseDto(created), isInterested: false },
      isReplay: false,
    };
  } catch (error) {
    if (
      data.idempotencyKey &&
      error instanceof Prisma.PrismaClientKnownRequestError &&
      error.code === "P2002"
    ) {
      const replayed = await prisma.campusEvent.findUnique({
        where: { idempotencyKey: data.idempotencyKey },
        select: eventWithCountSelect,
      });
      if (replayed) {
        return {
          event: { ...toBaseDto(replayed), isInterested: false },
          isReplay: true,
        };
      }
    }
    throw error;
  }
};

export const findPaginatedCampusEventsShared = async (
  query: NormalizedEventsQuery,
  now: Date = new Date(),
): Promise<PaginatedEventsBaseResult> => {
  const { page, limit, tab, category, search, sortBy, sortOrder } = query;
  const skip = (page - 1) * limit;
  const { startOfToday, endOfToday } = getEventDhakaDayBounds(now);

  const dateFilter: Prisma.CampusEventWhereInput =
    tab === "upcoming"
      ? { eventDate: { gte: startOfToday } }
      : tab === "today"
        ? { eventDate: { gte: startOfToday, lte: endOfToday } }
        : tab === "past"
          ? { eventDate: { lt: startOfToday } }
          : {};

  const categoryFilter: Prisma.CampusEventWhereInput = category
    ? { category }
    : {};

  const searchFilter: Prisma.CampusEventWhereInput = search
    ? {
        OR: [
          { title: { contains: search, mode: "insensitive" } },
          { category: { contains: search, mode: "insensitive" } },
          { location: { contains: search, mode: "insensitive" } },
          { organizer: { contains: search, mode: "insensitive" } },
          { description: { contains: search, mode: "insensitive" } },
        ],
      }
    : {};

  const whereClause: Prisma.CampusEventWhereInput = {
    ...dateFilter,
    ...categoryFilter,
    ...searchFilter,
  };

  const orderBy: Prisma.CampusEventOrderByWithRelationInput[] = [
    { [sortBy]: sortOrder },
    { id: sortOrder },
  ];

  if (page > 1) {
    const rawEvents = await prisma.campusEvent.findMany({
      where: whereClause,
      orderBy,
      skip,
      take: limit + 1,
      select: eventWithCountSelect,
    });

    const hasNextPage = rawEvents.length > limit;
    const paginatedEvents = hasNextPage ? rawEvents.slice(0, limit) : rawEvents;
    const items = paginatedEvents.map(toBaseDto);

    return {
      items,
      pagination: {
        page,
        limit,
        totalCount: skip + items.length + (hasNextPage ? 1 : 0),
        totalPages: page + (hasNextPage ? 1 : 0),
        hasNextPage,
        hasPrevPage: true,
        nextPage: hasNextPage ? page + 1 : null,
      },
      counts: {
        upcoming: 0,
        today: 0,
        past: 0,
        all: 0,
      },
      nextUpcomingEvent: null,
    };
  }

  const sharedFilter: Prisma.CampusEventWhereInput = {
    ...categoryFilter,
    ...searchFilter,
  };

  const [rawEvents, countsUpcoming, countsToday, countsPast, nextEventRaw] =
    await Promise.all([
      prisma.campusEvent.findMany({
        where: whereClause,
        orderBy,
        skip: 0,
        take: limit + 1,
        select: eventWithCountSelect,
      }),
      prisma.campusEvent.count({
        where: {
          eventDate: { gte: startOfToday },
          ...sharedFilter,
        },
      }),
      prisma.campusEvent.count({
        where: {
          eventDate: { gte: startOfToday, lte: endOfToday },
          ...sharedFilter,
        },
      }),
      prisma.campusEvent.count({
        where: {
          eventDate: { lt: startOfToday },
          ...sharedFilter,
        },
      }),
      prisma.campusEvent.findFirst({
        where: {
          eventDate: { gte: now },
        },
        orderBy: [{ eventDate: "asc" }, { id: "asc" }],
        select: eventWithCountSelect,
      }),
    ]);

  const hasNextPage = rawEvents.length > limit;
  const paginatedEvents = hasNextPage ? rawEvents.slice(0, limit) : rawEvents;
  const items = paginatedEvents.map(toBaseDto);

  const countsAll = countsUpcoming + countsPast;
  const totalFiltered =
    tab === "upcoming"
      ? countsUpcoming
      : tab === "today"
        ? countsToday
        : tab === "past"
          ? countsPast
          : countsAll;

  const totalPages = Math.ceil(totalFiltered / limit) || 1;

  return {
    items,
    pagination: {
      page,
      limit,
      totalCount: totalFiltered,
      totalPages,
      hasNextPage,
      hasPrevPage: false,
      nextPage: hasNextPage ? 2 : null,
    },
    counts: {
      upcoming: countsUpcoming,
      today: countsToday,
      past: countsPast,
      all: countsAll,
    },
    nextUpcomingEvent: nextEventRaw ? toBaseDto(nextEventRaw) : null,
  };
};

export const findCampusEventByIdShared = async (
  id: string,
): Promise<CampusEventBaseDto | null> => {
  const ev = await prisma.campusEvent.findUnique({
    where: { id },
    select: eventWithCountSelect,
  });

  return ev ? toBaseDto(ev) : null;
};

export const findEventMetadataById = (id: string) => {
  return prisma.campusEvent.findUnique({
    where: { id },
    select: {
      id: true,
      title: true,
      location: true,
      eventDate: true,
    },
  });
};

export const findEventSummaryForToggle = (id: string) => {
  return prisma.campusEvent.findUnique({
    where: { id },
    select: {
      id: true,
      eventDate: true,
    },
  });
};

export const findUserInterestedEventIds = async (
  userId: string,
  eventIds: string[],
): Promise<Set<string>> => {
  if (!userId || eventIds.length === 0) {
    return new Set();
  }

  const rows = await prisma.eventInterested.findMany({
    where: {
      userId,
      eventId: { in: eventIds },
    },
    select: { eventId: true },
  });

  return new Set(rows.map((row) => row.eventId));
};

export const findActiveInterestedUserIds = async (
  eventId: string,
  excludedUserId?: string,
): Promise<string[]> => {
  const interested = await prisma.eventInterested.findMany({
    where: {
      eventId,
      ...(excludedUserId ? { userId: { not: excludedUserId } } : {}),
      user: {
        isRestricted: false,
        emailVerified: true,
      },
    },
    select: { userId: true },
    orderBy: { id: "asc" },
    take: EVENT_LIMITS.maxInterestedRecipients,
  });

  return interested.map(({ userId }) => userId);
};

export const toggleEventInterested = async (
  eventId: string,
  userId: string,
): Promise<{ isInterested: boolean; interestedCount: number }> => {
  const deleted = await prisma.eventInterested.deleteMany({
    where: { eventId, userId },
  });

  let isInterested = false;
  if (deleted.count === 0) {
    try {
      await prisma.eventInterested.create({
        data: { eventId, userId },
      });
      isInterested = true;
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === "P2002"
      ) {
        isInterested = true;
      } else if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === "P2003"
      ) {
        throw new AppError("Campus event not found.", 404);
      } else {
        throw error;
      }
    }
  }

  const interestedCount = await prisma.eventInterested.count({
    where: { eventId },
  });

  return {
    isInterested,
    interestedCount,
  };
};

export const updateCampusEvent = async (
  id: string,
  data: UpdateEventPayload,
): Promise<CampusEventBaseDto> => {
  try {
    const updated = await prisma.campusEvent.update({
      where: { id },
      select: eventWithCountSelect,
      data: {
        ...(data.title !== undefined ? { title: data.title } : {}),
        ...(data.category !== undefined ? { category: data.category } : {}),
        ...(data.description !== undefined
          ? { description: data.description }
          : {}),
        ...(data.location !== undefined ? { location: data.location } : {}),
        ...(data.organizer !== undefined ? { organizer: data.organizer } : {}),
        ...(data.eventDate !== undefined ? { eventDate: data.eventDate } : {}),
      },
    });
    return toBaseDto(updated);
  } catch (error) {
    return mapEventNotFound(error);
  }
};

export const deleteCampusEventById = async (id: string) => {
  try {
    return await prisma.campusEvent.delete({
      where: { id },
      select: eventPublicSelect,
    });
  } catch (error) {
    return mapEventNotFound(error);
  }
};
