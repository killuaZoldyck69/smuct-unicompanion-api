import {
  extractRichTextPlainText,
  sanitizePlainText,
  sanitizeRichTextHtml,
} from "../../utils/html-sanitizer";
import { getDhakaDayBoundsUtc } from "../hub/class-routine.domain";

export const EVENT_CATEGORIES = [
  "WORKSHOP",
  "TECH",
  "ACADEMIC",
  "CULTURAL",
  "SEMINAR",
  "SPORTS",
  "CLUB",
  "GENERAL",
] as const;

export type EventCategory = (typeof EVENT_CATEGORIES)[number];

export const EVENT_QUERY_CATEGORIES = ["ALL", ...EVENT_CATEGORIES] as const;

export type EventQueryCategory = (typeof EVENT_QUERY_CATEGORIES)[number];

export const EVENT_TABS = ["all", "upcoming", "today", "past"] as const;

export type EventTab = (typeof EVENT_TABS)[number];

export const EVENT_SORT_FIELDS = ["eventDate", "createdAt", "title"] as const;

export type EventSortField = (typeof EVENT_SORT_FIELDS)[number];

export const EVENT_SORT_ORDERS = ["asc", "desc"] as const;

export type EventSortOrder = (typeof EVENT_SORT_ORDERS)[number];

export const EVENT_LIMITS = {
  titleMin: 3,
  titleMax: 200,
  locationMin: 2,
  locationMax: 200,
  organizerMax: 150,
  descriptionHtmlMax: 20_000,
  descriptionPlainMax: 10_000,
  searchMax: 100,
  idempotencyKeyMin: 8,
  idempotencyKeyMax: 128,
  minYear: 2000,
  maxYear: 2100,
  defaultPage: 1,
  maxPage: 200,
  defaultLimit: 10,
  maxLimit: 50,
  maxCachedPage: 10,
  cacheTtlSeconds: 60,
  maxInterestedRecipients: 5_000,
} as const;

export const CACHED_EVENT_LIST_LIMITS = new Set<number>([10, 15, 20]);

export const sanitizeEventDescriptionHtml = sanitizeRichTextHtml;
export const extractEventDescriptionPlainText = extractRichTextPlainText;
export const sanitizeEventPlainTextField = sanitizePlainText;

export interface EventDhakaDayBounds {
  startOfToday: Date;
  endOfToday: Date;
  dayKey: string;
}

/**
 * Computes Asia/Dhaka (UTC+6) start/end UTC timestamps and canonical YYYY-MM-DD key
 * for the instant's Dhaka calendar day.
 */
export function getEventDhakaDayBounds(now: Date = new Date()): EventDhakaDayBounds {
  const bounds = getDhakaDayBoundsUtc(now);
  if (!bounds) {
    throw new Error("Invalid reference date for Dhaka day bounds.");
  }
  const dayKey = `${bounds.year}-${String(bounds.month).padStart(2, "0")}-${String(bounds.day).padStart(2, "0")}`;
  return {
    startOfToday: bounds.startUtc,
    endOfToday: bounds.endUtc,
    dayKey,
  };
}

/**
 * Returns true when eventDate precedes the start of today in Asia/Dhaka.
 */
export function isEventPastInDhaka(
  eventDate: Date,
  now: Date = new Date(),
): boolean {
  const { startOfToday } = getEventDhakaDayBounds(now);
  return eventDate.getTime() < startOfToday.getTime();
}

/**
 * Sanitizes event description HTML via AST parser and enforces HTML and readable
 * plain-text bounds; normalizes blank/empty HTML (e.g. `<p><br></p>`) to `null`.
 */
export function validateAndSanitizeEventDescription(
  raw: string | null | undefined,
): { cleanHtml: string | null; error?: string } {
  if (raw === null || raw === undefined) {
    return { cleanHtml: null };
  }

  if (raw.length > EVENT_LIMITS.descriptionHtmlMax) {
    return {
      cleanHtml: null,
      error: `Description markup cannot exceed ${EVENT_LIMITS.descriptionHtmlMax} characters.`,
    };
  }

  const cleanHtml = sanitizeEventDescriptionHtml(raw);
  if (cleanHtml.length > EVENT_LIMITS.descriptionHtmlMax) {
    return {
      cleanHtml: null,
      error: `Description markup cannot exceed ${EVENT_LIMITS.descriptionHtmlMax} characters.`,
    };
  }

  const plainText = extractEventDescriptionPlainText(cleanHtml);
  if (!plainText) {
    return { cleanHtml: null };
  }

  if (plainText.length > EVENT_LIMITS.descriptionPlainMax) {
    return {
      cleanHtml: null,
      error: `Description cannot exceed ${EVENT_LIMITS.descriptionPlainMax} characters of readable text.`,
    };
  }

  return { cleanHtml };
}

