import { Prisma } from "../../../../generated/prisma/client";
import { prisma } from "../../../lib/prisma";
import { AppError } from "../../../utils/AppError";
import { HubRole } from "../../../constants/enums";
import { hubMemberUserSelect } from "../hub.repository";
import {
  assertCanModifyMemberRole,
  assertCanRemoveOtherMember,
  resolveEffectiveMemberRole,
} from "./members.domain";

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

async function verifyActiveManagerLocked(
  tx: Prisma.TransactionClient,
  hubId: string,
  requesterUserId: string,
): Promise<string> {
  const requester = await tx.hubMember.findUnique({
    where: { userId_hubId: { userId: requesterUserId, hubId } },
    select: {
      isActive: true,
      role: true,
      user: {
        select: {
          role: true,
          isRestricted: true,
          studentProfile: { select: { isCR: true } },
        },
      },
    },
  });
  if (!requester || !requester.isActive || requester.user.isRestricted) {
    throw new AppError(
      "You do not have permission to perform this action in this hub.",
      403,
    );
  }
  const effectiveRole = resolveEffectiveMemberRole(
    requester.role,
    requester.user.role,
    requester.user.studentProfile?.isCR,
  );
  if (effectiveRole !== HubRole.TEACHER && effectiveRole !== HubRole.CR) {
    throw new AppError(
      "You do not have permission to perform this action in this hub.",
      403,
    );
  }
  return effectiveRole;
}

export const updateMemberRoleAtomic = (
  hubId: string,
  memberId: string,
  role: HubRole,
  requesterUserId: string,
) =>
  prisma.$transaction(async (tx) => {
    await assertActiveHubLocked(
      tx,
      hubId,
      "Archived course hubs cannot modify member roles.",
    );
    const requesterRole = await verifyActiveManagerLocked(
      tx,
      hubId,
      requesterUserId,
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

    assertCanModifyMemberRole({
      requesterUserId,
      requesterRole,
      targetUserId: target.userId,
      targetHubRole: target.role,
      targetUserRole: target.user.role,
      newRole: role,
    });

    const result = await tx.hubMember.updateMany({
      where: { id: memberId, hubId, isActive: true },
      data: { role },
    });
    if (result.count === 0) {
      throw new AppError("Member not found in this course hub.", 404);
    }

    return tx.hubMember.findUniqueOrThrow({
      where: { id: memberId },
      select: {
        id: true,
        userId: true,
        hubId: true,
        role: true,
        isActive: true,
        joinedAt: true,
      },
    });
  });

export const deactivateMemberAtomic = (
  hubId: string,
  memberId: string,
  requesterUserId: string,
) =>
  prisma.$transaction(async (tx) => {
    await assertActiveHubLocked(
      tx,
      hubId,
      "Archived course hubs cannot remove members.",
    );
    const requesterRole = await verifyActiveManagerLocked(
      tx,
      hubId,
      requesterUserId,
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
      throw new AppError(
        "Use the self-leave flow to leave this course hub.",
        400,
      );
    }
    assertCanRemoveOtherMember({
      requesterRole,
      targetHubRole: target.role,
      targetUserRole: target.user.role,
    });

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
  requesterUserId: string,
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

    const target = await tx.hubMember.findFirst({
      where: { id: memberId, hubId, userId: requesterUserId, isActive: true },
      select: { id: true, role: true },
    });
    if (!target) {
      throw new AppError("Member not found in this course hub.", 404);
    }

    if (target.role === HubRole.TEACHER) {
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
      where: { id: memberId, hubId, userId: requesterUserId, isActive: true },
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
        select: hubMemberUserSelect,
      },
    },
  });
