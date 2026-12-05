import {
  extractRichTextPlainText,
  sanitizePlainText,
  sanitizeRichTextHtml,
} from "../../utils/html-sanitizer";

export const NOTICE_CATEGORIES = [
  "ACADEMIC",
  "HOLIDAY",
  "TRANSPORT",
  "GENERAL",
] as const;

export type NoticeCategory = (typeof NOTICE_CATEGORIES)[number];

export const NOTICE_QUERY_CATEGORIES = ["ALL", ...NOTICE_CATEGORIES] as const;

export type NoticeQueryCategory = (typeof NOTICE_QUERY_CATEGORIES)[number];

export const NOTICE_SORT_FIELDS = ["createdAt", "issueDate", "title"] as const;

export type NoticeSortField = (typeof NOTICE_SORT_FIELDS)[number];

export const NOTICE_SORT_ORDERS = ["asc", "desc"] as const;

export type NoticeSortOrder = (typeof NOTICE_SORT_ORDERS)[number];

export const NOTICE_LIMITS = {
  referenceNoMax: 100,
  titleMax: 200,
  bodyPlainMin: 1,
  bodyPlainMax: 10_000,
  bodyHtmlMax: 25_000,
  issuerNameMax: 120,
  issuerDesignationMax: 150,
  copyToMaxItems: 20,
  copyToItemMax: 150,
  searchMax: 100,
  idempotencyKeyMin: 8,
  idempotencyKeyMax: 128,
  defaultPage: 1,
  maxPage: 200,
  defaultLimit: 20,
  maxLimit: 50,
  maxCachedPage: 10,
  cacheTtlSeconds: 60,
} as const;

export const CACHED_NOTICE_LIST_LIMITS = new Set<number>([3, 15, 20]);

export const sanitizeNoticeBodyHtml = sanitizeRichTextHtml;
export const extractNoticePlainText = extractRichTextPlainText;
export const sanitizeNoticePlainTextField = sanitizePlainText;

/**
 * Sanitizes and validates notice body HTML against both plain-text and markup ceilings.
 */
export function validateAndSanitizeNoticeBody(raw: string): {
  cleanHtml?: string;
  plainText?: string;
  error?: string;
} {
  if (raw.length > NOTICE_LIMITS.bodyHtmlMax) {
    return {
      error: `Notice body formatting markup cannot exceed ${NOTICE_LIMITS.bodyHtmlMax} characters.`,
    };
  }

  const cleanHtml = sanitizeNoticeBodyHtml(raw);
  if (cleanHtml.length > NOTICE_LIMITS.bodyHtmlMax) {
    return {
      error: `Notice body formatting markup cannot exceed ${NOTICE_LIMITS.bodyHtmlMax} characters.`,
    };
  }

  const plainText = extractNoticePlainText(cleanHtml);
  if (plainText.length < NOTICE_LIMITS.bodyPlainMin) {
    return { error: "Notice body must contain readable text." };
  }
  if (plainText.length > NOTICE_LIMITS.bodyPlainMax) {
    return {
      error: `Notice body cannot exceed ${NOTICE_LIMITS.bodyPlainMax} characters of readable text.`,
    };
  }

  return { cleanHtml, plainText };
}

/**
 * Sanitizes copyTo entries and deduplicates case-insensitively while preserving order.
 */
export function deduplicateCopyTo(items: string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];

  for (const item of items) {
    const clean = sanitizeNoticePlainTextField(item);
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(clean);
  }

  return result;
}

export interface NormalizedNoticesQuery {
  page: number;
  limit: number;
  search: string;
  category: NoticeCategory | "";
  sortBy: NoticeSortField;
  sortOrder: NoticeSortOrder;
}

const VALID_CATEGORY_SET = new Set<string>(NOTICE_CATEGORIES);
const VALID_SORT_FIELD_SET = new Set<string>(NOTICE_SORT_FIELDS);
const VALID_SORT_ORDER_SET = new Set<string>(NOTICE_SORT_ORDERS);

export function normalizeNoticePagination(query?: {
  page?: number;
  limit?: number;
  search?: string;
  category?: string;
  sortBy?: NoticeSortField;
  sortOrder?: NoticeSortOrder;
}): NormalizedNoticesQuery {
  const page =
    typeof query?.page === "number" &&
    Number.isFinite(query.page) &&
    query.page >= 1
      ? Math.min(NOTICE_LIMITS.maxPage, Math.trunc(query.page))
      : NOTICE_LIMITS.defaultPage;

  const limit =
    typeof query?.limit === "number" &&
    Number.isFinite(query.limit) &&
    query.limit >= 1
      ? Math.min(NOTICE_LIMITS.maxLimit, Math.trunc(query.limit))
      : NOTICE_LIMITS.defaultLimit;

  const search =
    typeof query?.search === "string"
      ? query.search.trim().slice(0, NOTICE_LIMITS.searchMax)
      : "";

  const upperCat =
    typeof query?.category === "string"
      ? query.category.trim().toUpperCase()
      : "";
  const category: NoticeCategory | "" =
    upperCat && upperCat !== "ALL" && VALID_CATEGORY_SET.has(upperCat)
      ? (upperCat as NoticeCategory)
      : "";

  const sortBy: NoticeSortField =
    query?.sortBy && VALID_SORT_FIELD_SET.has(query.sortBy)
      ? query.sortBy
      : "createdAt";

  const sortOrder: NoticeSortOrder =
    query?.sortOrder && VALID_SORT_ORDER_SET.has(query.sortOrder)
      ? query.sortOrder
      : "desc";

  return { page, limit, search, category, sortBy, sortOrder };
}

export function resolveNoticeListCacheKey(
  query: NormalizedNoticesQuery,
): string | null {
  if (
    query.search.length > 0 ||
    query.page > NOTICE_LIMITS.maxCachedPage ||
    query.sortBy !== "createdAt" ||
    query.sortOrder !== "desc" ||
    !CACHED_NOTICE_LIST_LIMITS.has(query.limit)
  ) {
    return null;
  }
  return `notices:list:c=${query.category || "ALL"}:p=${query.page}:l=${query.limit}`;
}

export function noticeDetailCacheKey(id: string): string {
  return `notice:detail:${id}`;
}

export const NOTICE_CACHE_INVALIDATION_PATTERN = /^notices?:(list|detail):/;
