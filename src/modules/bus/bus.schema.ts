import { z } from "zod";
import {
  BUS_LIMITS,
  BUS_OPERATING_DAYS,
  DEFAULT_BUS_OPERATING_DAYS,
  normalizeDriverPhone,
  normalizeOperatingDays,
  normalizeStopsList,
  parseAndNormalizeDepartureTime,
} from "./bus.domain";

const busDirectionSchema = z.enum(["TO_CAMPUS", "FROM_CAMPUS"]);

const stopsArraySchema = z
  .array(
    z
      .string()
      .trim()
      .min(1, "Stop name cannot be empty.")
      .max(
        BUS_LIMITS.maxStopLength,
        `Each stop must be at most ${BUS_LIMITS.maxStopLength} characters.`,
      ),
  )
  .transform((arr) => normalizeStopsList(arr))
  .refine((arr) => arr.length >= 1, {
    message: "At least one valid stop must be provided.",
  })
  .refine((arr) => arr.length <= BUS_LIMITS.maxStopsCount, {
    message: `At most ${BUS_LIMITS.maxStopsCount} stops are allowed per route.`,
  });

const operatingDaysSchema = z
  .array(z.enum(BUS_OPERATING_DAYS))
  .transform((arr) => normalizeOperatingDays(arr))
  .refine((arr) => arr.length >= 1, {
    message: "At least one operating day must be selected.",
  })
  .refine((arr) => arr.length <= BUS_OPERATING_DAYS.length, {
    message: "Invalid operating days selection.",
  });

const departureTimeSchema = z
  .string()
  .trim()
  .min(1, "Departure time is required.")
  .refine((val) => parseAndNormalizeDepartureTime(val) !== null, {
    message: "Departure time must be a valid time like 07:30 AM or 14:30.",
  })
  .transform((val) => parseAndNormalizeDepartureTime(val)!.formatted);

const optionalNullableDriverNameSchema = z
  .string()
  .trim()
  .max(
    BUS_LIMITS.maxDriverNameLength,
    `Driver name must be at most ${BUS_LIMITS.maxDriverNameLength} characters.`,
  )
  .nullable()
  .optional()
  .transform((val) => {
    if (val === undefined) return undefined;
    if (val === null || val === "") return null;
    return val;
  });

const optionalNullableDriverPhoneSchema = z
  .string()
  .nullable()
  .optional()
  .refine(
    (val) => {
      if (val === undefined) return true;
      return normalizeDriverPhone(val).valid;
    },
    {
      message:
        "Driver phone must be a valid Bangladesh mobile number (e.g. 01712345678).",
    },
  )
  .transform((val) => {
    if (val === undefined) return undefined;
    return normalizeDriverPhone(val).value;
  });

const optionalNullableNotesSchema = z
  .string()
  .trim()
  .max(
    BUS_LIMITS.maxNotesLength,
    `Notes must be at most ${BUS_LIMITS.maxNotesLength} characters.`,
  )
  .nullable()
  .optional()
  .transform((val) => {
    if (val === undefined) return undefined;
    if (val === null || val === "") return null;
    return val;
  });

export const busIdParamSchema = z.object({
  params: z.object({
    id: z.string().uuid("Invalid bus schedule ID."),
  }),
});

export const getBusRoutesQuerySchema = z.object({
  query: z.object({
    direction: z.enum(["ALL", "TO_CAMPUS", "FROM_CAMPUS"]).optional(),
    includeInactive: z
      .union([z.boolean(), z.enum(["true", "false"])])
      .optional()
      .transform((val) => val === true || val === "true"),
  }),
});

export const createBusSchema = z.object({
  body: z.object({
    route: z
      .string()
      .trim()
      .min(1, "Route name is required.")
      .max(
        BUS_LIMITS.maxRouteLength,
        `Route name must be at most ${BUS_LIMITS.maxRouteLength} characters.`,
      ),
    direction: busDirectionSchema.optional(),
    busNumber: z
      .string()
      .trim()
      .max(
        BUS_LIMITS.maxBusNumberLength,
        `Bus number must be at most ${BUS_LIMITS.maxBusNumberLength} characters.`,
      )
      .optional()
      .transform((val) => (!val ? "N/A" : val)),
    departureTime: departureTimeSchema,
    stops: stopsArraySchema,
    operatingDays: operatingDaysSchema
      .optional()
      .transform((val) => val ?? [...DEFAULT_BUS_OPERATING_DAYS]),
    driverName: optionalNullableDriverNameSchema,
    driverPhone: optionalNullableDriverPhoneSchema,
    notes: optionalNullableNotesSchema,
    isActive: z.boolean().optional().default(true),
  }),
});

export const updateBusSchema = z.object({
  params: z.object({
    id: z.string().uuid("Invalid bus schedule ID."),
  }),
  body: z
    .object({
      route: z
        .string()
        .trim()
        .min(1, "Route name cannot be empty.")
        .max(
          BUS_LIMITS.maxRouteLength,
          `Route name must be at most ${BUS_LIMITS.maxRouteLength} characters.`,
        )
        .optional(),
      direction: busDirectionSchema.optional(),
      busNumber: z
        .string()
        .trim()
        .max(
          BUS_LIMITS.maxBusNumberLength,
          `Bus number must be at most ${BUS_LIMITS.maxBusNumberLength} characters.`,
        )
        .optional()
        .transform((val) => {
          if (val === undefined) return undefined;
          return val === "" ? "N/A" : val;
        }),
      departureTime: departureTimeSchema.optional(),
      stops: stopsArraySchema.optional(),
      operatingDays: operatingDaysSchema.optional(),
      driverName: optionalNullableDriverNameSchema,
      driverPhone: optionalNullableDriverPhoneSchema,
      notes: optionalNullableNotesSchema,
      isActive: z.boolean().optional(),
    })
    .refine((body) => Object.keys(body).length > 0, {
      message: "At least one field must be provided to update a bus route.",
    }),
});

export type GetBusRoutesQuery = z.infer<typeof getBusRoutesQuerySchema>["query"];
export type CreateBusPayload = z.infer<typeof createBusSchema>["body"];
export type UpdateBusPayload = z.infer<typeof updateBusSchema>["body"];
