import { prisma } from "../../lib/prisma";
import { Prisma } from "../../../generated/prisma/client";
import { GetTeachersDirectoryQuery } from "./directory.schema";
import {
  DIRECTORY_LIMITS,
  deduplicateDepartmentNames,
  expandDirectoryDepartmentAliases,
  normalizeDirectoryPagination,
  parseDepartmentFilterValues,
} from "./directory.domain";

export const findTeachersDirectory = async (
  query?: Partial<GetTeachersDirectoryQuery>,
) => {
  const where: Prisma.UserWhereInput = {
    role: "TEACHER",
    isRestricted: false,
    teacherProfile: { isNot: null },
  };

  const conditions: Prisma.UserWhereInput[] = [];

  const departments = parseDepartmentFilterValues(query?.department);

  if (departments.length > 0) {
    const aliases = expandDirectoryDepartmentAliases(departments);
    if (aliases.length > 0) {
      conditions.push({
        teacherProfile: {
          OR: aliases.map((alias) => ({
            department: {
              equals: alias,
              mode: "insensitive",
            },
          })),
        },
      });
    }
  }

  if (query?.search?.trim()) {
    const term = query.search.trim();
    conditions.push({
      OR: [
        { name: { contains: term, mode: "insensitive" } },
        { email: { contains: term, mode: "insensitive" } },
        {
          teacherProfile: {
            OR: [
              { teacherId: { contains: term, mode: "insensitive" } },
              { department: { contains: term, mode: "insensitive" } },
              { designation: { contains: term, mode: "insensitive" } },
              { faculty: { contains: term, mode: "insensitive" } },
              { officeRoom: { contains: term, mode: "insensitive" } },
            ],
          },
        },
      ],
    });
  }

  if (conditions.length > 0) {
    where.AND = conditions;
  }

  const select = {
    id: true,
    name: true,
    email: true,
    image: true,
    phoneNumber: true,
    bloodGroup: true,
    role: true,
    teacherProfile: {
      select: {
        id: true,
        userId: true,
        teacherId: true,
        designation: true,
        administrativeRole: true,
        department: true,
        faculty: true,
        officeRoom: true,
        advisoryBatch: true,
        dayOff: true,
        consultationSlots: true,
        expertiseFields: true,
        academicQualifications: true,
        linkedInUrl: true,
        personalWebsiteUrl: true,
      },
    },
  } satisfies Prisma.UserSelect;

  const { page, limit } = normalizeDirectoryPagination(query);
  const skip = (page - 1) * limit;

  const [teachers, total] = await Promise.all([
    prisma.user.findMany({
      where,
      select,
      skip,
      take: limit,
      orderBy: [{ name: "asc" }, { id: "asc" }],
    }),
    prisma.user.count({ where }),
  ]);

  const totalPages = Math.ceil(total / limit);

  return {
    teachers,
    meta: {
      page,
      limit,
      total,
      totalPages,
      hasMore: page < totalPages,
    },
  };
};

export const findTeacherDepartments = async (): Promise<string[]> => {
  const distinctProfiles = await prisma.teacherProfile.findMany({
    where: {
      department: { not: "" },
      user: {
        role: "TEACHER",
        isRestricted: false,
      },
    },
    select: {
      department: true,
    },
    distinct: ["department"],
    orderBy: {
      department: "asc",
    },
    take: DIRECTORY_LIMITS.maxDistinctDepartments,
  });

  return deduplicateDepartmentNames(
    distinctProfiles.map((p) => p.department),
  );
};
