export interface RedactableMember {
  userId?: string;
  role?: string;
  user?: {
    id?: string;
    role?: string;
    phoneNumber?: string | null;
  } | null;
}

/**
 * Keeps teacher phone numbers visible to all hub members and restricts student
 * phone numbers so only TEACHER, ADMIN, CR, or the student themselves receive them.
 * Never mutates cached member arrays or objects.
 */
export function redactMemberPhoneNumbersForViewer<T extends RedactableMember>(
  members: readonly T[],
  viewerRole: string,
  viewerUserId: string,
): T[] {
  if (
    viewerRole === "TEACHER" ||
    viewerRole === "ADMIN" ||
    viewerRole === "CR"
  ) {
    return [...members];
  }

  return members.map((member) => {
    const memberUserId = member.userId ?? member.user?.id;
    const isTeacherMember =
      member.role === "TEACHER" || member.user?.role === "TEACHER";
    const isSelf = Boolean(viewerUserId && memberUserId === viewerUserId);

    if (isTeacherMember || isSelf || !member.user) {
      return member;
    }

    return {
      ...member,
      user: {
        ...member.user,
        phoneNumber: null,
      },
    };
  });
}
