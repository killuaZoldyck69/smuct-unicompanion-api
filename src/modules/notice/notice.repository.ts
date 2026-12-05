import { Prisma } from "../../../generated/prisma/client";
import { prisma } from "../../lib/prisma";
import { AppError } from "../../utils/AppError";
import { CreateNoticePayload, UpdateNoticePayload } from "./notice.schema";
import { NormalizedNoticesQuery } from "./notice.domain";

export const noticePublicSelect = {
  id: true,
  referenceNo: true,
  title: true,
  category: true,
  body: true,
  issuerName: true,
  issuerDesignation: true,
  copyTo: true,
  issueDate: true,
  createdAt: true,
  updatedAt: true,
} satisfies Prisma.NoticeSelect;

export type NoticePublicRecord = Prisma.NoticeGetPayload<{
  select: typeof noticePublicSelect;
}>;

const mapNoticeNotFound = (error: unknown): never => {
  if (
    error instanceof Prisma.PrismaClientKnownRequestError &&
    error.code === "P2025"
  ) {
    throw new AppError("Notice not found.", 404);
  }
  throw error;
};

export const createNotice = async (
  data: CreateNoticePayload,
): Promise<{ notice: NoticePublicRecord; isReplay: boolean }> => {
  const createData: Prisma.NoticeCreateInput = {
    referenceNo: data.referenceNo,
    title: data.title,
    category: data.category || "GENERAL",
    body: data.body,
    issuerName: data.issuerName,
    issuerDesignation: data.issuerDesignation,
    copyTo: data.copyTo || [],
    ...(data.idempotencyKey ? { idempotencyKey: data.idempotencyKey } : {}),
  };

  if (data.idempotencyKey) {
    const existing = await prisma.notice.findUnique({
      where: { idempotencyKey: data.idempotencyKey },
      select: noticePublicSelect,
    });
    if (existing) {
      return { notice: existing, isReplay: true };
    }

    try {
      const created = await prisma.notice.create({
        data: createData,
        select: noticePublicSelect,
      });
      return { notice: created, isReplay: false };
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === "P2002"
      ) {
        const replayed = await prisma.notice.findUnique({
          where: { idempotencyKey: data.idempotencyKey },
          select: noticePublicSelect,
        });
        if (replayed) {
          return { notice: replayed, isReplay: true };
        }
      }
      throw error;
    }
  }

  const created = await prisma.notice.create({
    data: createData,
    select: noticePublicSelect,
  });
  return { notice: created, isReplay: false };
};

export const findPaginatedNotices = async (query: NormalizedNoticesQuery) => {
  const { page, limit, search, category, sortBy, sortOrder } = query;
  const skip = (page - 1) * limit;

  const where: Prisma.NoticeWhereInput = {};

  if (category) {
    where.category = category;
  }

  if (search) {
    where.OR = [
      { title: { contains: search, mode: "insensitive" } },
      { body: { contains: search, mode: "insensitive" } },
      { referenceNo: { contains: search, mode: "insensitive" } },
      { issuerName: { contains: search, mode: "insensitive" } },
    ];
  }

  const orderBy: Prisma.NoticeOrderByWithRelationInput[] = [
    { [sortBy]: sortOrder },
    { id: sortOrder },
  ];

  let items: NoticePublicRecord[];
  let totalCount: number;

  if (page === 1) {
    items = await prisma.notice.findMany({
      where,
      select: noticePublicSelect,
      orderBy,
      skip,
      take: limit,
    });
    totalCount =
      items.length < limit
        ? items.length
        : await prisma.notice.count({ where });
  } else {
    [items, totalCount] = await Promise.all([
      prisma.notice.findMany({
        where,
        select: noticePublicSelect,
        orderBy,
        skip,
        take: limit,
      }),
      prisma.notice.count({ where }),
    ]);
  }

  const totalPages = Math.ceil(totalCount / limit) || 1;
  const hasNextPage = page < totalPages;
  const hasPrevPage = page > 1;

  return {
    items,
    pagination: {
      page,
      limit,
      totalCount,
      totalPages,
      hasNextPage,
      hasPrevPage,
      nextPage: hasNextPage ? page + 1 : null,
    },
  };
};

export type PaginatedNoticesResult = Awaited<
  ReturnType<typeof findPaginatedNotices>
>;

export const findNoticeById = (id: string) => {
  return prisma.notice.findUnique({
    where: { id },
    select: noticePublicSelect,
  });
};

export const updateNoticeById = async (
  id: string,
  data: UpdateNoticePayload,
) => {
  try {
    return await prisma.notice.update({
      where: { id },
      select: noticePublicSelect,
      data: {
        ...(data.referenceNo !== undefined
          ? { referenceNo: data.referenceNo }
          : {}),
        ...(data.title !== undefined ? { title: data.title } : {}),
        ...(data.category !== undefined ? { category: data.category } : {}),
        ...(data.body !== undefined ? { body: data.body } : {}),
        ...(data.issuerName !== undefined
          ? { issuerName: data.issuerName }
          : {}),
        ...(data.issuerDesignation !== undefined
          ? { issuerDesignation: data.issuerDesignation }
          : {}),
        ...(data.copyTo !== undefined ? { copyTo: data.copyTo } : {}),
      },
    });
  } catch (error) {
    return mapNoticeNotFound(error);
  }
};

export const deleteNoticeById = async (id: string) => {
  try {
    return await prisma.notice.delete({
      where: { id },
      select: noticePublicSelect,
    });
  } catch (error) {
    return mapNoticeNotFound(error);
  }
};
