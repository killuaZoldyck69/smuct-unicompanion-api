import { BloodGroup, Prisma } from "../../../generated/prisma/client";
import { prisma } from "../../lib/prisma";
import { AppError } from "../../utils/AppError";
import {
  aggregateBloodGlobalCounts,
  BLOOD_LIMITS,
  bloodDetailUserSelect,
  bloodFeedAuthorSelect,
  bloodPostPublicSelect,
  canManageBloodPost,
  formatBloodGroupSymbol,
} from "./blood.domain";
import {
  CreateBloodPostPayload,
  CreateBloodReportPayload,
} from "./blood.schema";

type LockedPublicBloodPost = {
  id: string;
  authorId: string;
  patientName: string;
  patientCondition: string;
  details: string | null;
  bloodGroup: BloodGroup;
  bagsNeeded: number;
  location: string;
  hospitalName: string | null;
  hospitalAddress: string | null;
  latitude: number | null;
  longitude: number | null;
  urgency: string;
  contactPhone: string;
  isFulfilled: boolean;
  isHiddenByModeration: boolean;
  createdAt: Date;
};

export const createBloodPost = async (
  authorId: string,
  data: CreateBloodPostPayload,
) => {
  return await prisma.bloodPost.create({
    data: {
      authorId,
      patientName: data.patientName,
      patientCondition: data.patientCondition,
      bloodGroup: data.bloodGroup,
      bagsNeeded: data.bagsNeeded ?? BLOOD_LIMITS.bagsMin,
      location: data.location,
      hospitalName: data.hospitalName ?? null,
      hospitalAddress: data.hospitalAddress ?? null,
      latitude: data.latitude ?? null,
      longitude: data.longitude ?? null,
      details: data.details ?? null,
      urgency: data.urgency,
      contactPhone: data.contactPhone,
    },
    select: bloodPostPublicSelect,
  });
};

export const findMatchingDonorBatch = async (
  bloodGroup: BloodGroup,
  excludeUserId: string,
  cursorId?: string,
  take: number = BLOOD_LIMITS.donorBatchSize,
) => {
  return await prisma.user.findMany({
    where: {
      id: { not: excludeUserId },
      bloodGroup,
      isRestricted: false,
      emailVerified: true,
    },
    select: { id: true },
    orderBy: { id: "asc" },
    take,
    ...(cursorId ? { cursor: { id: cursorId }, skip: 1 } : {}),
  });
};

export const getViewerReportedBloodPostIds = async (
  userId?: string,
): Promise<Set<string>> => {
  if (!userId) return new Set<string>();

  const reports = await prisma.contentReport.findMany({
    where: {
      reporterId: userId,
      status: "PENDING",
      targetType: "BLOOD_POST",
    },
    orderBy: { createdAt: "desc" },
    take: BLOOD_LIMITS.maxViewerPendingReports,
    select: { targetId: true },
  });

  return new Set(reports.map((report) => report.targetId));
};

export const hasPendingBloodReportByUser = async (
  postId: string,
  userId: string,
): Promise<boolean> => {
  const report = await prisma.contentReport.findUnique({
    where: {
      reporterId_targetType_targetId: {
        reporterId: userId,
        targetType: "BLOOD_POST",
        targetId: postId,
      },
    },
    select: { status: true },
  });

  return report?.status === "PENDING";
};

export const findBloodFeed = async (
  where: Prisma.BloodPostWhereInput = {},
  skip = 0,
  take: number = BLOOD_LIMITS.defaultLimit,
) => {
  return await prisma.bloodPost.findMany({
    where,
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    skip,
    take,
    select: {
      ...bloodPostPublicSelect,
      author: {
        select: bloodFeedAuthorSelect,
      },
      _count: {
        select: { responses: true },
      },
    },
  });
};

export const countBloodPosts = async (
  where: Prisma.BloodPostWhereInput = {},
) => {
  return await prisma.bloodPost.count({ where });
};

