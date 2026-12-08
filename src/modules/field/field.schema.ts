import { z } from "zod";
import { BOOKING_STATUS_VALUES } from "../../constants/enums";
import {
  FIELD_LIMITS,
  collapseSingleLineText,
  deriveCanonicalBookingDate,
  parseDhakaDateBoundary,
  parseStrictIsoTimestamp,
  sanitizeMultilineText,
  validateBookingTimeSlot,
  validateScheduleDateRange,
} from "./field.domain";

const DIGITS_ONLY_REGEX = /^\d+$/;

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

const optionalBookingStatusQueryField = z.preprocess(
  (val) => {
    if (val === undefined || val === null) return undefined;
    if (typeof val !== "string") return val;
    const upper = val.trim().toUpperCase();
    if (!upper || upper === "ALL") return undefined;
    return upper;
  },
  z
    .enum(BOOKING_STATUS_VALUES, {
      message: "Status must be ALL, PENDING, APPROVED, or REJECTED",
    })
    .optional(),
);

const optionalDhakaDateQueryField = (
  bound: "start" | "end",
  fieldLabel: string,
) =>
  z.preprocess(
    (val) => {
      if (val === undefined || val === null) return undefined;
      if (typeof val === "string") {
        const trimmed = val.trim();
        if (trimmed.length === 0) return undefined;
        return parseDhakaDateBoundary(trimmed, bound) ?? trimmed;
      }
      if (val instanceof Date) {
        return parseDhakaDateBoundary(val, bound) ?? val;
      }
      return val;
    },
    z.date({ message: `${fieldLabel} must be a valid date` }).optional(),
  );

const strictTimestampField = (fieldLabel: string) =>
  z.preprocess(
    (val) => {
      if (val === undefined || val === null || val === "") return undefined;
      if (typeof val === "string" || val instanceof Date) {
        return parseStrictIsoTimestamp(val) ?? val;
      }
      return val;
    },
    z.date({ message: `${fieldLabel} must be a valid ISO timestamp with timezone` }),
  );

export const bookingIdParamSchema = z.object({
  params: z.object({
    id: z.string().uuid("Invalid booking ID"),
  }),
});

export const updateFieldSettingsSchema = z.object({
  body: z
    .object({
      isBookingOpen: z
        .boolean({ message: "isBookingOpen must be a boolean" })
        .optional(),
      closedNotice: z.preprocess(
        (val) => {
          if (val === undefined) return undefined;
          if (val === null) return null;
          if (typeof val !== "string") return val;
          const clean = sanitizeMultilineText(val);
          return clean.length === 0 ? null : clean;
        },
        z
          .string({ message: "closedNotice must be a string" })
          .max(
            FIELD_LIMITS.closedNoticeMax,
            `Closed notice cannot exceed ${FIELD_LIMITS.closedNoticeMax} characters`,
          )
          .nullable()
          .optional(),
      ),
    })
    .refine(
      (data) =>
        data.isBookingOpen !== undefined || data.closedNotice !== undefined,
      {
        message: "At least one setting field must be provided",
      },
    ),
});

export const bookFieldSchema = z.object({
  body: z
    .object({
      purpose: z
        .string({ message: "Purpose is required" })
        .transform((val) => collapseSingleLineText(val))
        .pipe(
          z
            .string()
            .min(
              FIELD_LIMITS.purposeMin,
              `Purpose must be at least ${FIELD_LIMITS.purposeMin} characters`,
            )
            .max(
              FIELD_LIMITS.purposeMax,
              `Purpose cannot exceed ${FIELD_LIMITS.purposeMax} characters`,
            ),
        ),
      startTime: strictTimestampField("Start time"),
      endTime: strictTimestampField("End time"),
    })
    .superRefine((data, ctx) => {
      const check = validateBookingTimeSlot(data.startTime, data.endTime);
      if (!check.valid) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: check.message,
          path: [check.path],
        });
      }
    })
    .transform((data) => ({
      purpose: data.purpose,
      startTime: data.startTime,
      endTime: data.endTime,
      bookingDate: deriveCanonicalBookingDate(data.startTime),
    })),
});

export const updateBookingStatusSchema = z.object({
  params: z.object({
    id: z.string().uuid("Invalid booking ID"),
  }),
  body: z.object({
    status: z.enum(["APPROVED", "REJECTED"], {
      message: "Status must be APPROVED or REJECTED",
    }),
  }),
});

export const getAllBookingsQuerySchema = z.object({
  query: z
    .object({
      page: boundedQueryInt(FIELD_LIMITS.maxPage, FIELD_LIMITS.defaultPage, "Page"),
      limit: boundedQueryInt(
        FIELD_LIMITS.maxLimit,
        FIELD_LIMITS.defaultLimit,
        "Limit",
      ),
      status: optionalBookingStatusQueryField,
      search: singleOptionalQueryString(FIELD_LIMITS.searchMax, "Search"),
      startDate: optionalDhakaDateQueryField("start", "Start date"),
      endDate: optionalDhakaDateQueryField("end", "End date"),
    })
    .refine(
      (data) =>
        !data.startDate ||
        !data.endDate ||
        data.endDate.getTime() >= data.startDate.getTime(),
      {
        message: "End date must be on or after start date",
        path: ["endDate"],
      },
    ),
});

export const getMyBookingsQuerySchema = z.object({
  query: z.object({
    page: boundedQueryInt(FIELD_LIMITS.maxPage, FIELD_LIMITS.defaultPage, "Page"),
    limit: boundedQueryInt(
      FIELD_LIMITS.maxLimit,
      FIELD_LIMITS.defaultLimit,
      "Limit",
    ),
    status: optionalBookingStatusQueryField,
  }),
});

export const getScheduleQuerySchema = z.object({
  query: z
    .object({
      startDate: optionalDhakaDateQueryField("start", "Start date"),
      endDate: optionalDhakaDateQueryField("end", "End date"),
      limit: boundedQueryInt(
        FIELD_LIMITS.scheduleMaxLimit,
        FIELD_LIMITS.scheduleDefaultLimit,
        "Limit",
      ),
    })
    .superRefine((data, ctx) => {
      if (data.startDate && data.endDate) {
        const rangeCheck = validateScheduleDateRange(
          data.startDate,
          data.endDate,
        );
        if (!rangeCheck.valid) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: rangeCheck.message,
            path: ["endDate"],
          });
        }
      }
    }),
});

export type UpdateFieldSettingsPayload = z.infer<
  typeof updateFieldSettingsSchema
>["body"];
export type BookFieldPayload = z.infer<typeof bookFieldSchema>["body"];
export type UpdateBookingStatusPayload = z.infer<
  typeof updateBookingStatusSchema
>["body"];
export type GetAllBookingsQuery = z.infer<
  typeof getAllBookingsQuerySchema
>["query"];
export type GetMyBookingsQuery = z.infer<
  typeof getMyBookingsQuerySchema
>["query"];
export type GetScheduleQuery = z.infer<
  typeof getScheduleQuerySchema
>["query"];
