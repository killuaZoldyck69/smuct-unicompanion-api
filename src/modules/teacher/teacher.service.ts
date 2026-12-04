import { Prisma } from "../../../generated/prisma/client";
import { auth } from "../../lib/auth";
import { AppError } from "../../utils/AppError";
import { generateTemporaryPassword } from "../../utils/password-validator";
import * as teacherRepository from "./teacher.repository";
import {
  RegisterTeacherPayload,
  UpdateTeacherPayload,
  AdminUpdateTeacherProfilePayload,
} from "./teacher.schema";
import {
  markPendingTeacherRegistration,
  unmarkPendingTeacherRegistration,
  sendTeacherWelcomeEmail,
} from "../../services/auth-email.service";
import { maskEmail } from "../../lib/email";
import { appCache } from "../../lib/cache";
import { sortQualifications } from "../../utils/qualification-order";

interface BetterAuthSignUpResponse {
  user?: {
    id: string;
    name: string;
    email: string;
  } | null;
}

interface ErrorLike {
  code?: unknown;
  status?: unknown;
  statusCode?: unknown;
  message?: unknown;
  meta?: { target?: unknown };
  body?: { code?: unknown; message?: unknown };
}

function getErrorCode(error: unknown): string | undefined {
  if (error && typeof error === "object" && "code" in error) {
    const code = (error as ErrorLike).code;
    return typeof code === "string" ? code : undefined;
  }
  return undefined;
}

function getP2002ConflictMessage(error: unknown): string {
  const metaTarget =
    error && typeof error === "object"
      ? (error as ErrorLike).meta?.target
      : undefined;
  const targetText = Array.isArray(metaTarget)
    ? metaTarget.join(",").toLowerCase()
    : typeof metaTarget === "string"
      ? metaTarget.toLowerCase()
      : "teacherid";

  if (targetText.includes("teacherid")) {
    return "This Teacher ID is already registered in the system.";
  }
  if (targetText.includes("email")) {
    return "A user with this email already exists.";
  }
  return "A duplicate account record already exists.";
}

function getSignUpClientErrorDetails(error: unknown): {
  status: number;
  message: string;
} {
  if (error && typeof error === "object") {
    const err = error as ErrorLike;
    const rawStatus =
      typeof err.status === "number"
        ? err.status
        : typeof err.statusCode === "number"
          ? err.statusCode
          : 500;
    const code =
      (typeof err.body?.code === "string" && err.body.code) ||
      (typeof err.code === "string" && err.code) ||
      "";
    const msg =
      (typeof err.body?.message === "string" && err.body.message) ||
      (typeof err.message === "string" && err.message) ||
      "";

    if (
      code === "USER_ALREADY_EXISTS" ||
      (rawStatus === 422 && /already exists/i.test(msg)) ||
      rawStatus === 409
    ) {
      return {
        status: 409,
        message: "A user with this email already exists.",
      };
    }

    if (rawStatus >= 400 && rawStatus < 500) {
      return {
        status: rawStatus,
        message: msg || "Failed to create core user account.",
      };
    }
  }
  return { status: 500, message: "Failed to create core user account." };
}

function toOptionalJsonInput(
  value: unknown,
): Prisma.NullableJsonNullValueInput | Prisma.InputJsonValue | undefined {
  if (value === undefined) return undefined;
  if (value === null) return Prisma.JsonNull;
  return value as Prisma.InputJsonValue;
}