export const getBloodGlobalCountsRaw = async () => {
  const grouped = await prisma.bloodPost.groupBy({
    by: ["isFulfilled", "urgency"],
    where: { isHiddenByModeration: false },
    _count: { _all: true },
  });

  return aggregateBloodGlobalCounts(grouped);
};

export const countMyBloodPosts = async (userId?: string): Promise<number> => {
  if (!userId) return 0;
  return await prisma.bloodPost.count({
    where: { authorId: userId },
  });
};

export const findBloodPostWithDetails = async (id: string) => {
  return await prisma.bloodPost.findUnique({
    where: { id },
    select: {
      ...bloodPostPublicSelect,
      author: {
        select: bloodDetailUserSelect,
      },
      _count: {
        select: { responses: true },
      },
      responses: {
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
        take: BLOOD_LIMITS.maxDetailResponses,
        include: {
          responder: {
            select: bloodDetailUserSelect,
          },
        },
      },
    },
  });
};

export const createBloodResponseAtomic = async (
  postId: string,
  responderId: string,
  message?: string | null,
) => {
  try {
    return await prisma.$transaction(async (tx) => {
      const lockedPosts = await tx.$queryRaw<
        Array<{
          id: string;
          authorId: string;
          isFulfilled: boolean;
          isHiddenByModeration: boolean;
          bloodGroup: string;
        }>
      >`
        SELECT id, "authorId", "isFulfilled", "isHiddenByModeration", "bloodGroup"
        FROM "BloodPost"
        WHERE id = ${postId}
        FOR SHARE
      `;

      const post = lockedPosts[0];
      if (!post || post.isHiddenByModeration) {
        throw new AppError("Blood request not found.", 404);
      }

      if (post.isFulfilled) {
        throw new AppError(
          "This blood request has already been fulfilled. No more volunteers are needed.",
          400,
        );
      }

      if (post.authorId === responderId) {
        throw new AppError(
          "You cannot volunteer for your own blood request.",
          400,
        );
      }

      const response = await tx.bloodResponse.create({
        data: {
          postId,
          responderId,
          message: message ?? null,
        },
      });

      return { response, post };
    });
  } catch (err) {
    if (
      err instanceof Prisma.PrismaClientKnownRequestError &&
      err.code === "P2002"
    ) {
      throw new AppError("You have already responded to this request.", 409);
    }
    throw err;
  }
};

export const resolveBloodPostAtomic = async (
  postId: string,
  userId: string,
  role?: string,
) => {
  return await prisma.$transaction(async (tx) => {
    const lockedPosts = await tx.$queryRaw<LockedPublicBloodPost[]>`
      SELECT
        id,
        "authorId",
        "patientName",
        "patientCondition",
        details,
        "bloodGroup",
        "bagsNeeded",
        location,
        "hospitalName",
        "hospitalAddress",
        latitude,
        longitude,
        urgency,
        "contactPhone",
        "isFulfilled",
        "isHiddenByModeration",
        "createdAt"
      FROM "BloodPost"
      WHERE id = ${postId}
      FOR UPDATE
    `;

    const post = lockedPosts[0];
    if (!post) {
      throw new AppError("Blood request not found.", 404);
    }

    if (!canManageBloodPost(post, userId, role)) {
      throw new AppError(
        "You do not have permission to mark this request as fulfilled.",
        403,
      );
    }

    if (post.isHiddenByModeration && role !== "ADMIN") {
      throw new AppError(
        "This blood request is hidden by moderation and cannot be modified.",
        403,
      );
    }

    if (post.isFulfilled) {
      return { post, wasUpdated: false };
    }

    const updated = await tx.bloodPost.update({
      where: { id: postId },
      data: { isFulfilled: true },
      select: bloodPostPublicSelect,
    });

    return { post: updated, wasUpdated: true };
  });
};

