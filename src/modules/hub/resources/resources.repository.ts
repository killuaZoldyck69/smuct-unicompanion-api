import { Prisma } from "../../../../generated/prisma/client";
import { prisma } from "../../../lib/prisma";
import { AppError } from "../../../utils/AppError";
import {
  canRoleDeleteResource,
  MAX_HUB_RESOURCES_LIST,
} from "./resources.domain";
import { CreateResourcePayload } from "./resources.schema";

type ResourceMemberRole = "TEACHER" | "CR" | "STUDENT";

const assertActiveHubLocked = async (
  tx: Prisma.TransactionClient,
  hubId: string,
  archivedMessage: string,
) => {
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
};

const assertHubMemberRoleLocked = async (
  tx: Prisma.TransactionClient,
  userId: string,
  hubId: string,
  allowedRoles: ReadonlyArray<ResourceMemberRole>,
) => {
  const member = await tx.hubMember.findUnique({
    where: { userId_hubId: { userId, hubId } },
    select: { role: true, isActive: true },
  });

  if (!member || !member.isActive) {
    throw new AppError("You are not a member of this Course Hub.", 403);
  }
  if (!allowedRoles.includes(member.role as ResourceMemberRole)) {
    throw new AppError("Insufficient permissions for this action.", 403);
  }
  return member;
};

const resourceUploaderSelect = {
  id: true,
  name: true,
  image: true,
  role: true,
  studentProfile: { select: { studentId: true, department: true } },
  teacherProfile: { select: { designation: true, department: true } },
} satisfies Prisma.UserSelect;

export const createResource = (
  userId: string,
  hubId: string,
  data: CreateResourcePayload,
  archivedMessage: string,
) =>
  prisma.$transaction(async (tx) => {
    await assertActiveHubLocked(tx, hubId, archivedMessage);
    const member = await assertHubMemberRoleLocked(tx, userId, hubId, [
      "TEACHER",
      "CR",
      "STUDENT",
    ]);

    if (!data.isStudentNote && !["TEACHER", "CR"].includes(member.role)) {
      throw new AppError(
        "Only Teachers and CRs can upload official course materials. As a student, please post under Student Shared Resources.",
        403,
      );
    }

    return tx.resource.create({
      data: {
        hubId,
        uploaderId: userId,
        title: data.title,
        driveUrl: data.driveUrl || "https://drive.google.com",
        description: data.description,
        category: data.category,
        fileType: data.fileType,
        fileSize: data.fileSize,
        isStudentNote: data.isStudentNote || false,
        attachments: data.attachments
          ? (data.attachments as Prisma.InputJsonValue)
          : undefined,
        links: data.links ? (data.links as Prisma.InputJsonValue) : undefined,
      },
      include: {
        uploader: {
          select: resourceUploaderSelect,
        },
      },
    });
  });

export const deleteResourceById = (
  userId: string,
  hubId: string,
  resourceId: string,
  archivedMessage: string,
) =>
  prisma.$transaction(async (tx) => {
    await assertActiveHubLocked(tx, hubId, archivedMessage);
    const member = await assertHubMemberRoleLocked(tx, userId, hubId, [
      "TEACHER",
      "CR",
      "STUDENT",
    ]);

    const existing = await tx.resource.findFirst({
      where: { id: resourceId, hubId },
      select: { id: true, uploaderId: true, isStudentNote: true },
    });
    if (!existing) {
      throw new AppError("Resource not found", 404);
    }

    if (
      !canRoleDeleteResource({
        role: member.role,
        userId,
        uploaderId: existing.uploaderId,
        isStudentNote: existing.isStudentNote,
      })
    ) {
      throw new AppError("You do not have permission to delete this resource", 403);
    }

    return tx.resource.delete({
      where: { id: resourceId },
    });
  });

export const findResourcesByHubId = (
  hubId: string,
  filters?: { isStudentNote?: boolean; category?: string },
) => {
  const where: Prisma.ResourceWhereInput = { hubId };
  if (filters?.isStudentNote !== undefined) {
    where.isStudentNote = filters.isStudentNote;
  }
  if (filters?.category && filters.category !== "ALL") {
    where.category = filters.category;
  }

  return prisma.resource.findMany({
    where,
    take: MAX_HUB_RESOURCES_LIST,
    include: {
      uploader: {
        select: resourceUploaderSelect,
      },
    },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
  });
};
