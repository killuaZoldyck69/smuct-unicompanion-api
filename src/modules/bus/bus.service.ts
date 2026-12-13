import { Prisma } from "../../../generated/prisma/client";
import { BusDirection } from "../../constants/enums";
import { appCache } from "../../lib/cache";
import { AppError } from "../../utils/AppError";
import {
  BUS_LIMITS,
  inferDirectionFromRoute,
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
  const direction =
    query.direction === "TO_CAMPUS" || query.direction === "FROM_CAMPUS"
      ? (query.direction as BusDirection)
      : undefined;

  const cacheKey = resolveBusListCacheKey({
    includeInactive,
    direction,
  });

  return appCache.getOrSet(
    cacheKey,
    () =>
      busRepository.findAllBusRoutes(
        { includeInactive, direction },
        BUS_LIMITS.maxRoutesList,
      ),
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

  const direction = (data.direction ??
    inferDirectionFromRoute(data.route)) as BusDirection;

  const created = await busRepository.createBusRoute({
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
  });

  invalidateBusCaches();
  return created;
};

export const updateBusRouteService = async (
  id: string,
  data: UpdateBusPayload,
) => {
  const updateData: Prisma.BusScheduleUpdateInput = {};

  if (data.route !== undefined) {
    updateData.route = data.route;
  }
  if (data.direction !== undefined) {
    updateData.direction = data.direction as BusDirection;
  }
  if (data.busNumber !== undefined) {
    updateData.busNumber = data.busNumber;
  }
  if (data.departureTime !== undefined) {
    const parsedTime = parseAndNormalizeDepartureTime(data.departureTime);
    if (!parsedTime) {
      throw new AppError("Invalid departure time.", 400);
    }
    updateData.departureTime = parsedTime.formatted;
    updateData.departureMinutes = parsedTime.minutes;
  }
  if (data.stops !== undefined) {
    updateData.stops = data.stops;
  }
  if (data.operatingDays !== undefined) {
    updateData.operatingDays = data.operatingDays;
  }
  if (data.driverName !== undefined) {
    updateData.driverName = data.driverName;
  }
  if (data.driverPhone !== undefined) {
    updateData.driverPhone = data.driverPhone;
  }
  if (data.notes !== undefined) {
    updateData.notes = data.notes;
  }
  if (data.isActive !== undefined) {
    updateData.isActive = data.isActive;
  }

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
