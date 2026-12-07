import { z } from "zod";
import { BLOOD_GROUP_VALUES } from "../../constants/enums";
import {
  BLOOD_LIMITS,
  BLOOD_URGENCY_VALUES,
  normalizeBloodUrgency,
} from "./blood.domain";

const DIGITS_ONLY_REGEX = /^\d+$/;

const bloodPostIdParams = z.object({
  id: z.string().uuid("Invalid blood request ID format"),
});

const singleLineTextField = (
  minLength: number,
  maxLength: number,
  fieldLabel: string,
) =>
  z
    .string({ message: `${fieldLabel} is required` })
    .transform((val) => val.trim().replace(/\s+/g, " "))
    .pipe(
      z
        .string()
        .min(
          minLength,
          `${fieldLabel} must be at least ${minLength} characters`,
        )
        .max(
          maxLength,
          `${fieldLabel} cannot exceed ${maxLength} characters`,
        ),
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

const optionalCleanBodyString = (
  maxLength: number,
  fieldLabel: string,
  singleLine = false,
) =>
  z.preprocess(
    (val) => {
      if (val === undefined) return undefined;
      if (val === null) return null;
      if (typeof val !== "string") return val;
      const cleaned = singleLine
        ? val.trim().replace(/\s+/g, " ")
        : val.trim();
      return cleaned.length === 0 ? null : cleaned;
    },
    z
      .string({ message: `${fieldLabel} must be a string` })
      .max(maxLength, `${fieldLabel} cannot exceed ${maxLength} characters`)
      .nullable()
      .optional(),
  );

const optionalCoordinate = (min: number, max: number, fieldLabel: string) =>
  z.preprocess(
    (val) => {
      if (val === undefined || val === null) return undefined;
      if (typeof val === "string") {
        const trimmed = val.trim();
        if (trimmed.length === 0) return undefined;
        const parsed = Number(trimmed);
        return Number.isFinite(parsed) ? parsed : NaN;
      }
      if (typeof val === "number") {
        return Number.isFinite(val) ? val : NaN;
      }
      return NaN;
    },
    z
      .number({
        message: `${fieldLabel} must be a valid coordinate between ${min} and ${max}`,
      })
      .min(min, `${fieldLabel} must be at least ${min}`)
      .max(max, `${fieldLabel} cannot exceed ${max}`)
      .optional(),
  );

const bagsNeededField = z.preprocess(
  (val) => {
    if (val === undefined || val === null) return BLOOD_LIMITS.bagsMin;
    if (typeof val === "string") {
      const trimmed = val.trim();
      if (trimmed.length === 0) return BLOOD_LIMITS.bagsMin;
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
      message: `Bags needed must be a whole number between ${BLOOD_LIMITS.bagsMin} and ${BLOOD_LIMITS.bagsMax}`,
    })
    .int("Bags needed must be a whole number")
    .min(
      BLOOD_LIMITS.bagsMin,
      `At least ${BLOOD_LIMITS.bagsMin} bag is required`,
    )
    .max(
      BLOOD_LIMITS.bagsMax,
      `Bags cannot exceed ${BLOOD_LIMITS.bagsMax}`,
    ),
);

const canonicalUrgencyWriteField = z
  .string({ message: "Urgency is required" })
  .trim()
  .min(1, "Urgency is required")
  .transform((val, ctx) => {
    const normalized = normalizeBloodUrgency(val);
    if (!normalized) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `Urgency must be one of: ${BLOOD_URGENCY_VALUES.join(", ")}`,
      });
      return z.NEVER;
    }
    return normalized;
  });

const optionalUrgencyQueryField = z.preprocess(
  (val) => {
    if (val === undefined || val === null) return undefined;
    if (typeof val !== "string") return val;
    const trimmed = val.trim();
    if (!trimmed || trimmed.toUpperCase() === "ALL") return undefined;
    return normalizeBloodUrgency(trimmed) ?? trimmed;
  },
  z
    .enum(BLOOD_URGENCY_VALUES, {
      message: `Urgency must be ALL, ${BLOOD_URGENCY_VALUES.join(", ")}`,
    })
    .optional(),
);

const optionalBloodGroupQueryField = z.preprocess(
  (val) => {
    if (val === undefined || val === null) return undefined;
    if (typeof val !== "string") return val;
    const trimmed = val.trim().toUpperCase();
    if (!trimmed || trimmed === "ALL") return undefined;
    return trimmed;
  },
  z
    .enum(BLOOD_GROUP_VALUES, {
      message: "Invalid blood group filter",
    })
    .optional(),
);

