import { z } from "zod";
import { BLOOD_GROUP_VALUES } from "../../constants/enums";
import { MAX_PASSWORD_LENGTH } from "../../utils/password-validator";
import { phoneNumberSanitizer, urlSanitizer } from "../../utils/url-validators";

const VALID_DAYS_OF_WEEK = [
  "Sunday",
  "Monday",
  "Tuesday",
  "Wednesday",
  "Thursday",
  "Friday",
  "Saturday",
] as const;

export const academicQualificationItemSchema = z
  .object({
    id: z.string().trim().max(100).optional(),
    degree: z.string().trim().max(100).optional(),
    field: z.string().trim().max(150).optional().nullable(),
    institution: z.string().trim().max(200).optional().nullable(),
    passingYear: z
      .union([z.string().trim().max(10), z.number().int().min(1900).max(2100)])
      .optional()
      .nullable(),
    year: z
      .union([z.string().trim().max(10), z.number().int().min(1900).max(2100)])
      .optional()
      .nullable(),
    honors: z.string().trim().max(200).optional().nullable(),
  })
  .refine(
    (item) => Boolean(item.degree?.trim() || item.field?.trim()),
    { message: "Each qualification must include a degree or field" },
  );

export const strongPasswordSchema = z
  .string()
  .min(8, "Password must be at least 8 characters long")
  .max(
    MAX_PASSWORD_LENGTH,
    `Password must not exceed ${MAX_PASSWORD_LENGTH} characters`,
  )
  .regex(/[A-Z]/, "Password must contain at least one uppercase letter (A-Z)")
  .regex(/[a-z]/, "Password must contain at least one lowercase letter (a-z)")
  .regex(/[0-9]/, "Password must contain at least one number (0-9)")
  .regex(
    /[^A-Za-z0-9]/,
    "Password must contain at least one special character (e.g. !@#$%^&*)",
  );

export const registerTeacherSchema = z.object({
  body: z.object({
    teacherId: z
      .string()
      .trim()
      .min(1, "Teacher ID is required")
      .max(20, "Teacher ID must not exceed 20 characters")
      .regex(/^\d+$/, "Teacher ID must be a valid numeric integer"),
    name: z
      .string()
      .trim()
      .min(2, "Name must be at least 2 characters long")
      .max(100, "Name must not exceed 100 characters")
      .transform((val) =>
        val.replace(/\s+/g, " ").replace(/(?:^|\s)\S/g, (c) => c.toUpperCase())
      ),
    email: z
      .string()
      .trim()
      .toLowerCase()
      .email("Must be a valid email address")
      .max(150, "Email must not exceed 150 characters"),
    password: z
      .union([z.literal(""), strongPasswordSchema])
      .nullable()
      .optional()
      .transform((val) => (!val ? undefined : val)),
    designation: z
      .string()
      .trim()
      .min(1, "Designation is required (e.g., Lecturer, Professor)")
      .max(100, "Designation must not exceed 100 characters"),
    department: z
      .string()
      .trim()
      .min(1, "Department is required")
      .max(100, "Department must not exceed 100 characters"),
    faculty: z
      .string()
      .trim()
      .min(1, "Faculty is required")
      .max(100, "Faculty must not exceed 100 characters"),
    officeRoom: z
      .string()
      .trim()
      .max(20, "Office room must not exceed 20 characters")
      .regex(/^\d*$/, "Office room must contain numbers only")
      .optional()
      .nullable(),
    dayOff: z
      .enum(VALID_DAYS_OF_WEEK)
      .or(z.literal(""))
      .nullable()
      .optional(),
    advisoryBatch: z
      .union([
        z.number().int().positive().max(99999),
        z
          .string()
          .trim()
          .regex(/^\d+$/)
          .transform(Number)
          .pipe(z.number().int().positive().max(99999)),
      ])
      .nullable()
      .optional(),
    consultationSlots: z
      .array(
        z.object({
          day: z.string().trim().min(1, "Consultation day is required").max(30),
          startTime: z.string().trim().min(1, "Start time is required").max(20),
          endTime: z.string().trim().min(1, "End time is required").max(20),
        }),
      )
      .max(50, "Maximum 50 consultation slots allowed")
      .nullable()
      .optional(),
    expertiseFields: z
      .array(z.string().trim().min(1).max(100))
      .max(50, "Maximum 50 expertise fields allowed")
      .optional(),
    academicQualifications: z
      .array(academicQualificationItemSchema)
      .max(20, "Maximum 20 academic qualifications allowed")
      .optional()
      .nullable(),
    linkedInUrl: urlSanitizer.optional().nullable(),
    personalWebsiteUrl: urlSanitizer.optional().nullable(),
  }),
});

export type RegisterTeacherPayload = z.infer<
  typeof registerTeacherSchema
>["body"];

const baseTeacherProfileUpdateFields = {
  name: z.string().trim().min(2).max(100).optional(),
  phoneNumber: phoneNumberSanitizer.optional().nullable(),
  bloodGroup: z.enum(BLOOD_GROUP_VALUES).nullable().optional(),
  officeRoom: z
    .string()
    .trim()
    .max(20)
    .regex(/^\d*$/, "Office room must contain numbers only")
    .optional()
    .nullable(),
  advisoryBatch: z
    .union([
      z.number().int().positive().max(99999),
      z
        .string()
        .trim()
        .regex(/^\d+$/)
        .transform(Number)
        .pipe(z.number().int().positive().max(99999)),
    ])
    .nullable()
    .optional(),
  dayOff: z
    .enum(VALID_DAYS_OF_WEEK)
    .or(z.literal(""))
    .nullable()
    .optional(),
  consultationSlots: z
    .array(
      z.object({
        day: z.string().trim().min(1, "Consultation day is required").max(30),
        startTime: z.string().trim().min(1, "Start time is required").max(20),
        endTime: z.string().trim().min(1, "End time is required").max(20),
      }),
    )
    .max(50)
    .nullable()
    .optional(),
  expertiseFields: z
    .array(z.string().trim().min(1).max(100))
    .max(50)
    .optional(),
  academicQualifications: z
    .array(academicQualificationItemSchema)
    .max(20)
    .optional()
    .nullable(),
  linkedInUrl: urlSanitizer.optional().nullable(),
  personalWebsiteUrl: urlSanitizer.optional().nullable(),
};

export const updateTeacherProfileSchema = z.object({
  body: z.object(baseTeacherProfileUpdateFields),
});

export const adminTeacherProfileUpdateBodySchema = z
  .object({
    ...baseTeacherProfileUpdateFields,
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
    department: z
      .string()
      .trim()
      .min(1, "Department cannot be empty")
      .max(100, "Department must not exceed 100 characters")
      .optional(),
    faculty: z
      .string()
      .trim()
      .min(1, "Faculty cannot be empty")
      .max(100, "Faculty must not exceed 100 characters")
      .optional(),
  })
  .refine((body) => Object.keys(body).length > 0, {
    message: "At least one profile field must be provided.",
  });

export type UpdateTeacherPayload = z.infer<
  typeof updateTeacherProfileSchema
>["body"];

export type AdminUpdateTeacherProfilePayload = z.infer<
  typeof adminTeacherProfileUpdateBodySchema
>;
