import type { Prisma } from "../../../generated/prisma/client";
import type { ComplaintStatus } from "../../../generated/prisma/enums";
import { prisma } from "../../lib/prisma";
import { AppError } from "../../utils/AppError";
import {
  buildCategoryCountsFromGroups,
  buildComplaintStatsFromGroups,
  COMPLAINT_LIMITS,
  validateComplaintStatusTransition,
} from "./complaint.domain";
import {
  CreateComplaintPayload,
  UpdateComplaintPayload,
  UpdateComplaintStatusPayload,
} from "./complaint.schema";

export const complaintUserSelect = {
  id: true,
  name: true,
  image: true,
  role: true,
  studentProfile: {
    select: {
      studentId: true,
      department: true,
      batch: true,
      program: true,
    },
  },
  teacherProfile: {
    select: {
      teacherId: true,
      department: true,
      designation: true,
    },
  },
} as const;

export const complaintBaseSelect = {
  id: true,
  userId: true,
  title: true,
  description: true,
  category: true,
  status: true,
  isAnonymous: true,
  adminRemarks: true,
  createdAt: true,
  updatedAt: true,
} as const;

export const complaintWithUserSelect = {
  ...complaintBaseSelect,
  user: {
    select: complaintUserSelect,
  },
} as const;

const normalizeComplaintPagination = (rawPage?: number, rawLimit?: number) => {
  const page = Math.min(COMPLAINT_LIMITS.maxPage, Math.max(1, rawPage ?? 1));
  const limit = Math.min(
    COMPLAINT_LIMITS.maxLimit,
    Math.max(1, rawLimit ?? COMPLAINT_LIMITS.defaultLimit),
  );
  return {
    page,
    limit,
    skip: (page - 1) * limit,
  };
};

const buildComplaintPagination = (
  total: number,
  page: number,
  limit: number,
  itemCount: number,
) => {
  const skip = (page - 1) * limit;
  return {
    total,
    page,
    limit,
    totalPages: Math.ceil(total / limit),
    hasMore: skip + itemCount < total,
  };
};

interface LockedComplaintRow {
  id: string;
  userId: string;
  status: ComplaintStatus;
  deletedAt: Date | null;
}

const lockActiveComplaint = async (
  tx: Prisma.TransactionClient,
  id: string,
): Promise<LockedComplaintRow> => {
  const locked = await tx.$queryRaw<LockedComplaintRow[]>`
    SELECT "id", "userId", "status", "deletedAt"
    FROM "Complaint"
    WHERE "id" = ${id}
    FOR UPDATE
  `;
  const complaint = locked[0];
  if (!complaint || complaint.deletedAt) {
    throw new AppError("Complaint not found", 404);
  }
  return complaint;
};

export const createComplaint = async (
  userId: string,
  data: CreateComplaintPayload,
) => {
  return await prisma.complaint.create({
    data: {
      userId,
      title: data.title,
      description: data.description,
      category: data.category,
      isAnonymous: data.isAnonymous ?? false,
    },
    select: complaintBaseSelect,
  });
};

export interface FindComplaintsQueryOptions {
  status?: ComplaintStatus | "ALL";
  page?: number;
  limit?: number;
}

export const findComplaintsByUserId = async (
  userId: string,
  options?: FindComplaintsQueryOptions,
) => {
  const { page, limit, skip } = normalizeComplaintPagination(
    options?.page,
    options?.limit,
  );

  const where: Prisma.ComplaintWhereInput = {
    userId,
    deletedAt: null,
    ...(options?.status && options.status !== "ALL"
      ? { status: options.status }
      : {}),
  };

  if (page === 1) {
    const items = await prisma.complaint.findMany({
      where,
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      skip,
      take: limit,
      select: complaintBaseSelect,
    });
    const total =
      items.length < limit
        ? items.length
        : await prisma.complaint.count({ where });

    return {
      items,
      pagination: buildComplaintPagination(total, page, limit, items.length),
    };
  }

  const [items, total] = await Promise.all([
    prisma.complaint.findMany({
      where,
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      skip,
      take: limit,
      select: complaintBaseSelect,
    }),
    prisma.complaint.count({ where }),
  ]);

  return {
    items,
    pagination: buildComplaintPagination(total, page, limit, items.length),
  };
};

export const getComplaintStatsByUserId = async (userId: string) => {
  const groups = await prisma.complaint.groupBy({
    by: ["status"],
    where: { userId, deletedAt: null },
    _count: { _all: true },
  });

  return buildComplaintStatsFromGroups(groups);
};

export interface FindAllComplaintsOptions {
  status?: ComplaintStatus | "ALL";
  search?: string;
  category?: string;
  page?: number;
  limit?: number;
}

