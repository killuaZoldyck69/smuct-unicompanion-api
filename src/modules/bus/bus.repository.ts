import { Prisma } from "../../../generated/prisma/client";
import { BusDirection } from "../../constants/enums";
import { prisma } from "../../lib/prisma";
import { BUS_LIMITS } from "./bus.domain";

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

export const createBusRoute = (data: Prisma.BusScheduleCreateInput) => {
  return prisma.busSchedule.create({
    data,
    select: busScheduleSelect,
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