export const registerTeacherService = async (data: RegisterTeacherPayload) => {
  const sanitizedTeacherId = data.teacherId.trim();
  const sanitizedEmail = data.email.trim().toLowerCase();
  const sanitizedName = data.name.trim();
  const effectivePassword = data.password ?? generateTemporaryPassword(12);

  // 1. Pre-check: Ensure email is unique (case-insensitive)
  const existingEmail = await teacherRepository.findUserByEmail(sanitizedEmail);

  if (existingEmail) {
    throw new AppError("A user with this email already exists.", 409);
  }

  // 2. Pre-check: Ensure Teacher ID is unique
  const existingTeacherId =
    await teacherRepository.findTeacherProfileByTeacherId(sanitizedTeacherId);

  if (existingTeacherId) {
    throw new AppError(
      "This Teacher ID is already registered in the system.",
      409,
    );
  }

  let authResponse: BetterAuthSignUpResponse;

  // Ref-counted pending registration suppresses unnecessary OTP dispatch during creation
  markPendingTeacherRegistration(sanitizedEmail);

  try {
    // 3. Create core user account via Better Auth
    authResponse = (await auth.api.signUpEmail({
      body: {
        email: sanitizedEmail,
        password: effectivePassword,
        name: sanitizedName,
      },
    })) as BetterAuthSignUpResponse;
  } catch (error: unknown) {
    const { status, message } = getSignUpClientErrorDetails(error);
    throw new AppError(message, status);
  } finally {
    unmarkPendingTeacherRegistration(sanitizedEmail);
  }

  if (!authResponse?.user) {
    throw new AppError("Unexpected error during teacher registration.", 500);
  }

  const userId = authResponse.user.id;

  try {
    // 4 & 5. Atomically revoke initial session, set TEACHER role, and create profile
    const sortedQualifications = Array.isArray(data.academicQualifications)
      ? sortQualifications(
          data.academicQualifications,
          (q) => q.degree || "",
          (q) => q.passingYear || q.year || "",
        )
      : data.academicQualifications;

    const { user, profile } =
      await teacherRepository.createTeacherProfileTransaction(userId, {
        userId,
        teacherId: sanitizedTeacherId,
        designation: data.designation.trim(),
        department: data.department.trim(),
        faculty: data.faculty.trim(),
        officeRoom: data.officeRoom?.trim() || undefined,
        advisoryBatch: data.advisoryBatch ?? undefined,
        dayOff: data.dayOff?.trim() || undefined,
        consultationSlots: toOptionalJsonInput(data.consultationSlots),
        expertiseFields: data.expertiseFields || [],
        academicQualifications: toOptionalJsonInput(sortedQualifications),
        linkedInUrl: data.linkedInUrl?.trim() || undefined,
        personalWebsiteUrl: data.personalWebsiteUrl?.trim() || undefined,
      });

    // Invalidate user directory, teacher directory, and admin stats caches
    appCache.delPattern(/^users:list/);
    appCache.delPattern(/^directory:teachers/);
    appCache.del("admin:dashboard-stats");

    // Non-blocking welcome email with credentials, academic info, and security warning
    let welcomeEmailSent = false;
    try {
      welcomeEmailSent = await sendTeacherWelcomeEmail({
        name: sanitizedName,
        email: sanitizedEmail,
        teacherId: sanitizedTeacherId,
        temporaryPassword: effectivePassword,
        designation: data.designation.trim(),
        department: data.department.trim(),
        faculty: data.faculty.trim(),
        officeRoom: data.officeRoom?.trim() || undefined,
      });

      if (!welcomeEmailSent) {
        console.warn(
          `[TeacherService] Account created, but welcome email delivery returned false for ${maskEmail(sanitizedEmail)}.`,
        );
      }
    } catch (emailErr: unknown) {
      console.warn(
        `[TeacherService] Account created, but welcome email failed for ${maskEmail(sanitizedEmail)}:`,
        emailErr instanceof Error ? emailErr.message : "Unknown email error",
      );
    }

    return {
      user,
      profile,
      welcomeEmailSent,
      temporaryPasswordFallback: welcomeEmailSent ? undefined : effectivePassword,
    };
  } catch (error: unknown) {
    // Best-effort rollback of orphaned auth user without masking the root cause
    try {
      await teacherRepository.deleteUserById(userId);
    } catch (rollbackErr: unknown) {
      console.error(
        `[TeacherService] Failed to rollback orphaned user ${userId}:`,
        rollbackErr instanceof Error ? rollbackErr.message : "Unknown rollback error",
      );
    }

    const errorCode = getErrorCode(error);
    console.error(
      `[TeacherService] Teacher profile creation failed (code=${errorCode ?? "unknown"}) for ${maskEmail(sanitizedEmail)}`,
    );

    if (errorCode === "P2002") {
      throw new AppError(getP2002ConflictMessage(error), 409);
    }

    if (error instanceof AppError) {
      throw error;
    }

    throw new AppError(
      "Failed to create teacher profile. Database rolled back.",
      500,
    );
  }
};

export const getTeacherProfileByUserId = async (userId: string) => {
  return teacherRepository.findTeacherUserById(userId);
};

export const updateTeacherProfileData = async (
  userId: string,
  data: UpdateTeacherPayload | AdminUpdateTeacherProfilePayload,
  options: { allowAdminFields?: boolean } = {},
) => {
  const userUpdateData: Prisma.UserUpdateInput = {};
  if (data.name) userUpdateData.name = data.name.trim();
  if (data.phoneNumber !== undefined)
    userUpdateData.phoneNumber = data.phoneNumber?.trim() || "";
  if (data.bloodGroup !== undefined)
    userUpdateData.bloodGroup = data.bloodGroup || null;

  const profileUpdateData: Prisma.TeacherProfileUpdateInput = {};
  if (options.allowAdminFields) {
    const adminData = data as AdminUpdateTeacherProfilePayload;
    if (adminData.designation) {
      profileUpdateData.designation = adminData.designation.trim();
    }
    if (adminData.administrativeRole !== undefined) {
      profileUpdateData.administrativeRole =
        adminData.administrativeRole?.trim() || null;
    }
    if (adminData.department) {
      profileUpdateData.department = adminData.department.trim();
    }
    if (adminData.faculty) {
      profileUpdateData.faculty = adminData.faculty.trim();
    }
  }
  if (data.officeRoom !== undefined)
    profileUpdateData.officeRoom = data.officeRoom?.trim() || null;
  if (data.advisoryBatch !== undefined)
    profileUpdateData.advisoryBatch = data.advisoryBatch;
  if (data.dayOff !== undefined)
    profileUpdateData.dayOff = data.dayOff?.trim() || null;
  if (data.consultationSlots !== undefined) {
    profileUpdateData.consultationSlots = toOptionalJsonInput(
      data.consultationSlots,
    );
  }

  if (data.expertiseFields !== undefined)
    profileUpdateData.expertiseFields = data.expertiseFields;
  if (data.academicQualifications !== undefined) {
    const sorted = Array.isArray(data.academicQualifications)
      ? sortQualifications(
          data.academicQualifications,
          (q) => q.degree || "",
          (q) => q.passingYear || q.year || "",
        )
      : data.academicQualifications;
    profileUpdateData.academicQualifications = toOptionalJsonInput(sorted);
  }
  if (data.linkedInUrl !== undefined)
    profileUpdateData.linkedInUrl = data.linkedInUrl?.trim() || null;
  if (data.personalWebsiteUrl !== undefined)
    profileUpdateData.personalWebsiteUrl =
      data.personalWebsiteUrl?.trim() || null;

  const result = await teacherRepository.updateTeacherUserAndProfile(
    userId,
    userUpdateData,
    profileUpdateData,
  );

  appCache.delPattern(/^users:list/);
  appCache.delPattern(/^directory:teachers/);
  appCache.delPattern(/^hub:/);
  appCache.del("admin:dashboard-stats");

  return result;
};