const optionalBooleanStringQueryField = (fieldLabel: string) =>
  z.preprocess(
    (val) => {
      if (val === undefined || val === null) return undefined;
      if (typeof val !== "string") return val;
      const trimmed = val.trim().toLowerCase();
      if (!trimmed || trimmed === "all") return undefined;
      return trimmed;
    },
    z
      .enum(["true", "false"], {
        message: `${fieldLabel} must be true or false`,
      })
      .optional(),
  );

const requiredContactPhoneField = z
  .string({ message: "Emergency contact phone number is required" })
  .trim()
  .max(25, "Phone number must not exceed 25 characters")
  .transform((val) => {
    const compact = val.replace(/[\s()-]/g, "");
    if (/^01\d{9}$/.test(compact)) {
      return `+880${compact.slice(1)}`;
    }
    if (/^8801\d{9}$/.test(compact)) {
      return `+${compact}`;
    }
    return compact;
  })
  .pipe(
    z
      .string()
      .min(1, "Emergency contact phone number is required")
      .refine(
        (val) => /^\+[1-9]\d{6,14}$/.test(val),
        "Enter a valid emergency contact phone number (e.g. +8801XXXXXXXXX).",
      ),
  );

export const bloodPostIdParamSchema = z.object({
  params: bloodPostIdParams,
});

export const createBloodPostSchema = z.object({
  body: z
    .object({
      patientName: singleLineTextField(
        BLOOD_LIMITS.patientNameMin,
        BLOOD_LIMITS.patientNameMax,
        "Patient name",
      ),
      patientCondition: singleLineTextField(
        BLOOD_LIMITS.patientConditionMin,
        BLOOD_LIMITS.patientConditionMax,
        "Patient condition",
      ),
      bloodGroup: z.enum(BLOOD_GROUP_VALUES, {
        message: "Valid blood group is required",
      }),
      bagsNeeded: bagsNeededField,
      location: singleLineTextField(
        BLOOD_LIMITS.locationMin,
        BLOOD_LIMITS.locationMax,
        "Location",
      ),
      hospitalName: optionalCleanBodyString(
        BLOOD_LIMITS.hospitalNameMax,
        "Hospital name",
        true,
      ),
      hospitalAddress: optionalCleanBodyString(
        BLOOD_LIMITS.hospitalAddressMax,
        "Hospital address",
        true,
      ),
      latitude: optionalCoordinate(-90, 90, "Latitude"),
      longitude: optionalCoordinate(-180, 180, "Longitude"),
      details: optionalCleanBodyString(BLOOD_LIMITS.detailsMax, "Details"),
      urgency: canonicalUrgencyWriteField,
      contactPhone: requiredContactPhoneField,
    })
    .superRefine((val, ctx) => {
      const hasLat = val.latitude !== undefined;
      const hasLng = val.longitude !== undefined;
      if (hasLat !== hasLng) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [hasLat ? "longitude" : "latitude"],
          message: "Both latitude and longitude must be provided together",
        });
      }
      if (val.latitude === 0 && val.longitude === 0) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["latitude"],
          message: "Coordinates (0, 0) are not a valid hospital location",
        });
      }
    }),
});

export const respondBloodPostSchema = z.object({
  params: bloodPostIdParams,
  body: z.object({
    message: optionalCleanBodyString(BLOOD_LIMITS.messageMax, "Message"),
  }),
});

export const createBloodReportSchema = z.object({
  params: bloodPostIdParams,
  body: z.object({
    reason: z.enum(
      [
        "SPAM",
        "HARASSMENT",
        "HATE_SPEECH",
        "INAPPROPRIATE",
        "ACADEMIC_MISCONDUCT",
        "OTHER",
      ],
      {
        message: "Invalid report reason",
      },
    ),
    details: optionalCleanBodyString(
      BLOOD_LIMITS.reportDetailsMax,
      "Additional details",
    ),
  }),
});

export const getBloodFeedQuerySchema = z.object({
  query: z.object({
    page: boundedQueryInt(BLOOD_LIMITS.maxPage, 1, "Page"),
    limit: boundedQueryInt(
      BLOOD_LIMITS.maxLimit,
      BLOOD_LIMITS.defaultLimit,
      "Limit",
    ),
    search: singleOptionalQueryString(BLOOD_LIMITS.searchMax, "Search"),
    bloodGroup: optionalBloodGroupQueryField,
    urgency: optionalUrgencyQueryField,
    isFulfilled: optionalBooleanStringQueryField("isFulfilled"),
    myPosts: optionalBooleanStringQueryField("myPosts"),
  }),
});

export type CreateBloodPostPayload = z.infer<
  typeof createBloodPostSchema
>["body"];
export type RespondBloodPostPayload = z.infer<
  typeof respondBloodPostSchema
>["body"];
export type CreateBloodReportPayload = z.infer<
  typeof createBloodReportSchema
>["body"];
export type GetBloodFeedQueryParams = z.infer<
  typeof getBloodFeedQuerySchema
>["query"];
