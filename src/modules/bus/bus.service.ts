import { Prisma } from "../../../generated/prisma/client";
import { appCache } from "../../lib/cache";
import { AppError } from "../../utils/AppError";
import {
  BUS_LIMITS,
  inferDirectionFromRoute,
  isBusDirection,
  parseAndNormalizeDepartureTime,
  resolveBusListCacheKey,
} from "./bus.domain";
import * as busRepository from "./bus.repository";
import {
  CreateBusPayload,
  GetBusRoutesQuery,
  UpdateBusPayload,
} from "./bus.schema";

function isPrismaNotFoundError(error: unknown): boolean {
  return (
    error instanceof Prisma.PrismaClientKnownRequestError &&
    error.code === "P2025"
  );
}

function invalidateBusCaches(): void {
  appCache.delPattern(/^bus:/);
}

export const getAllBusRoutesService = async (
  query: Partial<GetBusRoutesQuery> = {},
  viewerRole?: string,
) => {
  const includeInactive =
    viewerRole === "ADMIN" && Boolean(query.includeInactive);
  const direction = isBusDirection(query.direction)
    ? query.direction
    : undefined;

  const cacheKey = resolveBusListCacheKey({
    includeInactive,
    direction,
  });

  return appCache.getOrSet(
    cacheKey,
    async () => {
      const rows = await busRepository.findAllBusRoutes(
        { includeInactive, direction },
        BUS_LIMITS.maxRoutesList,
      );
      return Object.freeze(
        rows.map((row) =>
          Object.freeze({
            ...row,
            stops: Object.freeze([...row.stops]),
            operatingDays: Object.freeze([...row.operatingDays]),
          }),
        ),
      );
    },
    BUS_LIMITS.cacheTtlSeconds,
  );
};

export const getBusRouteByIdService = async (
  id: string,
  viewerRole?: string,
) => {
  const route = await busRepository.findBusRouteById(id);
  if (!route || (!route.isActive && viewerRole !== "ADMIN")) {
    throw new AppError("Bus route not found.", 404);
  }
  return route;
};

export const createBusRouteService = async (data: CreateBusPayload) => {
  const parsedTime = parseAndNormalizeDepartureTime(data.departureTime);
  if (!parsedTime) {
    throw new AppError("Invalid departure time.", 400);
  }

  const direction = data.direction ?? inferDirectionFromRoute(data.route);

  const created = await busRepository.createBusRouteWithinLimit(
    {
      route: data.route,
      direction,
      busNumber: data.busNumber,
      departureTime: parsedTime.formatted,
      departureMinutes: parsedTime.minutes,
      stops: data.stops,
      operatingDays: data.operatingDays,
      driverName: data.driverName ?? null,
      driverPhone: data.driverPhone ?? null,
      notes: data.notes ?? null,
      isActive: data.isActive,
    },
    BUS_LIMITS.maxRoutesList,
  );

  invalidateBusCaches();
  return created;
};

export const updateBusRouteService = async (
  id: string,
  data: Partial<UpdateBusPayload>,
) => {
  const parsedTime =
    data.departureTime !== undefined
      ? parseAndNormalizeDepartureTime(data.departureTime)
      : undefined;
  if (data.departureTime !== undefined && !parsedTime) {
    throw new AppError("Invalid departure time.", 400);
  }

  const updateData: Prisma.BusScheduleUpdateInput = {
    ...(data.route !== undefined && { route: data.route }),
    ...(data.direction !== undefined && { direction: data.direction }),
    ...(data.busNumber !== undefined && { busNumber: data.busNumber }),
    ...(parsedTime && {
      departureTime: parsedTime.formatted,
      departureMinutes: parsedTime.minutes,
    }),
    ...(data.stops !== undefined && { stops: data.stops }),
    ...(data.operatingDays !== undefined && {
      operatingDays: data.operatingDays,
    }),
    ...(data.driverName !== undefined && { driverName: data.driverName }),
    ...(data.driverPhone !== undefined && { driverPhone: data.driverPhone }),
    ...(data.notes !== undefined && { notes: data.notes }),
    ...(data.isActive !== undefined && { isActive: data.isActive }),
  };

  try {
    const updated = await busRepository.updateBusRouteById(id, updateData);
    invalidateBusCaches();
    return updated;
  } catch (error: unknown) {
    if (isPrismaNotFoundError(error)) {
      throw new AppError("Bus route not found.", 404);
    }
    throw error;
  }
};

export const deleteBusRouteService = async (id: string) => {
  try {
    await busRepository.deleteBusRouteById(id);
    invalidateBusCaches();
  } catch (error: unknown) {
    if (isPrismaNotFoundError(error)) {
      throw new AppError("Bus route not found.", 404);
    }
    throw error;
  }
};