export const findAllComplaints = async (options?: FindAllComplaintsOptions) => {
  const andConditions: Prisma.ComplaintWhereInput[] = [{ deletedAt: null }];

  if (options?.status && options.status !== "ALL") {
    andConditions.push({ status: options.status });
  }

  if (options?.category && options.category.trim().toUpperCase() !== "ALL") {
    andConditions.push({
      category: { equals: options.category.trim(), mode: "insensitive" },
    });
  }

  if (options?.search && options.search.trim()) {
    const q = options.search.trim();
    andConditions.push({
      OR: [
        { title: { contains: q, mode: "insensitive" } },
        { description: { contains: q, mode: "insensitive" } },
        { category: { contains: q, mode: "insensitive" } },
        { id: { contains: q, mode: "insensitive" } },
        // Never allow searching complainant names on anonymous complaints (API-21).
        {
          AND: [
            { isAnonymous: false },
            { user: { name: { contains: q, mode: "insensitive" } } },
          ],
        },
      ],
    });
  }

  const where: Prisma.ComplaintWhereInput = { AND: andConditions };
  const { page, limit, skip } = normalizeComplaintPagination(
    options?.page,
    options?.limit,
  );

  if (page === 1) {
    const items = await prisma.complaint.findMany({
      where,
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      skip,
      take: limit,
      select: complaintWithUserSelect,
    });
    const total =
      items.length < limit
        ? items.length
        : await prisma.complaint.count({ where });

    return {
      items,
      pagination: buildComplaintPagination(total, page, limit, items.length),
    };
  }

  const [items, total] = await Promise.all([
    prisma.complaint.findMany({
      where,
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      skip,
      take: limit,
      select: complaintWithUserSelect,
    }),
    prisma.complaint.count({ where }),
  ]);

  return {
    items,
    pagination: buildComplaintPagination(total, page, limit, items.length),
  };
};

export const getAdminComplaintStats = async () => {
  const [statusGroups, categoryGroups] = await Promise.all([
    prisma.complaint.groupBy({
      by: ["status"],
      where: { deletedAt: null },
      _count: { _all: true },
    }),
    prisma.complaint.groupBy({
      by: ["category"],
      where: { deletedAt: null },
      _count: { _all: true },
    }),
  ]);

  return {
    ...buildComplaintStatsFromGroups(statusGroups),
    byCategory: buildCategoryCountsFromGroups(categoryGroups),
  };
};

export const findComplaintById = async (id: string) => {
  return await prisma.complaint.findFirst({
    where: { id, deletedAt: null },
    select: complaintWithUserSelect,
  });
};

export const updateComplaintAtomic = async (
  id: string,
  userId: string,
  data: UpdateComplaintPayload,
) => {
  return await prisma.$transaction(async (tx) => {
    const complaint = await lockActiveComplaint(tx, id);

    if (complaint.userId !== userId) {
      throw new AppError(
        "You do not have permission to edit this complaint",
        403,
      );
    }

    if (complaint.status !== "PENDING") {
      throw new AppError(
        "Cannot edit a complaint that has already been processed or resolved",
        400,
      );
    }

    return await tx.complaint.update({
      where: { id },
      data: {
        ...(data.title !== undefined && { title: data.title }),
        ...(data.description !== undefined && {
          description: data.description,
        }),
        ...(data.category !== undefined && { category: data.category }),
        ...(data.isAnonymous !== undefined && {
          isAnonymous: data.isAnonymous,
        }),
      },
      select: complaintBaseSelect,
    });
  });
};

export const updateComplaintStatusAtomic = async (
  id: string,
  newStatus: UpdateComplaintStatusPayload["status"],
  adminRemarks?: string | null,
) => {
  return await prisma.$transaction(async (tx) => {
    const complaint = await lockActiveComplaint(tx, id);

    const validation = validateComplaintStatusTransition(
      complaint.status,
      newStatus,
    );
    if (!validation.valid) {
      throw new AppError(validation.message, 400);
    }

    return await tx.complaint.update({
      where: { id },
      data: {
        status: newStatus,
        ...(adminRemarks !== undefined && { adminRemarks }),
      },
      select: complaintWithUserSelect,
    });
  });
};

export const softDeleteComplaintAtomic = async (
  id: string,
  userId: string,
  userRole: string,
) => {
  return await prisma.$transaction(async (tx) => {
    const complaint = await lockActiveComplaint(tx, id);

    if (complaint.userId !== userId && userRole !== "ADMIN") {
      throw new AppError(
        "You do not have permission to delete this complaint",
        403,
      );
    }

    if (userRole !== "ADMIN" && complaint.status !== "PENDING") {
      throw new AppError(
        "Cannot delete a complaint that has already been accepted or processed",
        400,
      );
    }

    return await tx.complaint.update({
      where: { id },
      data: { deletedAt: new Date() },
      select: { id: true },
    });
  });
};