/**
 * Determines whether an event update alters material details (title, location, or timestamp)
 * that warrant notifying interested participants.
 */
export function hasMaterialEventUpdate(
  before: { title: string; location: string; eventDate: Date },
  after: { title: string; location: string; eventDate: Date },
): boolean {
  return (
    before.title !== after.title ||
    before.location !== after.location ||
    before.eventDate.getTime() !== after.eventDate.getTime()
  );
}

export interface NormalizedEventsQuery {
  page: number;
  limit: number;
  tab: EventTab;
  category: EventCategory | "";
  search: string;
  sortBy: EventSortField;
  sortOrder: EventSortOrder;
}

const VALID_CATEGORY_SET = new Set<string>(EVENT_CATEGORIES);
const VALID_TAB_SET = new Set<string>(EVENT_TABS);
const VALID_SORT_FIELD_SET = new Set<string>(EVENT_SORT_FIELDS);
const VALID_SORT_ORDER_SET = new Set<string>(EVENT_SORT_ORDERS);

export function normalizeEventPagination(query?: {
  page?: number;
  limit?: number;
  tab?: EventTab;
  category?: string;
  search?: string;
  sortBy?: EventSortField;
  sortOrder?: EventSortOrder;
}): NormalizedEventsQuery {
  const page =
    typeof query?.page === "number" &&
    Number.isFinite(query.page) &&
    query.page >= 1
      ? Math.min(EVENT_LIMITS.maxPage, Math.trunc(query.page))
      : EVENT_LIMITS.defaultPage;

  const limit =
    typeof query?.limit === "number" &&
    Number.isFinite(query.limit) &&
    query.limit >= 1
      ? Math.min(EVENT_LIMITS.maxLimit, Math.trunc(query.limit))
      : EVENT_LIMITS.defaultLimit;

  const tab: EventTab =
    query?.tab && VALID_TAB_SET.has(query.tab) ? query.tab : "upcoming";

  const upperCat =
    typeof query?.category === "string"
      ? query.category.trim().toUpperCase()
      : "";
  const category: EventCategory | "" =
    upperCat && upperCat !== "ALL" && VALID_CATEGORY_SET.has(upperCat)
      ? (upperCat as EventCategory)
      : "";

  const search =
    typeof query?.search === "string"
      ? query.search.trim().slice(0, EVENT_LIMITS.searchMax)
      : "";

  const sortBy: EventSortField =
    query?.sortBy && VALID_SORT_FIELD_SET.has(query.sortBy)
      ? query.sortBy
      : "eventDate";

  const defaultSortOrder: EventSortOrder = tab === "past" ? "desc" : "asc";
  const sortOrder: EventSortOrder =
    query?.sortOrder && VALID_SORT_ORDER_SET.has(query.sortOrder)
      ? query.sortOrder
      : defaultSortOrder;

  return { page, limit, tab, category, search, sortBy, sortOrder };
}

export function resolveEventListCacheKey(
  query: NormalizedEventsQuery,
  dayKey: string,
): string | null {
  const expectedDefaultSortOrder: EventSortOrder =
    query.tab === "past" ? "desc" : "asc";

  if (
    query.search.length > 0 ||
    query.page > EVENT_LIMITS.maxCachedPage ||
    query.sortBy !== "eventDate" ||
    query.sortOrder !== expectedDefaultSortOrder ||
    !CACHED_EVENT_LIST_LIMITS.has(query.limit)
  ) {
    return null;
  }

  return `events:list:d=${dayKey}:t=${query.tab}:c=${query.category || "ALL"}:p=${query.page}:l=${query.limit}`;
}

export function eventDetailCacheKey(id: string): string {
  return `event:detail:${id}`;
}

export const EVENT_CACHE_INVALIDATION_PATTERN = /^events?:(list|detail):/;
export const EVENT_INTEREST_LIST_INVALIDATION_PATTERN =
  /^events:list:d=[^:]+:t=(upcoming|today|all):/;
