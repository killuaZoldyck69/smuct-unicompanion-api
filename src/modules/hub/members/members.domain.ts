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
