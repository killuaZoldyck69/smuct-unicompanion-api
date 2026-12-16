import { Prisma } from "../../../generated/prisma/client";
import { verifyPassword } from "better-auth/crypto";
import { AppError } from "../../utils/AppError";
import * as userRepository from "./user.repository";
import {
  UpdateRolePayload,
  GetUsersQuery,
  UpdateTeacherPositionPayload,
  AdminUpdateStudentProfilePayload,
} from "./user.schema";
import {
  uploadSingleImageService,
  MulterFile,
  MAX_PROFILE_IMAGE_SIZE,
} from "../upload/upload.service";
import { deleteImageFromCloudinary } from "../../lib/cloudinary";
import { appCache } from "../../lib/cache";
import { envConfig } from "../../config/env";
import {
  ACCOUNT_RE_REGISTRATION_COOLDOWN_DAYS,
  computeNextDeletionGuardState,
  hashAccountIdentifier,
} from "../../utils/account-deletion-guard";
import { isSafePublicHttpsUrl } from "../../utils/url-validators";
import {
  expandDirectoryDepartmentAliases,
  resolveCanonicalDepartmentCode,
} from "../directory/directory.domain";
import * as teacherService from "../teacher/teacher.service";
import * as studentService from "../student/student.service";
import { AdminUpdateTeacherProfilePayload } from "../teacher/teacher.schema";
import { revokeEncryptedDriveTokenBestEffort } from "../google-drive/google-drive.service";

const ADMIN_USERS_MAX_CACHED_PAGE = 10;

function invalidateUserDirectoryCaches(options: {
  directory?: "STUDENT" | "TEACHER" | "BOTH";
  hubs?: boolean;
  dashboardStats?: boolean;
} = {}): void {
  appCache.delPattern(/^users:list/);
  if (options.directory === "STUDENT" || options.directory === "BOTH") {
    appCache.delPattern(/^directory:students/);
  }
  if (options.directory === "TEACHER" || options.directory === "BOTH") {
    appCache.delPattern(/^directory:teachers/);
  }
  if (options.hubs) {
    appCache.delPattern(/^hub:/);
  }
  if (options.dashboardStats) {
    appCache.del("admin:dashboard-stats");
  }
}

async function assertStudentAccount(id: string) {
  const user = await userRepository.findUserWithStudentProfile(id);
  if (!user) {
    throw new AppError("User not found.", 404);
  }
  if (user.role !== "STUDENT" || !user.studentProfile) {
    throw new AppError(
      "This action can only be performed on student accounts.",
      400,
    );
  }
  return user;
}

async function assertTeacherAccount(id: string) {
  const user = await userRepository.findUserWithTeacherProfile(id);
  if (!user) {
    throw new AppError("User not found.", 404);
  }
  if (user.role !== "TEACHER" || !user.teacherProfile) {
    throw new AppError(
      "This action can only be performed on faculty accounts.",
      400,
    );
  }
  return user;
}

export function expandAdminDepartmentAliases(department: string): string[] {
  const trimmed = department.trim();
  if (!trimmed || trimmed.toLowerCase() === "all") return [];
  return expandDirectoryDepartmentAliases([trimmed]);
}

export function resolveAdminUsersListCacheKey(params: {
  role?: string;
  department?: string;
  tag?: string;
  search?: string;
  page: number;
  limit: number;
}): string | null {
  if (params.search?.trim() || params.page > ADMIN_USERS_MAX_CACHED_PAGE) {
    return null;
  }

  let deptKey = "ALL";
  if (params.department?.trim() && params.department.trim().toLowerCase() !== "all") {
    const canonical = resolveCanonicalDepartmentCode(params.department);
    if (!canonical) {
      return null;
    }
    deptKey = canonical;
  }

  return `users:list:${params.role || "ALL"}:${deptKey}:${params.tag || "ALL"}:${params.page}:${params.limit}`;
}

