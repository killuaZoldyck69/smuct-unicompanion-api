import { Prisma } from "../../../generated/prisma/client";
import { prisma } from "../../lib/prisma";
import { ALUMNI_LIMITS } from "./alumni.domain";
import { CreateAlumniPayload, UpdateAlumniPayload } from "./alumni.schema";

export const alumniPublicSelect = {
  id: true,
  studentId: true,
  name: true,
  email: true,
  phone: true,
  batch: true,
  graduationYear: true,
  department: true,
  degree: true,
  currentCompany: true,
  currentPosition: true,
  skills: true,
  linkedInUrl: true,
  personalWebsiteUrl: true,
  image: true,
  createdAt: true,
  updatedAt: true,
} satisfies Prisma.AlumniSelect;

export const ALUMNI_DEFAULT_ORDER_BY: Prisma.AlumniOrderByWithRelationInput[] = [
  { graduationYear: "desc" },
  { createdAt: "desc" },
  { id: "desc" },
];

export const findAllAlumni = async (
  where: Prisma.AlumniWhereInput = {},
  skip: number = 0,
  take: number = ALUMNI_LIMITS.defaultLimit,
  orderBy: Prisma.AlumniOrderByWithRelationInput[] = ALUMNI_DEFAULT_ORDER_BY,
) => {
  return await prisma.alumni.findMany({
    where,
    skip,
    take,
    orderBy,
    select: alumniPublicSelect,
  });
};

export const countAlumni = async (where: Prisma.AlumniWhereInput = {}) => {
  return await prisma.alumni.count({
    where,
  });
};

export const findAlumniDepartments = async () => {
  const groups = await prisma.alumni.groupBy({
    by: ["department"],
    _count: {
      department: true,
    },
    orderBy: {
      department: "asc",
    },
    take: ALUMNI_LIMITS.maxDistinctDepartments,
  });
  return groups.map((g) => ({
    department: g.department,
    count: g._count.department,
  }));
};

export const createAlumni = async (data: CreateAlumniPayload) => {
  return await prisma.alumni.create({
    data,
    select: alumniPublicSelect,
  });
};

export const findExistingAlumniByIdentifiers = async (
  studentIds: string[],
  emails: string[],
) => {
  const orConditions: Prisma.AlumniWhereInput[] = [];
  if (studentIds.length > 0) {
    orConditions.push({ studentId: { in: studentIds } });
  }
  if (emails.length > 0) {
    orConditions.push({ email: { in: emails, mode: "insensitive" } });
  }

  if (orConditions.length === 0) return [];

  return await prisma.alumni.findMany({
    where: {
      OR: orConditions,
    },
    select: {
      id: true,
      studentId: true,
      email: true,
      name: true,
    },
  });
};

export const bulkCreateAlumni = async (dataArray: CreateAlumniPayload[]) => {
  if (dataArray.length === 0) return { count: 0 };
  return await prisma.alumni.createMany({
    data: dataArray,
    skipDuplicates: true,
  });
};

export const findAlumniById = async (id: string) => {
  return await prisma.alumni.findUnique({
    where: { id },
    select: alumniPublicSelect,
  });
};

export const updateAlumni = async (
  id: string,
  data: UpdateAlumniPayload,
) => {
  return await prisma.alumni.update({
    where: { id },
    data,
    select: alumniPublicSelect,
  });
};

export const deleteAlumniById = async (id: string) => {
  return await prisma.alumni.delete({
    where: { id },
    select: { id: true },
  });
};