export const deleteBloodPostAtomic = async (
  postId: string,
  userId: string,
  role?: string,
) => {
  return await prisma.$transaction(async (tx) => {
    const lockedPosts = await tx.$queryRaw<
      Array<{ id: string; authorId: string }>
    >`
      SELECT id, "authorId" FROM "BloodPost" WHERE id = ${postId} FOR UPDATE
    `;

    const post = lockedPosts[0];
    if (!post) {
      throw new AppError("Blood request not found.", 404);
    }

    if (!canManageBloodPost(post, userId, role)) {
      throw new AppError(
        "You do not have permission to delete this request.",
        403,
      );
    }

    await tx.contentReport.updateMany({
      where: {
        targetType: "BLOOD_POST",
        targetId: postId,
        status: "PENDING",
      },
      data: {
        status: "ACTIONED",
        reviewedById: role === "ADMIN" ? userId : null,
        reviewedAt: new Date(),
        adminNote: "Blood request deleted.",
      },
    });

    return await tx.bloodPost.delete({
      where: { id: postId },
      select: bloodPostPublicSelect,
    });
  });
};

export const createBloodReportInDb = async (params: {
  reporterId: string;
  postId: string;
  reason: CreateBloodReportPayload["reason"];
  details?: string | null;
}) => {
  try {
    return await prisma.$transaction(async (tx) => {
      const lockedPosts = await tx.$queryRaw<
        Array<{
          id: string;
          authorId: string;
          patientName: string;
          patientCondition: string;
          bloodGroup: string;
          location: string;
          details: string | null;
          isHiddenByModeration: boolean;
        }>
      >`
        SELECT
          id,
          "authorId",
          "patientName",
          "patientCondition",
          "bloodGroup",
          location,
          details,
          "isHiddenByModeration"
        FROM "BloodPost"
        WHERE id = ${params.postId}
        FOR UPDATE
      `;

      const post = lockedPosts[0];
      if (!post || post.isHiddenByModeration) {
        throw new AppError("Blood request not found.", 404);
      }

      if (post.authorId === params.reporterId) {
        throw new AppError("You cannot report your own blood request.", 400);
      }

      const existing = await tx.contentReport.findUnique({
        where: {
          reporterId_targetType_targetId: {
            reporterId: params.reporterId,
            targetType: "BLOOD_POST",
            targetId: params.postId,
          },
        },
        select: { id: true, status: true },
      });

      if (existing) {
        if (existing.status === "DISMISSED") {
          throw new AppError(
            "A moderator has already reviewed this blood request.",
            409,
          );
        }
        throw new AppError(
          "You have already reported this blood request.",
          409,
        );
      }

      const bloodSymbol = formatBloodGroupSymbol(post.bloodGroup);
      const snapshotTitle = `${bloodSymbol} Needed — ${post.patientName}`;
      const snapshotPreview = [
        post.patientCondition,
        post.location,
        post.details,
      ]
        .filter(Boolean)
        .join(" • ")
        .slice(0, 400);

      const report = await tx.contentReport.create({
        data: {
          reporterId: params.reporterId,
          targetType: "BLOOD_POST",
          targetId: params.postId,
          targetAuthorId: post.authorId,
          reason: params.reason,
          details: params.details ?? null,
          targetSnapshot: {
            postId: post.id,
            title: snapshotTitle,
            bloodGroup: post.bloodGroup,
            location: post.location,
            contentPreview: snapshotPreview,
          },
        },
      });

      // Safety policy: emergency blood requests are hidden only for the reporter
      // until an administrator reviews the report (never auto-hidden globally).
      return {
        reportId: report.id,
        autoHidden: false,
      };
    });
  } catch (err) {
    if (
      err instanceof Prisma.PrismaClientKnownRequestError &&
      err.code === "P2002"
    ) {
      throw new AppError(
        "You have already reported this blood request.",
        409,
      );
    }
    throw err;
  }
};

export const findUserById = async (id: string) => {
  return await prisma.user.findUnique({
    where: { id },
    select: {
      id: true,
      phoneNumber: true,
      bloodGroup: true,
      role: true,
      ugcTermsAcceptedAt: true,
    },
  });
};