export const getAllUsersService = async (query?: GetUsersQuery) => {
  const page = query?.page ?? 1;
  const limit = query?.limit ?? 20;
  const skip = (page - 1) * limit;

  const role = query?.role;
  const department = query?.department;
  const tag = query?.tag;
  const search = query?.search || "";

  const fetchUsers = async () => {
    const conditions: Prisma.UserWhereInput[] = [];

    // 1. Filter by Role (STUDENT | TEACHER | ADMIN)
    if (role) {
      conditions.push({ role });
    }

    // 2. Filter by Department (Catalog-backed alias expansion)
    const aliases = department ? expandAdminDepartmentAliases(department) : [];
    if (aliases.length > 0) {
      const deptOrFilters = aliases.map((alias) => ({
        department: { contains: alias, mode: "insensitive" as const },
      }));

      if (role === "STUDENT") {
        conditions.push({
          studentProfile: {
            OR: deptOrFilters,
          },
        });
      } else if (role === "TEACHER") {
        conditions.push({
          teacherProfile: {
            OR: deptOrFilters,
          },
        });
      } else {
        conditions.push({
          OR: [
            { studentProfile: { OR: deptOrFilters } },
            { teacherProfile: { OR: deptOrFilters } },
          ],
        });
      }
    }

    if (role === "STUDENT" && tag === "CR") {
      conditions.push({ studentProfile: { isCR: true } });
    }

    // 4. Multi-field Search (name, email, phone, studentId, teacherId, department, designation)
    if (search) {
      const studentSearchFilters: Prisma.UserWhereInput[] = [
        { studentProfile: { studentId: { contains: search, mode: "insensitive" } } },
        { studentProfile: { department: { contains: search, mode: "insensitive" } } },
      ];
      const teacherSearchFilters: Prisma.UserWhereInput[] = [
        { teacherProfile: { teacherId: { contains: search, mode: "insensitive" } } },
        { teacherProfile: { department: { contains: search, mode: "insensitive" } } },
        { teacherProfile: { designation: { contains: search, mode: "insensitive" } } },
      ];
      const baseFilters: Prisma.UserWhereInput[] = [
        { name: { contains: search, mode: "insensitive" } },
        { email: { contains: search, mode: "insensitive" } },
        { phoneNumber: { contains: search, mode: "insensitive" } },
      ];

      if (role === "STUDENT") {
        conditions.push({ OR: [...baseFilters, ...studentSearchFilters] });
      } else if (role === "TEACHER") {
        conditions.push({ OR: [...baseFilters, ...teacherSearchFilters] });
      } else {
        conditions.push({
          OR: [...baseFilters, ...studentSearchFilters, ...teacherSearchFilters],
        });
      }
    }

    const where: Prisma.UserWhereInput =
      conditions.length > 0 ? { AND: conditions } : {};

    const [users, total] = await Promise.all([
      userRepository.findUsersWithProfiles(where, skip, limit),
      userRepository.countUsers(where),
    ]);

    return {
      data: users,
      meta: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit),
        hasMore: page * limit < total,
      },
    };
  };

  const cacheKey = resolveAdminUsersListCacheKey({
    role,
    department,
    tag,
    search,
    page,
    limit,
  });

  if (!cacheKey) {
    return fetchUsers();
  }

  return appCache.getOrSet(cacheKey, fetchUsers, 60);
};

export const updateGoogleDriveConnectionStatusService = async (
  userId: string,
  isConnected: boolean,
  email?: string | null,
) => {
  const result = await userRepository.updateGoogleDriveConnectionStatus(
    userId,
    isConnected,
    email,
  );
  if (result.changed) {
    appCache.delPattern(/^hub:/);
  }
  return result;
};

export const restrictUserService = async (
  id: string,
  callerId: string,
  isRestricted: boolean = true,
) => {
  if (!callerId) {
    throw new AppError("Administrator identity is required.", 401);
  }
  if (id === callerId) {
    throw new AppError("Administrators cannot restrict their own account.", 400);
  }

  const result = await userRepository.setUserRestrictedWithSessionRevocation(
    id,
    isRestricted,
  );

  if (result.status === "NOT_FOUND") {
    throw new AppError("User not found.", 404);
  }

  if (result.status === "ADMIN_FORBIDDEN") {
    throw new AppError("Administrator accounts cannot be restricted.", 403);
  }

  invalidateUserDirectoryCaches({
    directory: "BOTH",
    hubs: true,
    dashboardStats: true,
  });

  return result.user;
};

