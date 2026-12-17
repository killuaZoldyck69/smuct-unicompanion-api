import { Prisma } from "../../../../generated/prisma/client";
import { prisma } from "../../../lib/prisma";
import { AppError } from "../../../utils/AppError";
import { MAX_HUB_REVIEWS_LIST } from "./reviews.domain";

const reviewSelect = {
  id: true,
  rating: true,
  comment: true,
  isAnonymous: true,
  answers: true,
  createdAt: true,
  updatedAt: true,
} satisfies Prisma.CourseReviewSelect;

async function lockActiveHubForReview(
  tx: Prisma.TransactionClient,
  hubId: string,
  archivedMessage: string,
): Promise<{ id: string; isArchived: boolean; isReviewOpen: boolean }> {
  const [lockedHub] = await tx.$queryRaw<
    Array<{ id: string; isArchived: boolean; isReviewOpen: boolean }>
  >`
    SELECT id, "isArchived", "isReviewOpen"
    FROM "CourseHub"
    WHERE id = ${hubId}
    FOR UPDATE
  `;

  if (!lockedHub) {
    throw new AppError("Course hub not found", 404);
  }
  if (lockedHub.isArchived) {
    throw new AppError(archivedMessage, 400);
  }
  return lockedHub;
}

async function assertHubMemberRoleLocked(
  tx: Prisma.TransactionClient,
  userId: string,
  hubId: string,
  allowedRoles: ReadonlyArray<"TEACHER" | "CR" | "STUDENT">,
): Promise<{ role: string }> {
  const [member] = await tx.$queryRaw<
    Array<{ role: string; isActive: boolean }>
  >`
    SELECT role::text AS role, "isActive"
    FROM "HubMember"
    WHERE "hubId" = ${hubId} AND "userId" = ${userId}
    FOR SHARE
  `;

  if (!member || !member.isActive) {
    throw new AppError("You are not a member of this Course Hub.", 403);
  }
  if (!allowedRoles.includes(member.role as "TEACHER" | "CR" | "STUDENT")) {
    throw new AppError("Insufficient permissions for this action.", 403);
  }
  return member;
}

export const findHubById = (hubId: string) =>
  prisma.courseHub.findUnique({
    where: { id: hubId },
    select: {
      id: true,
      isReviewOpen: true,
      reviewQuestions: true,
      isArchived: true,
    },
  });

export const findExistingReview = (hubId: string, studentId: string) =>
  prisma.courseReview.findUnique({
    where: { hubId_studentId: { hubId, studentId } },
    select: reviewSelect,
  });

export const updateHubReviewSettingsAtomic = (
  userId: string,
  hubId: string,
  data: { isReviewOpen: boolean; reviewQuestions: string[] },
  archivedMessage: string,
) =>
  prisma.$transaction(async (tx) => {
    const lockedHub = await lockActiveHubForReview(tx, hubId, archivedMessage);
    await assertHubMemberRoleLocked(tx, userId, hubId, ["TEACHER"]);
    const updatedHub = await tx.courseHub.update({
      where: { id: hubId },
      data: {
        isReviewOpen: data.isReviewOpen,
        reviewQuestions: data.reviewQuestions,
      },
      select: {
        id: true,
        isReviewOpen: true,
        reviewQuestions: true,
        isArchived: true,
      },
    });
    return {
      wasReviewOpen: Boolean(lockedHub.isReviewOpen),
      updatedHub,
    };
  });

export const createCourseReviewAtomic = (
  hubId: string,
  studentId: string,
  data: {
    rating: number;
    comment: string | null;
    answers: Record<string, string> | null;
  },
  archivedMessage: string,
) =>
  prisma.$transaction(async (tx) => {
    const lockedHub = await lockActiveHubForReview(tx, hubId, archivedMessage);
    await assertHubMemberRoleLocked(tx, studentId, hubId, ["STUDENT", "CR"]);
    if (!lockedHub.isReviewOpen) {
      throw new AppError(
        "Review submission is currently closed for this hub.",
        403,
      );
    }

    const existing = await tx.courseReview.findUnique({
      where: { hubId_studentId: { hubId, studentId } },
      select: { id: true },
    });
    if (existing) {
      throw new AppError(
        "You have already submitted a review for this course.",
        409,
      );
    }

    return tx.courseReview.create({
      data: {
        hubId,
        studentId,
        rating: data.rating,
        comment: data.comment,
        isAnonymous: true,
        answers:
          data.answers === null
            ? Prisma.JsonNull
            : (data.answers as Prisma.InputJsonValue),
      },
      select: reviewSelect,
    });
  });

export const updateCourseReviewAtomic = (
  hubId: string,
  studentId: string,
  data: {
    rating?: number;
    comment?: string | null;
    answers?: Record<string, string> | null;
  },
  archivedMessage: string,
) =>
  prisma.$transaction(async (tx) => {
    const lockedHub = await lockActiveHubForReview(tx, hubId, archivedMessage);
    await assertHubMemberRoleLocked(tx, studentId, hubId, ["STUDENT", "CR"]);
    if (!lockedHub.isReviewOpen) {
      throw new AppError(
        "Review editing is closed because evaluations are no longer open for this hub.",
        403,
      );
    }

    const existing = await tx.courseReview.findUnique({
      where: { hubId_studentId: { hubId, studentId } },
      select: { id: true },
    });
    if (!existing) {
      throw new AppError(
        "Review not found or you have not submitted a review yet.",
        404,
      );
    }

    return tx.courseReview.update({
      where: { hubId_studentId: { hubId, studentId } },
      data: {
        ...(data.rating !== undefined ? { rating: data.rating } : {}),
        ...(data.comment !== undefined ? { comment: data.comment } : {}),
        ...(data.answers !== undefined
          ? {
              answers:
                data.answers === null
                  ? Prisma.JsonNull
                  : (data.answers as Prisma.InputJsonValue),
            }
          : {}),
        isAnonymous: true,
      },
      select: reviewSelect,
    });
  });

export const deleteCourseReviewAtomic = (
  hubId: string,
  studentId: string,
  archivedMessage: string,
) =>
  prisma.$transaction(async (tx) => {
    await lockActiveHubForReview(tx, hubId, archivedMessage);
    await assertHubMemberRoleLocked(tx, studentId, hubId, ["STUDENT", "CR"]);

    const deleted = await tx.courseReview.deleteMany({
      where: { hubId, studentId },
    });
    if (deleted.count === 0) {
      throw new AppError("Review not found.", 404);
    }
  });

// Strictly omit student/author PII so identity never leaves Postgres on public review reads.
export const findReviewsByHubId = (hubId: string) =>
  prisma.courseReview.findMany({
    where: { hubId },
    select: {
      id: true,
      rating: true,
      comment: true,
      isAnonymous: true,
      answers: true,
      createdAt: true,
    },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take: MAX_HUB_REVIEWS_LIST,
  });
