/**
 * Blood Requests Pure Domain Helpers, Limits, Projections & Privacy Rules
 */

export const BLOOD_URGENCY_VALUES = ["High", "Medium", "Standard"] as const;
export type BloodUrgency = (typeof BLOOD_URGENCY_VALUES)[number];

export const BLOOD_LIMITS = {
  patientNameMin: 2,
  patientNameMax: 100,
  patientConditionMin: 3,
  patientConditionMax: 150,
  bagsMin: 1,
  bagsMax: 20,
  locationMin: 2,
  locationMax: 300,
  hospitalNameMax: 150,
  hospitalAddressMax: 300,
  detailsMax: 1000,
  messageMax: 500,
  reportDetailsMax: 500,
  searchMax: 100,
  defaultLimit: 20,
  maxLimit: 50,
  maxPage: 200,
  maxDetailResponses: 100,
  maxViewerPendingReports: 200,
  donorBatchSize: 500,
  notificationLocationMax: 120,
} as const;

export const BLOOD_GLOBAL_COUNTS_CACHE_KEY = "blood:global-counts";
export const BLOOD_GLOBAL_COUNTS_TTL_SECONDS = 30;

const URGENCY_LOOKUP: Record<string, BloodUrgency> = {
  high: "High",
  medium: "Medium",
  standard: "Standard",
};

const BLOOD_GROUP_SYMBOL_MAP: Record<string, string> = {
  A_POSITIVE: "A+",
  A_NEGATIVE: "A-",
  B_POSITIVE: "B+",
  B_NEGATIVE: "B-",
  AB_POSITIVE: "AB+",
  AB_NEGATIVE: "AB-",
  O_POSITIVE: "O+",
  O_NEGATIVE: "O-",
};

/**
 * Normalizes urgency input case-insensitively into the canonical BloodUrgency literal.
 */
export function normalizeBloodUrgency(raw: string): BloodUrgency | null {
  const normalized = raw.trim().toLowerCase();
  if (!normalized) return null;
  return URGENCY_LOOKUP[normalized] ?? null;
}

/**
 * Formats a Prisma BloodGroup enum value (e.g. O_POSITIVE) into human-readable symbol (O+).
 */
export function formatBloodGroupSymbol(group: string): string {
  return BLOOD_GROUP_SYMBOL_MAP[group] ?? group.replace(/_/g, " ");
}

/**
 * Normalizes feed pagination bounds into safe page, limit, and SQL skip offsets.
 */
export function normalizeBloodPagination(
  page?: number | string,
  limit?: number | string,
): { page: number; limit: number; skip: number } {
  const safePage = Math.max(
    1,
    Math.min(BLOOD_LIMITS.maxPage, Number(page) || 1),
  );
  const safeLimit = Math.max(
    1,
    Math.min(
      BLOOD_LIMITS.maxLimit,
      Number(limit) || BLOOD_LIMITS.defaultLimit,
    ),
  );
  return {
    page: safePage,
    limit: safeLimit,
    skip: (safePage - 1) * safeLimit,
  };
}

/**
 * Collapses whitespace and bounds location text for push/in-app notification bodies.
 */
export function truncateBloodNotificationLocation(location: string): string {
  const collapsed = location.trim().replace(/\s+/g, " ");
  if (collapsed.length <= BLOOD_LIMITS.notificationLocationMax) {
    return collapsed;
  }
  return `${collapsed.slice(0, BLOOD_LIMITS.notificationLocationMax - 1).trimEnd()}…`;
}

/**
 * Masks personal phone numbers for third-party viewers while preserving prefix/suffix context.
 */
export function maskPhoneNumber(phone?: string | null): string | null {
  if (!phone) return null;
  const trimmed = phone.trim();
  if (!trimmed) return null;
  if (trimmed.length <= 5) return "***";
  return `${trimmed.slice(0, 3)}****${trimmed.slice(-3)}`;
}

/**
 * Evaluates whether a user profile has the phone number and blood group required for blood actions.
 */
export function evaluateBloodProfileCompleteness(user: {
  phoneNumber?: string | null;
  bloodGroup?: string | null;
}): { valid: boolean; missingFields: string[] } {
  const missingFields: string[] = [];
  if (!user.phoneNumber || !user.phoneNumber.trim()) {
    missingFields.push("phone number");
  }
  if (!user.bloodGroup) {
    missingFields.push("blood group");
  }

  return {
    valid: missingFields.length === 0,
    missingFields,
  };
}

/**
 * Only the post author or a system administrator may resolve or delete a blood request.
 */
export function canManageBloodPost(
  post: { authorId: string },
  userId: string,
  role?: string,
): boolean {
  return post.authorId === userId || role === "ADMIN";
}

/**
 * Hidden blood requests remain accessible only to admins and the post author.
 */
