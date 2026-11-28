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
import * as teacherService from "../teacher/teacher.service";
import * as studentService from "../student/student.service";
import { UpdateTeacherPayload } from "../teacher/teacher.schema";
import { revokeEncryptedDriveTokenBestEffort } from "../google-drive/google-drive.service";

const DEPARTMENT_ALIASES: Record<string, string[]> = {
  CSE: ["computer science and engineering", "cse", "computer science"],
  CSIT: ["computer science and information technology", "csit", "information technology"],
  AMMT: ["apparel manufacturing management and technology", "ammt", "apparel"],
  FDT: ["fashion design and technology", "fdt", "fashion design"],
  IA: ["interior architecture", "ia", "interior design"],
  GDM: ["graphic design and multimedia", "gdm", "graphic design"],
  ARCH: ["architecture", "arch"],
  BBA: ["business administration", "bba", "business"],
  ENG: ["english", "eng"],
  LAW: ["law", "llb", "llm"],
  SOC: ["sociology & anthropology", "sociology", "anthropology", "soc"],
  BAN: ["bangla", "ban"],
  "G&P": ["government & politics", "government and politics", "g&p", "gp"],
  IS: ["islamic studies", "is"],
  FA: ["fine arts", "fine art", "fa"],
  MUS: ["music", "mus"],
  DAN: ["dance", "dan"],
};

export const getAllUsersService = async (query?: GetUsersQuery) => {
  const page = Math.max(1, Number(query?.page) || 1);
  const limit = Math.max(1, Math.min(100, Number(query?.limit) || 20));
  const skip = (page - 1) * limit;

  const role = query?.role;
  const department = query?.department;
  const tag = query?.tag;
  const search = query?.search?.trim() || "";

  // Deterministic cache key for in-memory caching
  const cacheKey = `users:list:${role || "ALL"}:${department || "ALL"}:${tag || "ALL"}:${search}:${page}:${limit}`;

  return await appCache.getOrSet(
    cacheKey,
    async () => {
      const conditions: any[] = [];

      // 1. Filter by Role (STUDENT | TEACHER | ADMIN)
      if (role) {
        conditions.push({ role });
      }

      // 2. Filter by Department (Short Code or Full Name with Aliases)
      if (department && department !== "All") {
        const deptKey = department.trim().toUpperCase();
        const aliases = DEPARTMENT_ALIASES[deptKey] || [department.trim().toLowerCase()];

        if (role === "STUDENT") {
          conditions.push({
            studentProfile: {
              OR: aliases.map((alias) => ({
                department: { contains: alias, mode: "insensitive" },
              })),
            },
          });
        } else if (role === "TEACHER") {
          conditions.push({
            teacherProfile: {
              OR: aliases.map((alias) => ({
                department: { contains: alias, mode: "insensitive" },
              })),
            },
          });
        } else {
          conditions.push({
            OR: [
              {
                studentProfile: {
                  OR: aliases.map((alias) => ({
                    department: { contains: alias, mode: "insensitive" },
                  })),
                },
              },
              {
                teacherProfile: {
                  OR: aliases.map((alias) => ({
                    department: { contains: alias, mode: "insensitive" },
                  })),
                },
              },
            ],
          });
        }
      }

      // 3. Filter by Student Role Tags (CR)
      if (role === "STUDENT" && tag && tag !== "ALL") {
        if (tag === "CR") {
          conditions.push({ studentProfile: { isCR: true } });
        }
      }

      // 4. Multi-field Search (name, email, phone, studentId, teacherId, department, designation)
      if (search) {
        if (role === "STUDENT") {
          conditions.push({
            OR: [
              { name: { contains: search, mode: "insensitive" } },
              { email: { contains: search, mode: "insensitive" } },
              { phoneNumber: { contains: search, mode: "insensitive" } },
              { studentProfile: { studentId: { contains: search, mode: "insensitive" } } },
              { studentProfile: { department: { contains: search, mode: "insensitive" } } },
            ],
          });
        } else if (role === "TEACHER") {
          conditions.push({
            OR: [
              { name: { contains: search, mode: "insensitive" } },
              { email: { contains: search, mode: "insensitive" } },
              { phoneNumber: { contains: search, mode: "insensitive" } },
              { teacherProfile: { teacherId: { contains: search, mode: "insensitive" } } },
              { teacherProfile: { department: { contains: search, mode: "insensitive" } } },
              { teacherProfile: { designation: { contains: search, mode: "insensitive" } } },
            ],
          });
        } else {
          conditions.push({
            OR: [
              { name: { contains: search, mode: "insensitive" } },
              { email: { contains: search, mode: "insensitive" } },
              { phoneNumber: { contains: search, mode: "insensitive" } },
              { studentProfile: { studentId: { contains: search, mode: "insensitive" } } },
              { studentProfile: { department: { contains: search, mode: "insensitive" } } },
              { teacherProfile: { teacherId: { contains: search, mode: "insensitive" } } },
              { teacherProfile: { department: { contains: search, mode: "insensitive" } } },
              { teacherProfile: { designation: { contains: search, mode: "insensitive" } } },
            ],
          });
        }
      }

      const where: any = {};
      if (conditions.length > 0) {
        where.AND = conditions;
      }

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
    },
    60, // 60 seconds TTL cache
  );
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
  callerId?: string,
  isRestricted: boolean = true,
) => {
  if (callerId && id === callerId) {
    throw new AppError("Administrators cannot restrict their own account.", 400);
  }

  const existingUser = await userRepository.findUserById(id);

  if (!existingUser) {
    throw new AppError("User not found.", 404);
  }

  if (existingUser.role === "ADMIN") {
    throw new AppError("Administrator accounts cannot be restricted.", 403);
  }

  // Update restriction status
  const updatedUser = await userRepository.setUserRestrictedById(
    id,
    isRestricted,
  );

  // If restricting, terminate all active sessions so the user is immediately logged out
  if (isRestricted) {
    await userRepository.revokeAllUserSessions(id);
  }

  // Invalidate in-memory user list & public directory caches
  appCache.delPattern(/^users:list/);
  appCache.delPattern(/^directory:students/);
  appCache.delPattern(/^directory:teachers/);

  return updatedUser;
};

