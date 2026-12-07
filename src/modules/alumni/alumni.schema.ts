import { z } from "zod";
import {
  isSafePublicHttpsUrl,
  phoneNumberSanitizer,
  urlSanitizer,
} from "../../utils/url-validators";
import { ALUMNI_LIMITS, deduplicateAlumniSkills } from "./alumni.domain";

const STUDENT_ID_REGEX = new RegExp(
  `^\\d{${ALUMNI_LIMITS.studentIdMin},${ALUMNI_LIMITS.studentIdMax}}$`,
);
const EMAIL_FORMAT_SCHEMA = z.string().email();

const collapseSpaces = (val: string): string => val.trim().replace(/\s+/g, " ");

const optionalCollapsedString = (maxLength: number, label: string) =>
  z
    .string()
    .transform((val) => {
      const normalized = collapseSpaces(val);
      return normalized.length > 0 ? normalized : null;
    })
    .refine(
      (val) => val === null || val.length <= maxLength,
      `${label} must not exceed ${maxLength} characters`,
    )
    .optional()
    .nullable();

const optionalStudentIdField = z
  .string()
  .transform((val) => {
    const stripped = val.replace(/\s+/g, "");
    return stripped.length > 0 ? stripped : null;
  })
  .refine(
    (val) => val === null || STUDENT_ID_REGEX.test(val),
    `Student ID must be ${ALUMNI_LIMITS.studentIdMin} to ${ALUMNI_LIMITS.studentIdMax} digits`,
  )
  .optional()
  .nullable();

const optionalEmailField = z
  .string()
  .transform((val) => {
    const normalized = val.trim().toLowerCase();
    return normalized.length > 0 ? normalized : null;
  })
  .refine(
    (val) => val === null || val.length <= ALUMNI_LIMITS.emailMax,
    `Email must not exceed ${ALUMNI_LIMITS.emailMax} characters`,
  )
  .refine(
    (val) => val === null || EMAIL_FORMAT_SCHEMA.safeParse(val).success,
    "Invalid email address",
  )
  .optional()
  .nullable();

const optionalPhoneField = phoneNumberSanitizer
  .transform((val) => (val ? val : null))
  .optional()
  .nullable();

const optionalPublicHttpUrlField = urlSanitizer
  .transform((val) => (val ? val : null))
  .optional()
  .nullable();

const optionalImageHttpsUrlField = z
  .string()
  .trim()
  .max(
    ALUMNI_LIMITS.imageUrlMax,
    `Image URL must not exceed ${ALUMNI_LIMITS.imageUrlMax} characters`,
  )
  .transform((val) => (val.length > 0 ? val : null))
  .refine(
    (val) => val === null || isSafePublicHttpsUrl(val),
    "Image URL must be a valid public HTTPS URL",
  )
  .optional()
  .nullable();

const skillsField = z
  .union([
    z
      .array(
        z
          .string()
          .max(
            ALUMNI_LIMITS.skillsRawItemMax,
            `Each skill must not exceed ${ALUMNI_LIMITS.skillsRawItemMax} characters`,
          ),
      )
      .max(
        ALUMNI_LIMITS.skillsRawMaxCount,
        `Cannot supply more than ${ALUMNI_LIMITS.skillsRawMaxCount} skill entries`,
      ),
    z
      .string()
      .max(
        ALUMNI_LIMITS.skillsRawStringMax,
        `Skills input must not exceed ${ALUMNI_LIMITS.skillsRawStringMax} characters`,
      )
      .transform((s) => s.split(/[,;]/)),
  ])
  .transform((items) => deduplicateAlumniSkills(items))
  .refine(
    (items) => items.length <= ALUMNI_LIMITS.skillsMaxCount,
    `Cannot exceed ${ALUMNI_LIMITS.skillsMaxCount} skills`,
  )
  .refine(
    (items) =>
      items.every(
        (item) => item.length >= 1 && item.length <= ALUMNI_LIMITS.skillItemMax,
      ),
    `Each skill must be between 1 and ${ALUMNI_LIMITS.skillItemMax} characters`,
  );

