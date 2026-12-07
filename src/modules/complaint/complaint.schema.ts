import { z } from "zod";
import { COMPLAINT_STATUS_VALUES } from "../../constants/enums";
import {
  COMPLAINT_CATEGORIES,
  COMPLAINT_LIMITS,
  normalizeComplaintCategory,
} from "./complaint.domain";

const DIGITS_ONLY_REGEX = /^\d+$/;

const singleOptionalQueryString = (maxLength: number, fieldLabel: string) =>
  z.preprocess(
    (val) => {
      if (val === undefined || val === null) return undefined;
      if (typeof val !== "string") return val;
      const trimmed = val.trim();
      return trimmed.length === 0 ? undefined : trimmed;
    },
    z
      .string({ message: `${fieldLabel} must be a single string` })
      .max(maxLength, `${fieldLabel} cannot exceed ${maxLength} characters`)
      .optional(),
  );

const boundedQueryInt = (
  max: number,
  defaultValue: number,
  fieldLabel: string,
) =>
  z.preprocess(
    (val) => {
      if (val === undefined || val === null) {
        return defaultValue;
      }
      if (typeof val === "string") {
        const trimmed = val.trim();
        if (trimmed.length === 0) return defaultValue;
        return DIGITS_ONLY_REGEX.test(trimmed)
          ? Number.parseInt(trimmed, 10)
          : NaN;
      }
      if (typeof val === "number") {
        return val;
      }
      return NaN;
    },
    z
      .number({
        message: `${fieldLabel} must be a whole number between 1 and ${max}`,
      })
      .int(`${fieldLabel} must be a whole number between 1 and ${max}`)
      .min(1, `${fieldLabel} must be at least 1`)
      .max(max, `${fieldLabel} cannot exceed ${max}`),
  );

const optionalStatusQueryField = z.preprocess(
  (val) => {
    if (val === undefined || val === null) return undefined;
    if (typeof val !== "string") return val;
    const upper = val.trim().toUpperCase();
    if (!upper || upper === "ALL") return undefined;
    return upper;
  },
  z
    .enum(COMPLAINT_STATUS_VALUES, {
      message: "Status must be ALL, PENDING, ACCEPTED, RESOLVED, or REJECTED",
    })
    .optional(),
);

const optionalCategoryQueryField = z.preprocess(
  (val) => {
    if (val === undefined || val === null) return undefined;
    if (typeof val !== "string") return val;
    const trimmed = val.trim();
    if (!trimmed || trimmed.toUpperCase() === "ALL") return undefined;
    return normalizeComplaintCategory(trimmed) ?? trimmed.replace(/\s+/g, " ");
  },
  z
    .string({ message: "Category must be a single string" })
    .max(
      COMPLAINT_LIMITS.categoryMax,
      `Category cannot exceed ${COMPLAINT_LIMITS.categoryMax} characters`,
    )
    .optional(),
);

const canonicalCategoryWriteField = z
  .string({ message: "Category is required" })
  .trim()
  .min(1, "Category is required")
  .max(
    COMPLAINT_LIMITS.categoryMax,
    `Category cannot exceed ${COMPLAINT_LIMITS.categoryMax} characters`,
  )
  .transform((val, ctx) => {
    const normalized = normalizeComplaintCategory(val);
    if (!normalized) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `Category must be one of: ${COMPLAINT_CATEGORIES.join(", ")}`,
      });
      return z.NEVER;
    }
    return normalized;
  });

const buildComplaintTitleField = (required: boolean) =>
  z
    .string({
      message: required ? "Title is required" : "Title must be a string",
    })
    .transform((val) => val.trim().replace(/\s+/g, " "))
    .pipe(
      z
        .string()
        .min(
          COMPLAINT_LIMITS.titleMin,
          `Title must be at least ${COMPLAINT_LIMITS.titleMin} characters`,
        )
        .max(
          COMPLAINT_LIMITS.titleMax,
          `Title cannot exceed ${COMPLAINT_LIMITS.titleMax} characters`,
        ),
    );

