import type { ComplaintStatus } from "../../../generated/prisma/enums";

export const COMPLAINT_CATEGORIES = [
  "Facilities",
  "Academic",
  "Hostel",
  "IT Support",
  "Administrative",
  "Other",
] as const;

export type ComplaintCategory = (typeof COMPLAINT_CATEGORIES)[number];

export const COMPLAINT_LIMITS = {
  titleMin: 3,
  titleMax: 150,
  descriptionMin: 10,
  descriptionMax: 1000,
  adminRemarksMax: 1000,
  categoryMax: 50,
  searchMax: 100,
  defaultLimit: 20,
  maxLimit: 50,
  maxPage: 200,
} as const;

export const normalizeComplaintCategory = (
  value: string,
): ComplaintCategory | null => {
  const collapsed = value.trim().replace(/\s+/g, " ").toLowerCase();
  if (!collapsed) return null;

  for (const canonical of COMPLAINT_CATEGORIES) {
    if (canonical.toLowerCase() === collapsed) {
      return canonical;
    }
  }

  return null;
};

/**
 * Sanitizes anonymous complaints to protect complainant identity.
 * If the complaint is anonymous, `user` and `userId` are never revealed
 * unless the requester is the original creator viewing their own item.
 */
export const sanitizeComplaint = <
  T extends {
    userId: string | null;
    isAnonymous: boolean;
    user?: unknown | null;
  },
>(
  complaint: T,
  requesterUserId?: string,
): T => {
  if (!complaint) return complaint;
  const sanitized = { ...complaint };

  if (sanitized.isAnonymous && requesterUserId !== sanitized.userId) {
    sanitized.userId = null;
    if ("user" in sanitized) {
      sanitized.user = null;
    }
  }

  return sanitized;
};

export type StatusTransitionValidation =
  | { valid: true }
  | { valid: false; message: string };

export const validateComplaintStatusTransition = (
  currentStatus: ComplaintStatus,
  newStatus: ComplaintStatus,
): StatusTransitionValidation => {
  if (currentStatus === newStatus) {
    return {
      valid: false,
      message: `Complaint is already ${newStatus.toLowerCase()}`,
    };
  }

  switch (currentStatus) {
    case "PENDING":
      if (newStatus === "RESOLVED") {
        return {
          valid: false,
          message:
            "A pending complaint must first be accepted before it can be resolved",
        };
      }
      if (newStatus !== "ACCEPTED" && newStatus !== "REJECTED") {
        return {
          valid: false,
          message: `Invalid status transition from PENDING to ${newStatus}`,
        };
      }
      return { valid: true };

    case "ACCEPTED":
      if (newStatus === "PENDING") {
        return {
          valid: false,
          message: "Cannot revert an accepted complaint back to pending",
        };
      }
      if (newStatus !== "RESOLVED" && newStatus !== "REJECTED") {
        return {
          valid: false,
          message: `Invalid status transition from ACCEPTED to ${newStatus}`,
        };
      }
      return { valid: true };

    case "RESOLVED":
      return {
        valid: false,
        message: "Resolved complaints cannot undergo further status transitions",
      };

    case "REJECTED":
      return {
        valid: false,
        message: "Rejected complaints cannot undergo further status transitions",
      };

    default:
      return {
        valid: false,
        message: "Invalid complaint status",
      };
  }
};

export interface ComplaintStatsSummary {
  all: number;
  pending: number;
  accepted: number;
  resolved: number;
  rejected: number;
}

export const buildComplaintStatsFromGroups = (
  groups: Array<{ status: ComplaintStatus; _count: { _all: number } }>,
): ComplaintStatsSummary => {
  let pending = 0;
  let accepted = 0;
  let resolved = 0;
  let rejected = 0;

  for (const group of groups) {
    const count = group._count._all;
    switch (group.status) {
      case "PENDING":
        pending += count;
        break;
      case "ACCEPTED":
        accepted += count;
        break;
      case "RESOLVED":
        resolved += count;
        break;
      case "REJECTED":
        rejected += count;
        break;
    }
  }

  return {
    all: pending + accepted + resolved + rejected,
    pending,
    accepted,
    resolved,
    rejected,
  };
};

export const buildCategoryCountsFromGroups = (
  groups: Array<{ category: string; _count: { _all: number } }>,
): Record<string, number> => {
  const countsByLower = new Map<string, { label: string; count: number }>();

  for (const group of groups) {
    const trimmed = group.category.trim();
    if (!trimmed) continue;

    const canonical = normalizeComplaintCategory(trimmed);
    const label = canonical ?? trimmed;
    const key = label.toLowerCase();
    const existing = countsByLower.get(key);

    if (existing) {
      existing.count += group._count._all;
    } else {
      countsByLower.set(key, { label, count: group._count._all });
    }
  }

  const result: Record<string, number> = {};
  for (const entry of countsByLower.values()) {
    result[entry.label] = entry.count;
  }
  return result;
};
