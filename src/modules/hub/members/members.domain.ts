import { AppError } from "../../../utils/AppError";

export interface RedactableMember {
  userId?: string;
  role?: string;
  user?: {
    id?: string;
    role?: string;
    phoneNumber?: string | null;
    googleDriveConnected?: boolean;
    googleDriveEmail?: string | null;
  } | null;
}

/**
 * Applies role-based privacy rules for hub members without mutating cached objects:
 * - Phone numbers: Teacher numbers are visible to all hub members; student numbers are
 *   visible only to TEACHER, ADMIN, CR, or the student themselves.
 * - Google Drive email: `googleDriveConnected` stays visible to all members, while
 *   `googleDriveEmail` is visible only to TEACHER, ADMIN, CR, or the member themselves
 *   (and normalized to null whenever `googleDriveConnected` is false).
 */
export function redactMemberPhoneNumbersForViewer<T extends RedactableMember>(
  members: readonly T[],
  viewerRole: string,
  viewerUserId: string,
): T[] {
  const isPrivilegedViewer =
    viewerRole === "TEACHER" ||
    viewerRole === "ADMIN" ||
    viewerRole === "CR";

  return members.map((member) => {
    if (!member.user) {
      return member;
    }

    const memberUserId = member.userId ?? member.user.id;
    const isTeacherMember =
      member.role === "TEACHER" || member.user.role === "TEACHER";
    const isSelf = Boolean(viewerUserId && memberUserId === viewerUserId);

    const normalizedDriveEmail = member.user.googleDriveConnected
      ? (member.user.googleDriveEmail ?? null)
      : null;

    const canViewPhone = isPrivilegedViewer || isTeacherMember || isSelf;
    const canViewDriveEmail = isPrivilegedViewer || isSelf;

    const nextPhone = canViewPhone ? member.user.phoneNumber : null;
    const nextDriveEmail = canViewDriveEmail ? normalizedDriveEmail : null;

    if (
      nextPhone === member.user.phoneNumber &&
      nextDriveEmail === member.user.googleDriveEmail
    ) {
      return member;
    }

    return {
      ...member,
      user: {
        ...member.user,
        phoneNumber: nextPhone,
        googleDriveEmail: nextDriveEmail,
      },
    };
  });
}

/**
 * Mirrors verifyHubRole effective role resolution for an active hub member row:
 * global TEACHER / global CR profiles elevate a STUDENT hub row inside transactions.
 */
export function resolveEffectiveMemberRole(
  memberRole: string,
  userRole?: string | null,
  isGlobalCR?: boolean,
): string {
  if (memberRole === "STUDENT") {
    if (userRole === "TEACHER") return "TEACHER";
    if (isGlobalCR) return "CR";
  }
  return memberRole;
}

export function assertCanModifyMemberRole(params: {
  requesterUserId: string;
  requesterRole: string;
  targetUserId: string;
  targetHubRole: string;
  targetUserRole?: string | null;
  newRole: string;
}): void {
  if (params.targetUserId === params.requesterUserId) {
    throw new AppError("You cannot change your own role in this hub.", 403);
  }
  if (params.newRole === "TEACHER" && params.targetUserRole !== "TEACHER") {
    throw new AppError(
      "Only users with a Teacher account can be course instructors.",
      403,
    );
  }
  if (params.targetHubRole === "TEACHER" || params.targetUserRole === "TEACHER") {
    throw new AppError(
      "A Teacher account must retain the course instructor role.",
      403,
    );
  }
  if (params.requesterRole === "CR" && params.targetHubRole === "CR") {
    throw new AppError(
      "Class Representatives cannot modify another Class Representative.",
      403,
    );
  }
}

export function assertCanRemoveOtherMember(params: {
  requesterRole: string;
  targetHubRole: string;
  targetUserRole?: string | null;
}): void {
  if (params.targetHubRole === "TEACHER" || params.targetUserRole === "TEACHER") {
    throw new AppError(
      "Course instructors cannot be removed by others; instructors can only leave voluntarily.",
      403,
    );
  }
  if (params.requesterRole === "CR" && params.targetHubRole === "CR") {
    throw new AppError(
      "Class Representatives cannot remove another Class Representative.",
      403,
    );
  }
}
