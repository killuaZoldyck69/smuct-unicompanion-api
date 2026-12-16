import { Prisma } from "../../../generated/prisma/client";
import { BusDirection } from "../../constants/enums";
import { prisma } from "../../lib/prisma";
import { AppError } from "../../utils/AppError";
import { BUS_LIMITS, BUS_SCHEDULE_CREATE_LOCK_KEY } from "./bus.domain";

export const busScheduleSelect = {
  id: true,
  route: true,
  direction: true,
  busNumber: true,
  departureTime: true,
  departureMinutes: true,
  stops: true,
  operatingDays: true,
  driverName: true,
  driverPhone: true,
  notes: true,
  isActive: true,
  createdAt: true,
  updatedAt: true,
} satisfies Prisma.BusScheduleSelect;

export const createBusRouteWithinLimit = (
  data: Prisma.BusScheduleCreateInput,
  maxRoutes: number = BUS_LIMITS.maxRoutesList,
) => {
  return prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(CAST(${BUS_SCHEDULE_CREATE_LOCK_KEY} AS BIGINT))`;
    const totalRoutes = await tx.busSchedule.count();
    if (totalRoutes >= maxRoutes) {
      throw new AppError(
        `Maximum bus route limit (${maxRoutes}) reached. Delete unused routes before adding more.`,
        409,
      );
    }
    return tx.busSchedule.create({
      data,
      select: busScheduleSelect,
    });
  });
};

export const findAllBusRoutes = (
  filters: {
    includeInactive: boolean;
    direction?: BusDirection;
  },
  take: number = BUS_LIMITS.maxRoutesList,
) => {
  const where: Prisma.BusScheduleWhereInput = {
    ...(filters.includeInactive ? {} : { isActive: true }),
    ...(filters.direction ? { direction: filters.direction } : {}),
  };

  return prisma.busSchedule.findMany({
    where,
    select: busScheduleSelect,
    orderBy: [{ departureMinutes: "asc" }, { route: "asc" }, { id: "asc" }],
    take,
  });
};

export const findBusRouteById = (id: string) => {
  return prisma.busSchedule.findUnique({
    where: { id },
    select: busScheduleSelect,
  });
};

export const updateBusRouteById = (
  id: string,
  data: Prisma.BusScheduleUpdateInput,
) => {
  return prisma.busSchedule.update({
    where: { id },
    data,
    select: busScheduleSelect,
  });
};

export const deleteBusRouteById = (id: string) => {
  return prisma.busSchedule.delete({
    where: { id },
    select: busScheduleSelect,
  });
};
