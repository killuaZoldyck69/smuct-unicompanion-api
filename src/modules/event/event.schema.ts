import { z } from "zod";
import {
  EVENT_CATEGORIES,
  EVENT_LIMITS,
  EVENT_QUERY_CATEGORIES,
  EVENT_SORT_FIELDS,
  EVENT_SORT_ORDERS,
  EVENT_TABS,
} from "./event.domain";

export { EVENT_CATEGORIES };

export const eventCategoryEnum = z.enum(EVENT_CATEGORIES);
export const eventQueryCategoryEnum = z.enum(EVENT_QUERY_CATEGORIES);

const normalizeCategoryInput = (val: unknown) =>
  typeof val === "string" ? val.trim().toUpperCase() : val;

const parseValidEventDate = (val: unknown): Date | null => {
  if (val instanceof Date) {
    if (Number.isNaN(val.getTime())) return null;
    const year = val.getUTCFullYear();
    return year >= EVENT_LIMITS.minYear && year <= EVENT_LIMITS.maxYear
      ? val
      : null;
  }
  if (typeof val === "string") {
    const trimmed = val.trim();
    if (!trimmed) return null;

    const ymdPrefix = trimmed.match(/^(\d{4})-(\d{2})-(\d{2})(?:$|T|\s)/);
    if (ymdPrefix) {
      const year = Number(ymdPrefix[1]);
      const month = Number(ymdPrefix[2]);
      const day = Number(ymdPrefix[3]);
      if (year < EVENT_LIMITS.minYear || year > EVENT_LIMITS.maxYear) {
        return null;
      }
      const probe = new Date(Date.UTC(year, month - 1, day));
      if (
        probe.getUTCFullYear() !== year ||
        probe.getUTCMonth() !== month - 1 ||
        probe.getUTCDate() !== day
      ) {
        return null;
      }
    }

    const parsed = new Date(trimmed);
    if (Number.isNaN(parsed.getTime())) return null;
    const parsedYear = parsed.getUTCFullYear();
    return parsedYear >= EVENT_LIMITS.minYear &&
      parsedYear <= EVENT_LIMITS.maxYear
      ? parsed
      : null;
  }
  return null;
};

const requiredEventDateField = z.preprocess(
  (val) => {
    if (val === undefined || val === null || val === "") return undefined;
    return parseValidEventDate(val) ?? "__invalid_date__";
  },
  z.date({
    message: "Event date is required and must be a valid date",
  }),
);

const optionalEventDateField = z.preprocess(
  (val) => {
    if (val === undefined) return undefined;
    return parseValidEventDate(val) ?? "__invalid_date__";
  },
  z.date({ message: "Event date must be a valid date" }).optional(),
);

const titleField = z
  .string()
  .trim()
  .min(
    EVENT_LIMITS.titleMin,
    `Event title must be at least ${EVENT_LIMITS.titleMin} characters`,
  )
  .max(
    EVENT_LIMITS.titleMax,
    `Event title must not exceed ${EVENT_LIMITS.titleMax} characters`,
  );

const locationField = z
  .string()
  .trim()
  .min(
    EVENT_LIMITS.locationMin,
    `Event location must be at least ${EVENT_LIMITS.locationMin} characters`,
  )
  .max(
    EVENT_LIMITS.locationMax,
    `Event location must not exceed ${EVENT_LIMITS.locationMax} characters`,
  );

const descriptionField = z
  .string()
  .trim()
  .max(
    EVENT_LIMITS.descriptionHtmlMax,
    `Description must not exceed ${EVENT_LIMITS.descriptionHtmlMax} characters`,
  );

const organizerField = z
  .string()
  .trim()
  .max(
    EVENT_LIMITS.organizerMax,
    `Organizer name must not exceed ${EVENT_LIMITS.organizerMax} characters`,
  );

const idempotencyKeyField = z
  .string()
  .trim()
  .min(
    EVENT_LIMITS.idempotencyKeyMin,
    `Idempotency key must be at least ${EVENT_LIMITS.idempotencyKeyMin} characters`,
  )
  .max(
    EVENT_LIMITS.idempotencyKeyMax,
    `Idempotency key must not exceed ${EVENT_LIMITS.idempotencyKeyMax} characters`,
  )
  .regex(/^[A-Za-z0-9:_-]+$/, "Invalid idempotency key format");

export const eventIdParamSchema = z.object({
  params: z.object({
    id: z.string().uuid("Invalid event ID format"),
  }),
});

export const createEventSchema = z.object({
  body: z.object({
    title: titleField,
    category: z.preprocess(
      normalizeCategoryInput,
      eventCategoryEnum.default("GENERAL"),
    ),
    description: descriptionField.nullable().optional(),
    location: locationField,
    organizer: organizerField.nullable().optional(),
    eventDate: requiredEventDateField,
    idempotencyKey: idempotencyKeyField.optional(),
  }),
});

export type CreateEventPayload = z.infer<typeof createEventSchema>["body"];

export const updateEventSchema = z.object({
  params: z.object({
    id: z.string().uuid("Invalid event ID format"),
  }),
  body: z
    .object({
      title: titleField.optional(),
      category: z
        .preprocess(normalizeCategoryInput, eventCategoryEnum)
        .optional(),
      description: descriptionField.nullable().optional(),
      location: locationField.optional(),
      organizer: organizerField.nullable().optional(),
      eventDate: optionalEventDateField,
    })
    .refine((val) => Object.keys(val).length > 0, {
      message: "At least one field must be provided to update an event.",
    }),
});

export type UpdateEventPayload = z.infer<typeof updateEventSchema>["body"];

export const getEventsQuerySchema = z.object({
  query: z.object({
    page: z.coerce
      .number()
      .int()
      .min(1)
      .max(EVENT_LIMITS.maxPage)
      .default(EVENT_LIMITS.defaultPage),
    limit: z.coerce
      .number()
      .int()
      .min(1)
      .max(EVENT_LIMITS.maxLimit)
      .default(EVENT_LIMITS.defaultLimit),
    tab: z.enum(EVENT_TABS).optional().default("upcoming"),
    category: z.preprocess((val) => {
      if (typeof val !== "string") return val;
      const trimmed = val.trim().toUpperCase();
      return trimmed === "" ? undefined : trimmed;
    }, eventQueryCategoryEnum.optional()),
    search: z
      .string()
      .trim()
      .max(
        EVENT_LIMITS.searchMax,
        `Search query must not exceed ${EVENT_LIMITS.searchMax} characters`,
      )
      .optional(),
    sortBy: z.enum(EVENT_SORT_FIELDS).optional().default("eventDate"),
    sortOrder: z.enum(EVENT_SORT_ORDERS).optional(),
  }),
});

export type GetEventsQuery = z.infer<typeof getEventsQuerySchema>["query"];