export function assertSelfDeletionAllowed(context: {
  user: {
    id: string;
    email: string;
    role: string;
    isRestricted: boolean;
    image: string;
    studentProfile: { studentId: string } | null;
  } | null;
  otherActiveAdminCount: number;
}): void {
  const { user, otherActiveAdminCount } = context;
  if (!user) {
    throw new AppError("User not found.", 404);
  }
  if (user.isRestricted) {
    throw new AppError(
      "Restricted accounts cannot perform self-service deletion.",
      403,
    );
  }
  if (user.role === "ADMIN" && otherActiveAdminCount <= 0) {
    throw new AppError(
      "The last active administrator account cannot be deleted.",
      403,
    );
  }
}

/**
 * Self-service PII deletion with password re-authentication, keyed HMAC anti-churn guard, and last-admin protection.
 */
export const deleteMyAccountService = async (
  userId: string,
  password: string,
) => {
  const credentialAccount =
    await userRepository.findCredentialPasswordHashByUserId(userId);
  if (!credentialAccount?.password) {
    throw new AppError(
      "Password verification is required before deleting your account.",
      400,
    );
  }

  const isPasswordValid = await verifyPassword({
    hash: credentialAccount.password,
    password,
  });
  if (!isPasswordValid) {
    throw new AppError(
      "Incorrect password. Please verify your current password and try again.",
      400,
    );
  }

  const result = await userRepository.executeSelfAccountDeletionTx(
    userId,
    (user) => {
      const now = new Date();
      const specs: Array<{
        identifierHash: string;
        identifierType: "EMAIL" | "STUDENT_ID";
        computeState: (existingCount: number) => ReturnType<typeof computeNextDeletionGuardState>;
      }> = [
        {
          identifierHash: hashAccountIdentifier(
            "EMAIL",
            user.email,
            envConfig.BETTER_AUTH_SECRET,
          ),
          identifierType: "EMAIL",
          computeState: (existingCount) =>
            computeNextDeletionGuardState(existingCount, now),
        },
      ];

      if (user.studentId) {
        specs.push({
          identifierHash: hashAccountIdentifier(
            "STUDENT_ID",
            user.studentId,
            envConfig.BETTER_AUTH_SECRET,
          ),
          identifierType: "STUDENT_ID",
          computeState: (existingCount) =>
            computeNextDeletionGuardState(existingCount, now),
        });
      }

      return specs;
    },
    assertSelfDeletionAllowed,
  );

  appCache.delPattern(/^users:list/);
  appCache.delPattern(/^directory:students/);
  appCache.delPattern(/^directory:teachers/);
  appCache.delPattern(/^hub:/);
  appCache.delPattern(/^admin:dashboard-stats/);

  if (result.previousImage) {
    deleteImageFromCloudinary(result.previousImage).catch((err) =>
      console.warn("[Cloudinary] Failed to clean up deleted account avatar:", err),
    );
  }

  if (result.previousDriveRefreshTokenEnc) {
    void revokeEncryptedDriveTokenBestEffort(
      result.previousDriveRefreshTokenEnc,
    );
  }

  return {
    deletedUserId: result.deletedUserId,
    cooldownDays: ACCOUNT_RE_REGISTRATION_COOLDOWN_DAYS,
    isPermanentlyBlocked: result.isPermanentlyBlocked,
  };
};

export const updateStudentRoleService = async (
  id: string,
  action: UpdateRolePayload["action"],
) => {
  await assertStudentAccount(id);

  const updatedProfile = await userRepository.updateStudentProfileByUserId(id, {
    isCR: action === "MAKE_CR",
  });

  invalidateUserDirectoryCaches({ directory: "STUDENT", hubs: true });

  return updatedProfile;
};