export function isBloodPostVisibleToViewer(
  post: { authorId: string; isHiddenByModeration: boolean },
  viewerUserId?: string,
  viewerRole?: string,
): boolean {
  return (
    !post.isHiddenByModeration ||
    viewerRole === "ADMIN" ||
    Boolean(viewerUserId && post.authorId === viewerUserId)
  );
}

/**
 * Aggregates groupBy (isFulfilled, urgency) rows into global Blood Bank summary counts.
 */
export function aggregateBloodGlobalCounts(
  grouped: Array<{
    isFulfilled: boolean;
    urgency: string;
    _count: { _all: number };
  }>,
): {
  total: number;
  active: number;
  urgent: number;
  fulfilled: number;
} {
  let total = 0;
  let active = 0;
  let urgent = 0;
  let fulfilled = 0;

  for (const row of grouped) {
    const count = row._count._all;
    total += count;
    if (row.isFulfilled) {
      fulfilled += count;
    } else {
      active += count;
      if (row.urgency === "High") {
        urgent += count;
      }
    }
  }

  return { total, active, urgent, fulfilled };
}

/**
 * Public scalar BloodPost projection (omits internal moderation timestamp hiddenAt).
 */
export const bloodPostPublicSelect = {
  id: true,
  authorId: true,
  patientName: true,
  patientCondition: true,
  details: true,
  bloodGroup: true,
  bagsNeeded: true,
  location: true,
  hospitalName: true,
  hospitalAddress: true,
  latitude: true,
  longitude: true,
  urgency: true,
  contactPhone: true,
  isFulfilled: true,
  isHiddenByModeration: true,
  createdAt: true,
} as const;

/**
 * Minimal feed author projection (omits PII such as studentId, teacherId, email, phoneNumber).
 */
export const bloodFeedAuthorSelect = {
  id: true,
  name: true,
  image: true,
  role: true,
  studentProfile: {
    select: {
      department: true,
    },
  },
  teacherProfile: {
    select: {
      department: true,
      designation: true,
    },
  },
} as const;

/**
 * Targeted detail user projection for blood post author and volunteer responders.
 * Deliberately excludes studentId, teacherId, email, social links, skills, and qualifications.
 */
export const bloodDetailUserSelect = {
  id: true,
  name: true,
  image: true,
  role: true,
  bloodGroup: true,
  phoneNumber: true,
  studentProfile: {
    select: {
      department: true,
      batch: true,
      currentSemester: true,
      section: true,
    },
  },
  teacherProfile: {
    select: {
      department: true,
      designation: true,
      officeRoom: true,
    },
  },
} as const;

type DetailUserWithPhone = {
  id: string;
  phoneNumber: string | null;
};

type DetailResponseShape<TUser extends DetailUserWithPhone> = {
  responderId: string;
  responder: TUser | null;
};

type DetailPostShape<
  TAuthor extends DetailUserWithPhone,
  TResponse extends DetailResponseShape<TAuthor>,
> = {
  authorId: string;
  author: TAuthor | null;
  responses: TResponse[];
};

/**
 * Masks both author and volunteer personal phone numbers for third-party viewers while setting canContact.
 */
export function sanitizeBloodPostForViewer<
  TAuthor extends DetailUserWithPhone,
  TResponse extends DetailResponseShape<TAuthor>,
  TPost extends DetailPostShape<TAuthor, TResponse>,
>(
  post: TPost,
  viewerUserId?: string,
  viewerRole?: string,
): Omit<TPost, "author" | "responses"> & {
  author: (TAuthor & { canContact: boolean }) | null;
  responses: Array<
    Omit<TResponse, "responder"> & {
      responder: (TAuthor & { canContact: boolean }) | null;
    }
  >;
} {
  const isAuthor = Boolean(viewerUserId && post.authorId === viewerUserId);
  const isAdmin = viewerRole === "ADMIN";
  const canViewAuthorContact = isAuthor || isAdmin;

  const sanitizedAuthor = post.author
    ? {
        ...post.author,
        phoneNumber: canViewAuthorContact
          ? post.author.phoneNumber
          : maskPhoneNumber(post.author.phoneNumber),
        canContact: canViewAuthorContact,
      }
    : null;

  const sanitizedResponses = post.responses.map((response) => {
    const isSelf = Boolean(
      viewerUserId && response.responderId === viewerUserId,
    );
    const canViewResponderContact = isAuthor || isAdmin || isSelf;

    return {
      ...response,
      responder: response.responder
        ? {
            ...response.responder,
            phoneNumber: canViewResponderContact
              ? response.responder.phoneNumber
              : maskPhoneNumber(response.responder.phoneNumber),
            canContact: canViewResponderContact,
          }
        : null,
    };
  });

  return {
    ...post,
    author: sanitizedAuthor,
    responses: sanitizedResponses,
  };
}
