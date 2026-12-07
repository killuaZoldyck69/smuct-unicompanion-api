import { BloodGroup, Prisma } from "../../../generated/prisma/client";
import { appCache } from "../../lib/cache";
import { AppError } from "../../utils/AppError";
import { createNotifications } from "../notification/notification.service";
import {
  BLOOD_GLOBAL_COUNTS_CACHE_KEY,
  BLOOD_GLOBAL_COUNTS_TTL_SECONDS,
  BLOOD_LIMITS,
  evaluateBloodProfileCompleteness,
  formatBloodGroupSymbol,
  isBloodPostVisibleToViewer,
  maskPhoneNumber,
  normalizeBloodPagination,
  sanitizeBloodPostForViewer,
  truncateBloodNotificationLocation,
} from "./blood.domain";
import * as bloodRepository from "./blood.repository";
import {
  CreateBloodPostPayload,
  CreateBloodReportPayload,
  GetBloodFeedQueryParams,
  RespondBloodPostPayload,
} from "./blood.schema";

export { maskPhoneNumber };

export const invalidateBloodGlobalCountsCache = (): void => {
  appCache.del(BLOOD_GLOBAL_COUNTS_CACHE_KEY);
};

async function assertUserCanParticipateInBloodUgc(
  userId: string,
  actionLabel: string,
  role?: string,
) {
  const user = await bloodRepository.findUserById(userId);
  if (!user) {
    throw new AppError("User not found.", 404);
  }

  const effectiveRole = role ?? user.role;
  if (effectiveRole !== "ADMIN" && !user.ugcTermsAcceptedAt) {
    throw new AppError(
      `Please accept the Community Guidelines before ${actionLabel}.`,
      403,
      "UGC_TERMS_REQUIRED",
    );
  }

  const profileCheck = evaluateBloodProfileCompleteness(user);
  if (!profileCheck.valid) {
    throw new AppError(
      `Profile incomplete: You must have both a phone number and blood group filled in your profile before ${actionLabel}. Missing: ${profileCheck.missingFields.join(" and ")}.`,
      400,
    );
  }

  return user;
}

async function dispatchMatchingDonorNotifications(post: {
  id: string;
  authorId: string;
  bloodGroup: BloodGroup;
  location: string;
}): Promise<void> {
  try {
    const bloodSymbol = formatBloodGroupSymbol(post.bloodGroup);
    const locationPreview = truncateBloodNotificationLocation(post.location);
    let cursorId: string | undefined;

    while (true) {
      const donors = await bloodRepository.findMatchingDonorBatch(
        post.bloodGroup,
        post.authorId,
        cursorId,
        BLOOD_LIMITS.donorBatchSize,
      );

      if (donors.length === 0) break;

      await createNotifications(
        donors.map(({ id }) => id),
        {
          type: "BLOOD_REQUEST",
          title: "New blood request matching your group",
          body: `${bloodSymbol} blood is needed at ${locationPreview}.`,
          route: `/blood/${post.id}`,
          dedupeKey: `blood-request:${post.id}`,
        },
      );

      if (donors.length < BLOOD_LIMITS.donorBatchSize) break;
      cursorId = donors[donors.length - 1]?.id;
    }
  } catch (error) {
    console.error(
      JSON.stringify({
        level: "error",
        event: "blood.donor_notifications_failed",
        postId: post.id,
        errorType: error instanceof Error ? error.name : "UnknownError",
      }),
    );
  }
}

export const createBloodPostService = async (
  authorId: string,
  data: CreateBloodPostPayload,
  role?: string,
) => {
  await assertUserCanParticipateInBloodUgc(
    authorId,
    "submitting a blood request",
    role,
  );

  const post = await bloodRepository.createBloodPost(authorId, data);
  invalidateBloodGlobalCountsCache();

  // Dispatch matching donor notifications post-commit without blocking or failing the 201 response.
  void dispatchMatchingDonorNotifications(post);

  return post;
};