export const updateTeacherPositionService = async (
  id: string,
  payload: UpdateTeacherPositionPayload,
) => {
  await assertTeacherAccount(id);

  const updateData: { designation?: string; administrativeRole?: string | null } = {};
  if (payload.designation !== undefined) {
    updateData.designation = payload.designation;
  }
  if (payload.administrativeRole !== undefined) {
    updateData.administrativeRole = payload.administrativeRole || null;
  }

  const updatedProfile = await userRepository.updateTeacherProfileByUserId(
    id,
    updateData,
  );

  invalidateUserDirectoryCaches({ directory: "TEACHER", hubs: true });

  return updatedProfile;
};

export const adminUpdateTeacherProfileService = async (
  id: string,
  payload: AdminUpdateTeacherProfilePayload,
) => {
  await assertTeacherAccount(id);

  return teacherService.updateTeacherProfileData(id, payload, {
    allowAdminFields: true,
  });
};

export const adminUpdateStudentProfileService = async (
  id: string,
  payload: AdminUpdateStudentProfilePayload,
) => {
  await assertStudentAccount(id);

  try {
    return await studentService.updateStudentProfileData(id, payload, {
      allowAdminFields: true,
    });
  } catch (error: unknown) {
    if (
      error instanceof Prisma.PrismaClientKnownRequestError &&
      error.code === "P2002"
    ) {
      throw new AppError(
        "This Student ID is already registered to another student.",
        409,
      );
    }
    throw error;
  }
};

export const updateUserProfileImageService = async (
  userId: string,
  file?: MulterFile,
  base64?: string,
  imageUrl?: string,
) => {
  const existingUser = await userRepository.findUserById(userId);
  if (!existingUser) {
    throw new AppError("User not found.", 404);
  }
  const previousImage = existingUser.image;

  // Strict profile image size limit (< 3MB)
  if (file && file.size >= MAX_PROFILE_IMAGE_SIZE) {
    throw new AppError("Profile image must be less than 3 MB.", 400);
  }

  if (base64 && base64.trim()) {
    const rawBase64 = base64.replace(/^data:image\/[a-zA-Z+]+;base64,/, "");
    const approxSizeBytes = Math.ceil((rawBase64.length * 3) / 4);
    if (approxSizeBytes >= MAX_PROFILE_IMAGE_SIZE) {
      throw new AppError("Profile image must be less than 3 MB.", 400);
    }
  }

  let finalImageUrl = imageUrl?.trim();
  if (finalImageUrl && !isSafePublicHttpsUrl(finalImageUrl)) {
    throw new AppError("Image URL must be a valid public HTTPS URL.", 400);
  }

  if (file || (base64 && base64.trim())) {
    const uploadResult = await uploadSingleImageService(
      file,
      base64,
      "smuct-unicompanion/profiles",
    );
    finalImageUrl = uploadResult.secureUrl;
  }

  if (!finalImageUrl) {
    throw new AppError("No image file, base64 data, or image URL provided.", 400);
  }

  const updatedUser = await userRepository.updateUserImageById(
    userId,
    finalImageUrl,
  );

  invalidateUserDirectoryCaches({ directory: "BOTH", hubs: true });

  // Storage cleanup optimization: delete previous image from Cloudinary
  if (previousImage && previousImage !== finalImageUrl) {
    deleteImageFromCloudinary(previousImage).catch((err) =>
      console.warn("[Cloudinary] Failed to clean up previous profile image:", err)
    );
  }

  return {
    imageUrl: finalImageUrl,
    user: updatedUser,
  };
};

export const getUgcTermsStatusService = async (userId: string) => {
  const user = await userRepository.findUserUgcTermsById(userId);
  if (!user) {
    throw new AppError("User not found.", 404);
  }
  return {
    accepted: Boolean(user.ugcTermsAcceptedAt),
    ugcTermsAcceptedAt: user.ugcTermsAcceptedAt
      ? user.ugcTermsAcceptedAt.toISOString()
      : null,
  };
};

export const acceptUgcTermsService = async (userId: string) => {
  const updated = await userRepository.acceptUserUgcTermsById(userId);
  if (!updated || !updated.ugcTermsAcceptedAt) {
    throw new AppError("User not found.", 404);
  }
  return {
    accepted: true,
    ugcTermsAcceptedAt: updated.ugcTermsAcceptedAt.toISOString(),
  };
};