const buildComplaintDescriptionField = (required: boolean) =>
  z
    .string({
      message: required
        ? "Description is required"
        : "Description must be a string",
    })
    .trim()
    .min(
      COMPLAINT_LIMITS.descriptionMin,
      `Description must be at least ${COMPLAINT_LIMITS.descriptionMin} characters`,
    )
    .max(
      COMPLAINT_LIMITS.descriptionMax,
      `Description cannot exceed ${COMPLAINT_LIMITS.descriptionMax} characters`,
    );

const optionalAdminRemarksField = z.preprocess(
  (val) => {
    if (val === undefined) return undefined;
    if (val === null) return null;
    if (typeof val !== "string") return val;
    const trimmed = val.trim();
    return trimmed.length === 0 ? null : trimmed;
  },
  z
    .string({ message: "Remarks must be a string" })
    .max(
      COMPLAINT_LIMITS.adminRemarksMax,
      `Remarks cannot exceed ${COMPLAINT_LIMITS.adminRemarksMax} characters`,
    )
    .nullable()
    .optional(),
);

export const complaintIdParamSchema = z.object({
  params: z.object({
    id: z.string().uuid("Invalid complaint ID format"),
  }),
});

export const createComplaintSchema = z.object({
  body: z.object({
    title: buildComplaintTitleField(true),
    description: buildComplaintDescriptionField(true),
    category: canonicalCategoryWriteField,
    isAnonymous: z.boolean().optional().default(false),
  }),
});

export const updateComplaintSchema = z.object({
  params: z.object({
    id: z.string().uuid("Invalid complaint ID format"),
  }),
  body: z
    .object({
      title: buildComplaintTitleField(false).optional(),
      description: buildComplaintDescriptionField(false).optional(),
      category: canonicalCategoryWriteField.optional(),
      isAnonymous: z.boolean().optional(),
    })
    .refine(
      (data) => Object.values(data).some((value) => value !== undefined),
      "At least one field must be provided for update",
    ),
});

export const updateComplaintStatusSchema = z.object({
  params: z.object({
    id: z.string().uuid("Invalid complaint ID format"),
  }),
  body: z.object({
    status: z.enum(COMPLAINT_STATUS_VALUES, {
      message: "Status must be PENDING, ACCEPTED, RESOLVED, or REJECTED",
    }),
    adminRemarks: optionalAdminRemarksField,
  }),
});

export const getMyComplaintsQuerySchema = z.object({
  query: z.object({
    status: optionalStatusQueryField,
    page: boundedQueryInt(COMPLAINT_LIMITS.maxPage, 1, "Page"),
    limit: boundedQueryInt(
      COMPLAINT_LIMITS.maxLimit,
      COMPLAINT_LIMITS.defaultLimit,
      "Limit",
    ),
  }),
});

export const adminComplaintsQuerySchema = z.object({
  query: z.object({
    status: optionalStatusQueryField,
    search: singleOptionalQueryString(COMPLAINT_LIMITS.searchMax, "Search"),
    category: optionalCategoryQueryField,
    page: boundedQueryInt(COMPLAINT_LIMITS.maxPage, 1, "Page"),
    limit: boundedQueryInt(
      COMPLAINT_LIMITS.maxLimit,
      COMPLAINT_LIMITS.defaultLimit,
      "Limit",
    ),
  }),
});

export type ComplaintIdParamPayload = z.infer<
  typeof complaintIdParamSchema
>["params"];
export type CreateComplaintPayload = z.infer<
  typeof createComplaintSchema
>["body"];
export type UpdateComplaintPayload = z.infer<
  typeof updateComplaintSchema
>["body"];
export type UpdateComplaintStatusPayload = z.infer<
  typeof updateComplaintStatusSchema
>["body"];
export type GetMyComplaintsQueryPayload = z.infer<
  typeof getMyComplaintsQuerySchema
>["query"];
export type AdminComplaintsQueryPayload = z.infer<
  typeof adminComplaintsQuerySchema
>["query"];