const alumniBaseFields = z.object({
  studentId: optionalStudentIdField,
  name: z
    .string({ error: "Name is required" })
    .transform(collapseSpaces)
    .pipe(
      z
        .string()
        .min(
          ALUMNI_LIMITS.nameMin,
          `Name must be at least ${ALUMNI_LIMITS.nameMin} characters`,
        )
        .max(
          ALUMNI_LIMITS.nameMax,
          `Name must not exceed ${ALUMNI_LIMITS.nameMax} characters`,
        ),
    ),
  email: optionalEmailField,
  phone: optionalPhoneField,
  batch: z
    .string({ error: "Batch is required" })
    .transform(collapseSpaces)
    .pipe(
      z
        .string()
        .min(1, "Batch is required")
        .max(
          ALUMNI_LIMITS.batchMax,
          `Batch must not exceed ${ALUMNI_LIMITS.batchMax} characters`,
        ),
    ),
  graduationYear: z.coerce
    .number()
    .int("Graduation year must be a whole number")
    .min(
      ALUMNI_LIMITS.graduationYearMin,
      `Graduation year must be at least ${ALUMNI_LIMITS.graduationYearMin}`,
    )
    .max(
      ALUMNI_LIMITS.graduationYearMax,
      `Graduation year cannot exceed ${ALUMNI_LIMITS.graduationYearMax}`,
    ),
  department: z
    .string({ error: "Department is required" })
    .transform(collapseSpaces)
    .pipe(
      z
        .string()
        .min(1, "Department is required")
        .max(
          ALUMNI_LIMITS.departmentMax,
          `Department must not exceed ${ALUMNI_LIMITS.departmentMax} characters`,
        ),
    ),
  degree: optionalCollapsedString(ALUMNI_LIMITS.degreeMax, "Degree"),
  currentCompany: optionalCollapsedString(
    ALUMNI_LIMITS.companyMax,
    "Current company",
  ),
  currentPosition: optionalCollapsedString(
    ALUMNI_LIMITS.positionMax,
    "Current position",
  ),
  skills: skillsField,
  linkedInUrl: optionalPublicHttpUrlField,
  personalWebsiteUrl: optionalPublicHttpUrlField,
  image: optionalImageHttpsUrlField,
});

const alumniCreateItemSchema = alumniBaseFields.extend({
  skills: skillsField.default([]),
});

const queryIntField = (
  field: string,
  min: number,
  max: number,
  defaultValue: number,
) =>
  z.preprocess(
    (val) => {
      if (val === undefined || val === null || val === "") {
        return defaultValue;
      }
      if (typeof val === "string") {
        const trimmed = val.trim();
        if (!/^\d+$/.test(trimmed)) return Number.NaN;
        return Number(trimmed);
      }
      if (typeof val === "number") {
        return val;
      }
      return Number.NaN;
    },
    z
      .number()
      .int(`${field} must be a whole number`)
      .min(min, `${field} must be at least ${min}`)
      .max(max, `${field} must not exceed ${max}`),
  );

export const alumniIdParamSchema = z.object({
  params: z.object({
    id: z.string().uuid("Invalid alumni ID"),
  }),
});

export const getAlumniQuerySchema = z.object({
  query: z.object({
    page: queryIntField("Page", 1, ALUMNI_LIMITS.maxPage, 1),
    limit: queryIntField(
      "Limit",
      1,
      ALUMNI_LIMITS.maxLimit,
      ALUMNI_LIMITS.defaultLimit,
    ),
    department: z
      .string()
      .trim()
      .max(
        ALUMNI_LIMITS.departmentFilterMax,
        `Department filter must not exceed ${ALUMNI_LIMITS.departmentFilterMax} characters`,
      )
      .transform((val) => (val.length > 0 ? val : undefined))
      .optional(),
    search: z
      .string()
      .trim()
      .max(
        ALUMNI_LIMITS.searchMax,
        `Search query must not exceed ${ALUMNI_LIMITS.searchMax} characters`,
      )
      .transform((val) => (val.length > 0 ? val : undefined))
      .optional(),
  }),
});

export const createAlumniSchema = z.object({
  body: alumniCreateItemSchema,
});

export const bulkCreateAlumniSchema = z.object({
  body: z.preprocess(
    (val) => {
      if (
        typeof val === "object" &&
        val !== null &&
        !Array.isArray(val) &&
        "alumni" in val
      ) {
        return (val as { alumni: unknown }).alumni;
      }
      return val;
    },
    z
      .array(alumniCreateItemSchema)
      .min(1, "At least 1 alumni record required")
      .max(
        ALUMNI_LIMITS.bulkMaxRecords,
        `Maximum ${ALUMNI_LIMITS.bulkMaxRecords} records allowed per bulk import`,
      ),
  ),
});

export const updateAlumniSchema = z.object({
  params: z.object({
    id: z.string().uuid("Invalid alumni ID"),
  }),
  body: alumniBaseFields
    .partial()
    .refine((data) => Object.keys(data).length > 0, {
      message: "At least one field must be provided for update",
    }),
});

export type GetAlumniQuery = z.infer<typeof getAlumniQuerySchema>["query"];
export type CreateAlumniPayload = z.infer<typeof createAlumniSchema>["body"];
export type UpdateAlumniPayload = z.infer<typeof updateAlumniSchema>["body"];
