import { z } from "zod";
import { BUS_DIRECTION_VALUES } from "../../constants/enums";
import {
  BUS_LIMITS,
  BUS_OPERATING_DAYS,
  DEFAULT_BUS_OPERATING_DAYS,
  collapseBusSingleLineText,
  normalizeDriverPhone,
  normalizeOperatingDays,
  normalizeStopsList,
  parseAndNormalizeDepartureTime,
  sanitizeBusMultilineText,
} from "./bus.domain";

const busDirectionSchema = z.enum(BUS_DIRECTION_VALUES);

const sanitizedText = (
  maxLength: number,
  label: string,
  sanitize: (value: string) => string = collapseBusSingleLineText,
  emptyMessage?: string,
) => {
  const maxMessage = `${label} must be at most ${maxLength} characters.`;
  const output = emptyMessage
    ? z.string().min(1, emptyMessage).max(maxLength, maxMessage)
    : z.string().max(maxLength, maxMessage);

  // Pre-cap raw input at 2x maxLength to bound whitespace/control-char normalization work.
  return z.string().max(maxLength * 2, maxMessage).transform(sanitize).pipe(output);
};

const optionalNullableText = (
  maxLength: number,
  label: string,
  sanitize: (value: string) => string = collapseBusSingleLineText,
) =>
  sanitizedText(maxLength, label, sanitize)
    .nullable()
    .optional()
    .transform((val) => (val === undefined ? undefined : val || null));

const busNumberBase = sanitizedText(BUS_LIMITS.maxBusNumberLength, "Bus number");

const stopsArraySchema = z
  .array(
    sanitizedText(
      BUS_LIMITS.maxStopLength,
      "Each stop",
      collapseBusSingleLineText,
      "Stop name cannot be empty.",
    ),
  )
  .min(1, "At least one valid stop must be provided.")
  .max(
    BUS_LIMITS.maxStopsCount,
    `At most ${BUS_LIMITS.maxStopsCount} stops are allowed per route.`,
  )
  .transform(normalizeStopsList)
  .refine((arr) => arr.length >= 1, {
    message: "At least one valid stop must be provided.",
  });

const operatingDaysSchema = z
  .array(z.enum(BUS_OPERATING_DAYS))
  .min(1, "At least one operating day must be selected.")
  .max(BUS_OPERATING_DAYS.length, "Invalid operating days selection.")
  .transform(normalizeOperatingDays);

const INVALID_TIME_MSG =
  "Departure time must be a valid time like 07:30 AM or 14:30.";

const departureTimeSchema = z
  .string()
  .max(BUS_LIMITS.maxDepartureTimeInputLength, INVALID_TIME_MSG)
  .trim()
  .min(1, "Departure time is required.")
  .transform((val, ctx) => {
    const parsed = parseAndNormalizeDepartureTime(val);
    if (!parsed) {
      ctx.addIssue({ code: "custom", message: INVALID_TIME_MSG });
      return z.NEVER;
    }
    return parsed.formatted;
  });

const INVALID_PHONE_MSG =
  "Driver phone must be a valid Bangladesh mobile number (e.g. 01712345678).";

const optionalNullableDriverPhoneSchema = z
  .string()
  .max(BUS_LIMITS.maxDriverPhoneInputLength, INVALID_PHONE_MSG)
  .nullable()
  .optional()
  .transform((val, ctx) => {
    if (val === undefined) return undefined;
    const normalized = normalizeDriverPhone(val);
    if (!normalized.valid) {
      ctx.addIssue({ code: "custom", message: INVALID_PHONE_MSG });
      return z.NEVER;
    }
    return normalized.value;
  });

const driverNameField = optionalNullableText(
  BUS_LIMITS.maxDriverNameLength,
  "Driver name",
);
const notesField = optionalNullableText(
  BUS_LIMITS.maxNotesLength,
  "Notes",
  sanitizeBusMultilineText,
);

export const busIdParamSchema = z.object({
  params: z.object({ id: z.string().uuid("Invalid bus schedule ID.") }),
});

export const getBusRoutesQuerySchema = z.object({
  query: z.object({
    direction: z.enum(["ALL", ...BUS_DIRECTION_VALUES]).optional(),
    includeInactive: z
      .union([z.boolean(), z.enum(["true", "false"])])
      .optional()
      .transform((val) => val === true || val === "true"),
  }),
});

export const createBusSchema = z.object({
  body: z.object({
    route: sanitizedText(
      BUS_LIMITS.maxRouteLength,
      "Route name",
      collapseBusSingleLineText,
      "Route name is required.",
    ),
    direction: busDirectionSchema.optional(),
    busNumber: busNumberBase.optional().transform((val) => val || "N/A"),
    departureTime: departureTimeSchema,
    stops: stopsArraySchema,
    operatingDays: operatingDaysSchema
      .optional()
      .transform((val) => val ?? [...DEFAULT_BUS_OPERATING_DAYS]),
    driverName: driverNameField,
    driverPhone: optionalNullableDriverPhoneSchema,
    notes: notesField,
    isActive: z.boolean().optional().default(true),
  }),
});

export const updateBusSchema = z.object({
  params: busIdParamSchema.shape.params,
  body: z
    .object({
      route: sanitizedText(
        BUS_LIMITS.maxRouteLength,
        "Route name",
        collapseBusSingleLineText,
        "Route name cannot be empty.",
      ).optional(),
      direction: busDirectionSchema.optional(),
      busNumber: busNumberBase
        .optional()
        .transform((val) => (val === undefined ? undefined : val || "N/A")),
      departureTime: departureTimeSchema.optional(),
      stops: stopsArraySchema.optional(),
      operatingDays: operatingDaysSchema.optional(),
      driverName: driverNameField,
      driverPhone: optionalNullableDriverPhoneSchema,
      notes: notesField,
      isActive: z.boolean().optional(),
    })
    .refine((body) => Object.values(body).some((val) => val !== undefined), {
      message: "At least one field must be provided to update a bus route.",
    }),
});

export type GetBusRoutesQuery = z.infer<typeof getBusRoutesQuerySchema>["query"];
export type CreateBusPayload = z.infer<typeof createBusSchema>["body"];
export type UpdateBusPayload = z.infer<typeof updateBusSchema>["body"];
