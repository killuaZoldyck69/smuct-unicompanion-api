import { z } from "zod";
import { BLOOD_GROUP_VALUES } from "../../constants/enums";
import {
  isSafePublicHttpsUrl,
  phoneNumberSanitizer,
  urlSanitizer,
} from "../../utils/url-validators";
import { adminTeacherProfileUpdateBodySchema } from "../teacher/teacher.schema";

export const userIdParamSchema = z.object({
  id: z.string().uuid("Invalid user ID format."),
});

export const updateRoleSchema = z.object({
  params: userIdParamSchema,
  body: z.object({
    action: z.enum(["MAKE_CR", "REMOVE_ROLE"], {
      message: "Invalid action. Must be MAKE_CR or REMOVE_ROLE",
    }),
  }),
});

export const restrictUserSchema = z.object({
  params: userIdParamSchema,
  body: z.object({
    isRestricted: z.boolean().default(true),
  }),
});

export const updateGoogleDriveStatusSchema = z.object({
  body: z.object({
    isConnected: z.boolean(),
    email: z.string().email("Invalid Google Drive email").optional().nullable(),
  }),
});

export type RestrictUserPayload = z.infer<typeof restrictUserSchema>["body"];

export type UpdateRolePayload = z.infer<typeof updateRoleSchema>["body"];

export const updateTeacherPositionSchema = z.object({
  params: userIdParamSchema,
  body: z
    .object({
      designation: z
        .string()
        .trim()
        .min(2, "Designation must be at least 2 characters")
        .max(100, "Designation must not exceed 100 characters")
        .optional(),
      administrativeRole: z
        .string()
        .trim()
        .max(100, "Administrative role must not exceed 100 characters")
        .nullable()
        .optional(),
    })
    .refine(
      (body) =>
        body.designation !== undefined || body.administrativeRole !== undefined,
      {
        message:
          "At least one field (designation or administrativeRole) must be provided.",
      },
    ),
});

export type UpdateTeacherPositionPayload = z.infer<
  typeof updateTeacherPositionSchema
>["body"];

export const adminUpdateTeacherProfileSchema = z.object({
  params: userIdParamSchema,
  body: adminTeacherProfileUpdateBodySchema,
});

export const deleteMyAccountSchema = z.object({
  body: z.object({
    confirmation: z.literal("DELETE", {
      message: 'Confirmation must be exactly "DELETE".',
    }),
    password: z
      .string({ message: "Current password is required." })
      .min(1, "Current password is required.")
      .max(128, "Password must not exceed 128 characters."),
  }),
});

export type DeleteMyAccountPayload = z.infer<
  typeof deleteMyAccountSchema
>["body"];

export const profileImageBodySchema = z.object({
  body: z
    .object({
      image: z.string().max(4_500_000, "Base64 image payload too large").optional(),
      imageUrl: z
        .string()
        .trim()
        .max(500, "Image URL must not exceed 500 characters")
        .refine(
          (val) => !val || isSafePublicHttpsUrl(val),
          "Image URL must be a valid public HTTPS URL.",
        )
        .optional(),
    })
    .optional(),
});

export const adminUpdateStudentProfileSchema = z.object({
  params: userIdParamSchema,
  body: z
    .object({
      name: z
        .string()
        .trim()
        .min(2, "Name must be at least 2 characters")
        .max(100, "Name must not exceed 100 characters")
        .optional(),
      phoneNumber: phoneNumberSanitizer.optional().nullable(),
      bloodGroup: z.enum(BLOOD_GROUP_VALUES).nullable().optional(),
      studentId: z
        .string()
        .trim()
        .min(1, "Student ID cannot be empty")
        .max(20, "Student ID must not exceed 20 characters")
        .optional(),
      faculty: z
        .string()
        .trim()
        .min(1, "Faculty cannot be empty")
        .max(150)
        .optional(),
      department: z
        .string()
        .trim()
        .min(1, "Department cannot be empty")
        .max(150)
        .optional(),
      program: z
        .string()
        .trim()
        .min(1, "Program cannot be empty")
        .max(150)
        .optional(),
      batch: z
        .string()
        .trim()
        .min(1, "Batch cannot be empty")
        .max(20)
        .optional(),
      currentSemester: z.number().int().min(1).max(12).optional(),
      section: z
        .string()
        .trim()
        .min(1, "Section cannot be empty")
        .max(10)
        .optional(),
      currentTerm: z.string().trim().max(50).nullable().optional(),
      isCR: z.boolean().optional(),
      skills: z.array(z.string().trim().min(1).max(60)).max(50).optional(),
      linkedInUrl: urlSanitizer.optional().nullable(),
      personalWebsiteUrl: urlSanitizer.optional().nullable(),
    })
    .refine((body) => Object.keys(body).length > 0, {
      message: "At least one profile field must be provided.",
    }),
});

export type AdminUpdateStudentProfilePayload = z.infer<
  typeof adminUpdateStudentProfileSchema
>["body"];

export const maintenanceCleanupSchema = z.object({
  query: z.object({
    hours: z.coerce.number().int().min(1).max(720).default(24),
  }),
});

export const getUsersQuerySchema = z.object({
  query: z.object({
    page: z.coerce.number().int().min(1).max(200).default(1),
    limit: z.coerce.number().int().min(1).max(100).default(20),
    role: z.enum(["ADMIN", "STUDENT", "TEACHER"]).optional(),
    department: z.string().trim().max(150).optional(),
    tag: z.enum(["ALL", "CR"]).optional(),
    search: z.string().trim().max(100).optional(),
  }),
});

export type GetUsersQuery = z.infer<typeof getUsersQuerySchema>["query"];
