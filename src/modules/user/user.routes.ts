import { Router } from "express";
import { requireAuth } from "../../middleware/auth.middleware";
import { requireAdmin } from "../../middleware/role.middleware";
import { validateRequest } from "../../middleware/validateRequest";
import {
  createUserKeyGenerator,
  rateLimit,
} from "../../middleware/rateLimit.middleware";
import {
  profileImageUpload,
  normalizeSingleFile,
} from "../../middleware/upload.middleware";
import {
  updateRoleSchema,
  getUsersQuerySchema,
  restrictUserSchema,
  updateTeacherPositionSchema,
  adminUpdateTeacherProfileSchema,
  adminUpdateStudentProfileSchema,
  maintenanceCleanupSchema,
  updateGoogleDriveStatusSchema,
  deleteMyAccountSchema,
  profileImageBodySchema,
} from "./user.schema";
import {
  getAllUsers,
  deleteMyAccount,
  restrictUser,
  updateStudentRole,
  updateTeacherPosition,
  adminUpdateTeacherProfile,
  adminUpdateStudentProfile,
  updateUserProfileImage,
  updateGoogleDriveConnectionStatus,
  runMaintenanceCleanup,
  getUgcTermsStatus,
  acceptUgcTerms,
} from "./user.controller";

const router = Router();

const ugcTermsLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 20,
  keyGenerator: createUserKeyGenerator("user-ugc-terms"),
  message: {
    success: false,
    message: "Too many Community Guidelines requests. Please try again later.",
  },
});

export const googleDriveStatusLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 30,
  keyGenerator: createUserKeyGenerator("user-google-drive-status"),
  message: {
    success: false,
    message: "Too many Google Drive status updates. Please wait a few minutes.",
  },
});

export const adminUsersReadLimiter = rateLimit({
  windowMs: 5 * 60 * 1000,
  limit: 60,
  keyGenerator: createUserKeyGenerator("admin-users-read"),
  message: {
    success: false,
    message: "Too many directory read requests. Please wait a moment.",
  },
});

export const adminUsersWriteLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 30,
  keyGenerator: createUserKeyGenerator("admin-users-write"),
  message: {
    success: false,
    message: "Too many user management changes. Please wait a few minutes.",
  },
});

export const adminCleanupLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 5,
  keyGenerator: createUserKeyGenerator("admin-users-cleanup"),
  message: {
    success: false,
    message: "Too many cleanup triggers. Please wait 15 minutes.",
  },
});

export const deleteMyAccountLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 5,
  keyGenerator: createUserKeyGenerator("user-delete-account"),
  message: {
    success: false,
    message: "Too many account deletion attempts. Please try again after 15 minutes.",
  },
});

// POST /api/users/maintenance/cleanup - Trigger unverified accounts & expired tokens cleanup (Admin Only)
router.post(
  "/maintenance/cleanup",
  requireAuth,
  requireAdmin,
  adminCleanupLimiter,
  validateRequest(maintenanceCleanupSchema),
  runMaintenanceCleanup,
);

// DELETE /api/users/me - Self-service account deletion (Authenticated User)
router.delete(
  "/me",
  requireAuth,
  deleteMyAccountLimiter,
  validateRequest(deleteMyAccountSchema),
  deleteMyAccount,
);

// PATCH /api/users/profile/image - Upload and update profile image for current user
router.patch(
  "/profile/image",
  requireAuth,
  profileImageUpload,
  normalizeSingleFile,
  validateRequest(profileImageBodySchema),
  updateUserProfileImage,
);

router.patch(
  "/me/google-drive-status",
  requireAuth,
  googleDriveStatusLimiter,
  validateRequest(updateGoogleDriveStatusSchema),
  updateGoogleDriveConnectionStatus,
);

// GET /api/users/me/ugc-terms & POST /api/users/me/ugc-terms - Community Guidelines Acceptance
router.get("/me/ugc-terms", requireAuth, getUgcTermsStatus);
router.post("/me/ugc-terms", requireAuth, ugcTermsLimiter, acceptUgcTerms);

// GET /api/users - Get All Users with filtering, pagination, search, and caching (Admin Only)
router.get(
  "/",
  requireAuth,
  requireAdmin,
  adminUsersReadLimiter,
  validateRequest(getUsersQuerySchema),
  getAllUsers,
);

// PATCH /api/users/:id/restrict - Restrict or Unrestrict User (Admin Only)
router.patch(
  "/:id/restrict",
  requireAuth,
  requireAdmin,
  adminUsersWriteLimiter,
  validateRequest(restrictUserSchema),
  restrictUser,
);

// PATCH /api/users/:id/role - Update Student Special Role (Admin Only)
router.patch(
  "/:id/role",
  requireAuth,
  requireAdmin,
  adminUsersWriteLimiter,
  validateRequest(updateRoleSchema),
  updateStudentRole,
);

// PATCH /api/users/:id/teacher-position - Update Teacher Designation & Leadership Role (Admin Only)
router.patch(
  "/:id/teacher-position",
  requireAuth,
  requireAdmin,
  adminUsersWriteLimiter,
  validateRequest(updateTeacherPositionSchema),
  updateTeacherPosition,
);

// PATCH /api/users/:id/teacher-profile - Full Teacher Profile Edit (Admin Only)
router.patch(
  "/:id/teacher-profile",
  requireAuth,
  requireAdmin,
  adminUsersWriteLimiter,
  validateRequest(adminUpdateTeacherProfileSchema),
  adminUpdateTeacherProfile,
);

// PATCH /api/users/:id/student-profile - Full Student Profile Edit (Admin Only)
router.patch(
  "/:id/student-profile",
  requireAuth,
  requireAdmin,
  adminUsersWriteLimiter,
  validateRequest(adminUpdateStudentProfileSchema),
  adminUpdateStudentProfile,
);

export const userRoutes = router;
