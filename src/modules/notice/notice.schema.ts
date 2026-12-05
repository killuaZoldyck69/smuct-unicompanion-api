import { z } from "zod";
import {
  NOTICE_CATEGORIES,
  NOTICE_LIMITS,
  NOTICE_QUERY_CATEGORIES,
  NOTICE_SORT_FIELDS,
  NOTICE_SORT_ORDERS,
} from "./notice.domain";

export { NOTICE_CATEGORIES };

export const noticeCategoryEnum = z.enum(NOTICE_CATEGORIES);
export const noticeQueryCategoryEnum = z.enum(NOTICE_QUERY_CATEGORIES);

const normalizeCategoryInput = (val: unknown) =>
  typeof val === "string" ? val.trim().toUpperCase() : val;

const referenceNoField = (emptyMessage: string) =>
  z
    .string()
    .trim()
    .min(1, emptyMessage)
    .max(
      NOTICE_LIMITS.referenceNoMax,
      `Reference number cannot exceed ${NOTICE_LIMITS.referenceNoMax} characters`,
    );

const titleField = (emptyMessage: string) =>
  z
    .string()
    .trim()
    .min(1, emptyMessage)
    .max(
      NOTICE_LIMITS.titleMax,
      `Title cannot exceed ${NOTICE_LIMITS.titleMax} characters`,
    );

const bodyField = (emptyMessage: string) =>
  z
    .string()
    .trim()
    .min(1, emptyMessage)
    .max(
      NOTICE_LIMITS.bodyHtmlMax,
      `Body cannot exceed ${NOTICE_LIMITS.bodyHtmlMax} characters`,
    );

const issuerNameField = (emptyMessage: string) =>
  z
    .string()
    .trim()
    .min(1, emptyMessage)
    .max(
      NOTICE_LIMITS.issuerNameMax,
      `Issuer name cannot exceed ${NOTICE_LIMITS.issuerNameMax} characters`,
    );

const issuerDesignationField = (emptyMessage: string) =>
  z
    .string()
    .trim()
    .min(1, emptyMessage)
    .max(
      NOTICE_LIMITS.issuerDesignationMax,
      `Issuer designation cannot exceed ${NOTICE_LIMITS.issuerDesignationMax} characters`,
    );

const copyToArraySchema = z
  .array(
    z
      .string()
      .trim()
      .min(1, "Recipient cannot be empty")
      .max(
        NOTICE_LIMITS.copyToItemMax,
        `Each recipient cannot exceed ${NOTICE_LIMITS.copyToItemMax} characters`,
      ),
  )
  .max(
    NOTICE_LIMITS.copyToMaxItems,
    `Cannot specify more than ${NOTICE_LIMITS.copyToMaxItems} recipients`,
  );

const idempotencyKeyField = z
  .string()
  .trim()
  .min(
    NOTICE_LIMITS.idempotencyKeyMin,
    `Idempotency key must be at least ${NOTICE_LIMITS.idempotencyKeyMin} characters`,
  )
  .max(
    NOTICE_LIMITS.idempotencyKeyMax,
    `Idempotency key cannot exceed ${NOTICE_LIMITS.idempotencyKeyMax} characters`,
  )
  .regex(/^[A-Za-z0-9:_-]+$/, "Invalid idempotency key format");

export const createNoticeSchema = z.object({
  body: z.object({
    referenceNo: referenceNoField("Reference / Memo number is required"),
    title: titleField("Title is required"),
    category: z.preprocess(
      normalizeCategoryInput,
      noticeCategoryEnum.default("GENERAL"),
    ),
    body: bodyField("Body is required"),
    issuerName: issuerNameField("Issuer name is required"),
    issuerDesignation: issuerDesignationField("Issuer designation is required"),
    copyTo: copyToArraySchema.optional().default([]),
    idempotencyKey: idempotencyKeyField.optional(),
  }),
});

export type CreateNoticePayload = z.infer<typeof createNoticeSchema>["body"];

export const updateNoticeSchema = z.object({
  params: z.object({
    id: z.string().uuid("Invalid notice ID format"),
  }),
  body: z
    .object({
      referenceNo: referenceNoField("Reference number cannot be empty").optional(),
      title: titleField("Title cannot be empty").optional(),
      category: z
        .preprocess(normalizeCategoryInput, noticeCategoryEnum.optional())
        .optional(),
      body: bodyField("Body cannot be empty").optional(),
      issuerName: issuerNameField("Issuer name cannot be empty").optional(),
      issuerDesignation: issuerDesignationField(
        "Issuer designation cannot be empty",
      ).optional(),
      copyTo: copyToArraySchema.optional(),
    })
    .refine((val) => Object.keys(val).length > 0, {
      message: "At least one field must be provided to update a notice.",
    }),
});

export type UpdateNoticePayload = z.infer<typeof updateNoticeSchema>["body"];

export const noticeIdParamSchema = z.object({
  params: z.object({
    id: z.string().uuid("Invalid notice ID format"),
  }),
});

export const getNoticesQuerySchema = z.object({
  query: z.object({
    page: z.coerce
      .number()
      .int()
      .min(1)
      .max(NOTICE_LIMITS.maxPage)
      .default(NOTICE_LIMITS.defaultPage),
    limit: z.coerce
      .number()
      .int()
      .min(1)
      .max(NOTICE_LIMITS.maxLimit)
      .default(NOTICE_LIMITS.defaultLimit),
    search: z
      .string()
      .trim()
      .max(
        NOTICE_LIMITS.searchMax,
        `Search query cannot exceed ${NOTICE_LIMITS.searchMax} characters`,
      )
      .optional(),
    category: z.preprocess((val) => {
      if (typeof val !== "string") return val;
      const trimmed = val.trim().toUpperCase();
      return trimmed === "" ? undefined : trimmed;
    }, noticeQueryCategoryEnum.optional()),
    sortBy: z.enum(NOTICE_SORT_FIELDS).optional().default("createdAt"),
    sortOrder: z.enum(NOTICE_SORT_ORDERS).optional().default("desc"),
  }),
});

export type GetNoticesQuery = z.infer<typeof getNoticesQuerySchema>["query"];
