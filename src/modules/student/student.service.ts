import { Prisma } from "../../../generated/prisma/client";
import { AppError } from "../../utils/AppError";
import { prisma } from "../../lib/prisma";
import * as studentRepository from "./student.repository";
import { OnboardStudentPayload, UpdateProfilePayload } from "./student.schema";
import { AdminUpdateStudentProfilePayload } from "../user/user.schema";
import { appCache } from "../../lib/cache";
import { envConfig } from "../../config/env";
import {
  evaluateDeletionGuardBlock,
  hashAccountIdentifier,
} from "../../utils/account-deletion-guard";

/**
 * Maps Prisma P2002 unique-constraint violations during concurrent student onboarding
 * to deterministic 409 messages expected by the mobile client.
 */
export function mapStudentOnboardingConflictError(
  error: unknown,
): AppError | null {
  if (!error || typeof error !== "object") return null;
  const errRecord = error as {
    code?: unknown;
    meta?: {
      target?: unknown;
      driverAdapterError?: {
        cause?: {
          constraint?: { fields?: unknown; index?: unknown };
        };
      };
    };
  };
  if (errRecord.code !== "P2002") return null;

  const candidateTargets: string[] = [];
  const pushTarget = (value: unknown) => {
    if (Array.isArray(value)) {
      candidateTargets.push(...value.map(String));
    } else if (value !== undefined && value !== null) {
      candidateTargets.push(String(value));
    }
  };

  pushTarget(errRecord.meta?.target);
  pushTarget(errRecord.meta?.driverAdapterError?.cause?.constraint?.fields);
  pushTarget(errRecord.meta?.driverAdapterError?.cause?.constraint?.index);

  if (candidateTargets.some((field) => field.includes("userId"))) {
    return new AppError("A student profile already exists for this user.", 409);
  }
  if (candidateTargets.some((field) => field.includes("studentId"))) {
    return new AppError(
      "This Student ID is already registered to another account.",
      409,
    );
  }
  return null;
}

export const onboardStudentService = async (
  userId: string,
  data: OnboardStudentPayload,
) => {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: {
      id: true,
      role: true,
      emailVerified: true,
      studentProfile: { select: { id: true } },
      teacherProfile: { select: { id: true } },
    },
  });

  if (!user) {
    throw new AppError("User not found.", 404);
  }

  if (user.studentProfile) {
    throw new AppError("A student profile already exists for this user.", 409);
  }

  if (user.role === "TEACHER" || user.role === "ADMIN" || user.teacherProfile !== null) {
    throw new AppError(
      "Teacher and administrator accounts cannot be onboarded as students.",
      403,
    );
  }

  if (!user.emailVerified) {
    throw new AppError("Email must be verified before student onboarding.", 403);
  }

  const studentIdHash = hashAccountIdentifier(
    "STUDENT_ID",
    data.studentId,
    envConfig.BETTER_AUTH_SECRET,
  );
  const studentGuard = await prisma.accountDeletionGuard.findUnique({
    where: { identifierHash: studentIdHash },
    select: { isPermanentlyBlocked: true, blockedUntil: true },
  });
  const guardCheck = evaluateDeletionGuardBlock(studentGuard);
  if (guardCheck.blocked && guardCheck.message) {
    throw new AppError(guardCheck.message, 403);
  }

  const existingByStudentId =
    await studentRepository.findStudentProfileByStudentId(data.studentId);
  if (existingByStudentId && existingByStudentId.userId !== userId) {
    throw new AppError(
      "This Student ID is already registered to another account.",
      409,
    );
  }

  let created;
  try {
    created = await studentRepository.createStudentProfileWithRole(
      userId,
      data,
    );
  } catch (error) {
    const mapped = mapStudentOnboardingConflictError(error);
    if (mapped) throw mapped;
    throw error;
  }

  appCache.delPattern(/^users:list/);
  appCache.delPattern(/^directory:students/);
  appCache.del("admin:dashboard-stats");

  return created;
};

export const updateProfileImageService = (
  userId: string,
  imageUrl: string,
) => {
  return studentRepository.updateStudentUserImage(userId, imageUrl);
};

export const getStudentProfileByUserId = (userId: string) => {
  return studentRepository.findStudentUserById(userId);
};

export const updateStudentProfileData = async (
  userId: string,
  data: UpdateProfilePayload | AdminUpdateStudentProfilePayload,
  options: { allowAdminFields?: boolean } = {},
) => {
  const userUpdateData: Prisma.UserUpdateInput = {};
  if (data.name) userUpdateData.name = data.name.trim();
  if (data.phoneNumber !== undefined)
    userUpdateData.phoneNumber = data.phoneNumber?.trim() || "";
  if (data.bloodGroup !== undefined)
    userUpdateData.bloodGroup = data.bloodGroup || null;

  const profileUpdateData: Prisma.StudentProfileUpdateInput = {};
  if (options.allowAdminFields) {
    const adminData = data as AdminUpdateStudentProfilePayload;
    if (adminData.studentId !== undefined)
      profileUpdateData.studentId = adminData.studentId.trim();
    if (adminData.department !== undefined)
      profileUpdateData.department = adminData.department.trim();
    if (adminData.isCR !== undefined)
      profileUpdateData.isCR = Boolean(adminData.isCR);
  }
  if (data.faculty !== undefined)
    profileUpdateData.faculty = data.faculty.trim();
  if (data.program !== undefined)
    profileUpdateData.program = data.program.trim();
  if (data.batch !== undefined) profileUpdateData.batch = data.batch.trim();
  if (data.currentSemester !== undefined)
    profileUpdateData.currentSemester = Number(data.currentSemester);
  if (data.section !== undefined) profileUpdateData.section = data.section.trim();
  if (data.currentTerm !== undefined)
    profileUpdateData.currentTerm = data.currentTerm ? data.currentTerm.trim() : null;
  if (data.skills !== undefined)
    profileUpdateData.skills = Array.isArray(data.skills) ? data.skills : [];
  if (data.linkedInUrl !== undefined)
    profileUpdateData.linkedInUrl = data.linkedInUrl ? data.linkedInUrl.trim() : null;
  if (data.personalWebsiteUrl !== undefined)
    profileUpdateData.personalWebsiteUrl = data.personalWebsiteUrl
      ? data.personalWebsiteUrl.trim()
      : null;

  const result = await studentRepository.updateStudentUserAndProfile(
    userId,
    userUpdateData,
    profileUpdateData,
  );

  appCache.delPattern(/^users:list/);
  appCache.delPattern(/^directory:students/);
  appCache.delPattern(/^hub:/);
  appCache.del("admin:dashboard-stats");

  return result;
};