export const deleteUserService = async (id: string, callerId?: string) => {
  // Account restriction instead of permanent deletion to prevent spam re-registration
  return await restrictUserService(id, callerId, true);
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
 * Self-service PII deletion with keyed HMAC anti-churn guard and last-admin protection.
 */
export const deleteMyAccountService = async (userId: string) => {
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
  // Verify user exists and retrieve their student profile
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

  // Determine the boolean flags based on the requested action
  let updateData = {};
  if (action === "MAKE_CR") {
    updateData = { isCR: true };
  } else if (action === "REMOVE_ROLE") {
    updateData = { isCR: false };
  }

  // Invalidate in-memory user list & student directory caches
  appCache.delPattern(/^users:list/);
  appCache.delPattern(/^directory:students/);

  // Apply the update to the delegated StudentProfile
  return await userRepository.updateStudentProfileByUserId(id, updateData);
};

export const updateTeacherPositionService = async (
  id: string,
  payload: UpdateTeacherPositionPayload,
) => {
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

  const updateData: { designation?: string; administrativeRole?: string | null } = {};

  if (payload.designation !== undefined) {
    updateData.designation = payload.designation.trim();
  }

  if (payload.administrativeRole !== undefined) {
    updateData.administrativeRole = payload.administrativeRole
      ? payload.administrativeRole.trim()
      : null;
  }

  // Invalidate in-memory user list & directory caches
  appCache.delPattern(/^users:list/);
  appCache.delPattern(/^directory:teachers/);

  return await userRepository.updateTeacherProfileByUserId(id, updateData);
};

export const adminUpdateTeacherProfileService = async (
  id: string,
  payload: UpdateTeacherPayload,
) => {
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

  return await teacherService.updateTeacherProfileData(id, payload);
};

export const adminUpdateStudentProfileService = async (
  id: string,
  payload: AdminUpdateStudentProfilePayload,
) => {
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

  return await studentService.updateStudentProfileData(id, payload);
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

  if (!updatedUser) {
    throw new AppError("User not found.", 404);
  }

  // Invalidate in-memory user list & directory caches
  appCache.delPattern(/^users:list/);
  appCache.delPattern(/^directory:students/);
  appCache.delPattern(/^directory:teachers/);
  appCache.delPattern(/^hub:/);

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
