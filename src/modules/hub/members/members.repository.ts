import { Prisma } from "../../../../generated/prisma/client";
import { prisma } from "../../../lib/prisma";
import { AppError } from "../../../utils/AppError";
import { HubRole } from "../../../constants/enums";

export const MAX_HUB_MEMBERS_LIST = 300;

async function assertActiveHubLocked(
  tx: Prisma.TransactionClient,
  hubId: string,
  archivedMessage: string,
): Promise<void> {
  const [lockedHub] = await tx.$queryRaw<
    Array<{ id: string; isArchived: boolean }>
  >`
    SELECT id, "isArchived"
    FROM "CourseHub"
    WHERE id = ${hubId}
    FOR UPDATE
  `;

  if (!lockedHub) {
    throw new AppError("Course Hub not found.", 404);
  }
  if (lockedHub.isArchived) {
    throw new AppError(archivedMessage, 400);
  }
}

export const findActiveMemberByHubAndId = (
  hubId: string,
  memberId: string,
) =>
  prisma.hubMember.findFirst({
    where: { id: memberId, hubId, isActive: true },
    select: {
      id: true,
      userId: true,
      hubId: true,
      role: true,
      isActive: true,
      user: {
        select: {
          id: true,
          name: true,
          role: true,
        },
      },
    },
  });

export const updateMemberRoleAtomic = (
  hubId: string,
  memberId: string,
  role: HubRole,
  requesterRole: string,
  requesterUserId: string,
) =>
  prisma.$transaction(async (tx) => {
    await assertActiveHubLocked(
      tx,
      hubId,
      "Archived course hubs cannot modify member roles.",
    );

    const target = await tx.hubMember.findFirst({
      where: { id: memberId, hubId, isActive: true },
      select: {
        id: true,
        userId: true,
        role: true,
        user: { select: { role: true } },
      },
    });
    if (!target) {
      throw new AppError("Member not found in this course hub.", 404);
    }
    if (target.userId === requesterUserId) {
      throw new AppError("You cannot change your own role in this hub.", 403);
    }
    if (role === "TEACHER" && target.user.role !== "TEACHER") {
      throw new AppError(
        "Only users with a Teacher account can be course instructors.",
        403,
      );
    }
    if (target.role === "TEACHER" || target.user.role === "TEACHER") {
      throw new AppError(
        "A Teacher account must retain the course instructor role.",
        403,
      );
    }
    if (requesterRole === "CR" && target.role === "CR") {
      throw new AppError(
        "Class Representatives cannot modify another Class Representative.",
        403,
      );
    }

    const result = await tx.hubMember.updateMany({
      where: { id: memberId, hubId, isActive: true },
      data: { role },
    });
    if (result.count === 0) {
      throw new AppError("Member not found in this course hub.", 404);
    }

    return tx.hubMember.findUniqueOrThrow({ where: { id: memberId } });
  });

export const deactivateMemberAtomic = (
  hubId: string,
  memberId: string,
  requesterRole: string,
  requesterUserId: string,
) =>
  prisma.$transaction(async (tx) => {
    await assertActiveHubLocked(
      tx,
      hubId,
      "Archived course hubs cannot remove members.",
    );

    const target = await tx.hubMember.findFirst({
      where: { id: memberId, hubId, isActive: true },
      select: {
        id: true,
        userId: true,
        role: true,
        user: { select: { role: true } },
      },
    });
    if (!target) {
      throw new AppError("Member not found in this course hub.", 404);
    }
    if (target.userId !== requesterUserId) {
      if (target.role === "TEACHER" || target.user.role === "TEACHER") {
        throw new AppError(
          "Course instructors cannot be removed by others; instructors can only leave voluntarily.",
          403,
        );
      }
      if (requesterRole === "CR" && target.role === "CR") {
        throw new AppError(
          "Class Representatives cannot remove another Class Representative.",
          403,
        );
      }
    }

    const result = await tx.hubMember.updateMany({
      where: { id: memberId, hubId, isActive: true },
      data: { isActive: false },
    });
    if (result.count === 0) {
      throw new AppError("Member not found in this course hub.", 404);
    }
  });

/**
 * Atomically verifies that the last active instructor cannot abandon an existing hub,
 * then hard-deletes the user's own membership row so voluntary rejoin via joinCode remains possible.
 */
export const leaveHubMemberAtomic = (
  hubId: string,
  memberId: string,
  isTeacher: boolean,
) =>
  prisma.$transaction(async (tx) => {
    const [lockedHub] = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT id
      FROM "CourseHub"
      WHERE id = ${hubId}
      FOR UPDATE
    `;

    if (!lockedHub) {
      throw new AppError("Course Hub not found.", 404);
    }

    if (isTeacher) {
      const activeTeacherCount = await tx.hubMember.count({
        where: {
          hubId,
          role: HubRole.TEACHER,
          isActive: true,
        },
      });
      if (activeTeacherCount <= 1) {
        throw new AppError(
          "You are the only instructor in this course hub. Delete or archive the hub instead of leaving.",
          400,
        );
      }
    }

    const deleted = await tx.hubMember.deleteMany({
      where: { id: memberId, hubId, isActive: true },
    });
    if (deleted.count === 0) {
      throw new AppError("Member not found in this course hub.", 404);
    }
  });

export const findMembersByHubId = (hubId: string) =>
  prisma.hubMember.findMany({
    where: { hubId, isActive: true },
    orderBy: { id: "asc" as const },
    take: MAX_HUB_MEMBERS_LIST,
    include: {
      user: {
        select: {
          id: true,
          name: true,
          image: true,
          role: true,
          googleDriveConnected: true,
          email: true,
          phoneNumber: true,
          studentProfile: {
            select: {
              studentId: true,
              department: true,
              batch: true,
              currentSemester: true,
              section: true,
              program: true,
            },
          },
          teacherProfile: {
            select: {
              teacherId: true,
              department: true,
              designation: true,
              faculty: true,
              officeRoom: true,
              consultationSlots: true,
            },
          },
        },
      },
    },
  });