export const getBloodFeedService = async (
  query?: Partial<GetBloodFeedQueryParams>,
  userId?: string,
  viewerRole?: string,
) => {
  const { page, limit, skip } = normalizeBloodPagination(
    query?.page,
    query?.limit,
  );

  const where: Prisma.BloodPostWhereInput = {};

  if (query?.bloodGroup) {
    where.bloodGroup = query.bloodGroup;
  }

  if (query?.urgency) {
    where.urgency = query.urgency;
  }

  if (query?.isFulfilled !== undefined) {
    where.isFulfilled = query.isFulfilled === "true";
  }

  const isMyPosts = query?.myPosts === "true" && Boolean(userId);
  if (isMyPosts && userId) {
    where.authorId = userId;
  } else if (viewerRole !== "ADMIN") {
    where.isHiddenByModeration = false;
  }

  const searchKeyword =
    typeof query?.search === "string" ? query.search.trim() : undefined;
  if (searchKeyword) {
    where.OR = [
      { patientName: { contains: searchKeyword, mode: "insensitive" } },
      { patientCondition: { contains: searchKeyword, mode: "insensitive" } },
      { details: { contains: searchKeyword, mode: "insensitive" } },
      { location: { contains: searchKeyword, mode: "insensitive" } },
      { hospitalName: { contains: searchKeyword, mode: "insensitive" } },
      { hospitalAddress: { contains: searchKeyword, mode: "insensitive" } },
    ];
  }

  if (!isMyPosts && viewerRole !== "ADMIN" && userId) {
    const reportedPostIds =
      await bloodRepository.getViewerReportedBloodPostIds(userId);
    if (reportedPostIds.size > 0) {
      where.id = { notIn: [...reportedPostIds] };
    }
  }

  const [posts, globalCounts, myPosts] = await Promise.all([
    bloodRepository.findBloodFeed(where, skip, limit),
    appCache.getOrSet(
      BLOOD_GLOBAL_COUNTS_CACHE_KEY,
      () => bloodRepository.getBloodGlobalCountsRaw(),
      BLOOD_GLOBAL_COUNTS_TTL_SECONDS,
    ),
    bloodRepository.countMyBloodPosts(userId),
  ]);

  const total =
    page === 1 && posts.length < limit
      ? posts.length
      : await bloodRepository.countBloodPosts(where);
  const totalPages = Math.ceil(total / limit);

  return {
    data: posts,
    meta: {
      page,
      limit,
      total,
      totalPages,
      hasMore: page < totalPages,
      counts: {
        ...globalCounts,
        myPosts,
      },
    },
  };
};

export const getBloodPostByIdService = async (
  id: string,
  viewerUserId?: string,
  viewerRole?: string,
) => {
  const post = await bloodRepository.findBloodPostWithDetails(id);

  if (
    !post ||
    !isBloodPostVisibleToViewer(post, viewerUserId, viewerRole)
  ) {
    throw new AppError("Blood request not found.", 404);
  }

  if (
    viewerUserId &&
    viewerRole !== "ADMIN" &&
    post.authorId !== viewerUserId
  ) {
    const hasReported = await bloodRepository.hasPendingBloodReportByUser(
      id,
      viewerUserId,
    );
    if (hasReported) {
      throw new AppError("Blood request not found.", 404);
    }
  }

  return sanitizeBloodPostForViewer(post, viewerUserId, viewerRole);
};

export const respondToBloodPostService = async (
  postId: string,
  responderId: string,
  data: RespondBloodPostPayload,
  role?: string,
) => {
  await assertUserCanParticipateInBloodUgc(
    responderId,
    "volunteering for a blood request",
    role,
  );

  const { response, post } = await bloodRepository.createBloodResponseAtomic(
    postId,
    responderId,
    data.message,
  );

  const bloodSymbol = formatBloodGroupSymbol(post.bloodGroup);
  void createNotifications([post.authorId], {
    type: "BLOOD_RESPONSE",
    title: "Someone responded to your blood request",
    body: `A donor responded to your ${bloodSymbol} blood request.`,
    route: `/blood/${post.id}`,
    dedupeKey: `blood-response:${response.id}`,
  }).catch((error) => {
    console.error(
      JSON.stringify({
        level: "error",
        event: "blood.response_notification_failed",
        postId: post.id,
        errorType: error instanceof Error ? error.name : "UnknownError",
      }),
    );
  });

  return response;
};

export const resolveBloodPostService = async (
  postId: string,
  userId: string,
  role?: string,
) => {
  const { post, wasUpdated } = await bloodRepository.resolveBloodPostAtomic(
    postId,
    userId,
    role,
  );
  if (wasUpdated) {
    invalidateBloodGlobalCountsCache();
  }
  return post;
};

export const deleteBloodPostService = async (
  postId: string,
  userId: string,
  role?: string,
) => {
  const deleted = await bloodRepository.deleteBloodPostAtomic(
    postId,
    userId,
    role,
  );
  invalidateBloodGlobalCountsCache();
  return deleted;
};

export const reportBloodPostService = async (
  postId: string,
  reporterId: string,
  payload: CreateBloodReportPayload,
) => {
  return await bloodRepository.createBloodReportInDb({
    reporterId,
    postId,
    reason: payload.reason,
    details: payload.details,
  });
};
