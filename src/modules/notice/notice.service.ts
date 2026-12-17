import { AppError } from "../../utils/AppError";
import { appCache } from "../../lib/cache";
import { createNotificationsForAllUsers } from "../notification/notification.service";
import * as noticeRepository from "./notice.repository";
import {
  CreateNoticePayload,
  UpdateNoticePayload,
  GetNoticesQuery,
} from "./notice.schema";
import {
  NOTICE_CACHE_INVALIDATION_PATTERN,
  NOTICE_LIMITS,
  deduplicateCopyTo,
  normalizeNoticePagination,
  noticeDetailCacheKey,
  resolveNoticeListCacheKey,
  sanitizeNoticePlainTextField,
  validateAndSanitizeNoticeBody,
} from "./notice.domain";

export const invalidateNoticeCaches = (): void => {
  appCache.delPattern(NOTICE_CACHE_INVALIDATION_PATTERN);
  appCache.del("admin:dashboard-stats");
};

function sanitizeRequiredPlainField(
  value: string,
  fieldLabel: string,
  maxLength: number,
): string {
  const clean = sanitizeNoticePlainTextField(value);
  if (!clean) {
    throw new AppError(`${fieldLabel} cannot be empty.`, 400);
  }
  if (clean.length > maxLength) {
    throw new AppError(
      `${fieldLabel} cannot exceed ${maxLength} characters.`,
      400,
    );
  }
  return clean;
}

function sanitizeCopyToList(items: string[]): string[] {
  const cleanItems = deduplicateCopyTo(items);
  if (cleanItems.length > NOTICE_LIMITS.copyToMaxItems) {
    throw new AppError(
      `Cannot specify more than ${NOTICE_LIMITS.copyToMaxItems} recipients.`,
      400,
    );
  }
  for (const item of cleanItems) {
    if (item.length > NOTICE_LIMITS.copyToItemMax) {
      throw new AppError(
        `Each recipient cannot exceed ${NOTICE_LIMITS.copyToItemMax} characters.`,
        400,
      );
    }
  }
  return cleanItems;
}

export function sanitizeCreateNoticePayload(
  data: CreateNoticePayload,
): CreateNoticePayload {
  const bodyResult = validateAndSanitizeNoticeBody(data.body);
  if (bodyResult.error || !bodyResult.cleanHtml) {
    throw new AppError(bodyResult.error || "Notice body is invalid.", 400);
  }

  return {
    referenceNo: sanitizeRequiredPlainField(
      data.referenceNo,
      "Reference number",
      NOTICE_LIMITS.referenceNoMax,
    ),
    title: sanitizeRequiredPlainField(
      data.title,
      "Title",
      NOTICE_LIMITS.titleMax,
    ),
    category: data.category,
    body: bodyResult.cleanHtml,
    issuerName: sanitizeRequiredPlainField(
      data.issuerName,
      "Issuer name",
      NOTICE_LIMITS.issuerNameMax,
    ),
    issuerDesignation: sanitizeRequiredPlainField(
      data.issuerDesignation,
      "Issuer designation",
      NOTICE_LIMITS.issuerDesignationMax,
    ),
    copyTo: sanitizeCopyToList(data.copyTo ?? []),
    ...(data.idempotencyKey ? { idempotencyKey: data.idempotencyKey } : {}),
  };
}

export function sanitizeUpdateNoticePayload(
  data: UpdateNoticePayload,
): UpdateNoticePayload {
  const sanitized: UpdateNoticePayload = {};

  if (data.referenceNo !== undefined) {
    sanitized.referenceNo = sanitizeRequiredPlainField(
      data.referenceNo,
      "Reference number",
      NOTICE_LIMITS.referenceNoMax,
    );
  }
  if (data.title !== undefined) {
    sanitized.title = sanitizeRequiredPlainField(
      data.title,
      "Title",
      NOTICE_LIMITS.titleMax,
    );
  }
  if (data.category !== undefined) {
    sanitized.category = data.category;
  }
  if (data.body !== undefined) {
    const bodyResult = validateAndSanitizeNoticeBody(data.body);
    if (bodyResult.error || !bodyResult.cleanHtml) {
      throw new AppError(bodyResult.error || "Notice body is invalid.", 400);
    }
    sanitized.body = bodyResult.cleanHtml;
  }
  if (data.issuerName !== undefined) {
    sanitized.issuerName = sanitizeRequiredPlainField(
      data.issuerName,
      "Issuer name",
      NOTICE_LIMITS.issuerNameMax,
    );
  }
  if (data.issuerDesignation !== undefined) {
    sanitized.issuerDesignation = sanitizeRequiredPlainField(
      data.issuerDesignation,
      "Issuer designation",
      NOTICE_LIMITS.issuerDesignationMax,
    );
  }
  if (data.copyTo !== undefined) {
    sanitized.copyTo = sanitizeCopyToList(data.copyTo);
  }

  return sanitized;
}

export const createNoticeService = async (
  data: CreateNoticePayload,
  creatorId?: string,
) => {
  const sanitized = sanitizeCreateNoticePayload(data);
  const { notice: newNotice, isReplay } =
    await noticeRepository.createNotice(sanitized);

  if (isReplay) {
    return newNotice;
  }

  invalidateNoticeCaches();

  void createNotificationsForAllUsers(
    {
      type: "NOTICE",
      title: "New campus notice",
      body: newNotice.title,
      route: `/(tabs)/notices?noticeId=${newNotice.id}`,
      dedupeKey: `notice:${newNotice.id}`,
    },
    creatorId ? [creatorId] : [],
  ).catch((error: unknown) => {
    console.error(
      JSON.stringify({
        level: "error",
        event: "notice.broadcast_notification_failed",
        noticeId: newNotice.id,
        errorType: error instanceof Error ? error.name : "UnknownError",
      }),
    );
  });

  return newNotice;
};

export const getAllNoticesService = (query?: GetNoticesQuery) => {
  const normalized = normalizeNoticePagination(query);
  const cacheKey = resolveNoticeListCacheKey(normalized);

  if (!cacheKey) {
    return noticeRepository.findPaginatedNotices(normalized);
  }

  return appCache.getOrSet(
    cacheKey,
    () => noticeRepository.findPaginatedNotices(normalized),
    NOTICE_LIMITS.cacheTtlSeconds,
  );
};

export const getNoticeByIdService = (id: string) => {
  return appCache.getOrSet(
    noticeDetailCacheKey(id),
    async () => {
      const notice = await noticeRepository.findNoticeById(id);
      if (!notice) {
        throw new AppError("Notice not found.", 404);
      }
      return notice;
    },
    NOTICE_LIMITS.cacheTtlSeconds,
  );
};

export const updateNoticeService = async (
  id: string,
  data: UpdateNoticePayload,
) => {
  const sanitized = sanitizeUpdateNoticePayload(data);
  const updatedNotice = await noticeRepository.updateNoticeById(id, sanitized);
  invalidateNoticeCaches();
  return updatedNotice;
};

export const deleteNoticeService = async (id: string) => {
  const deletedNotice = await noticeRepository.deleteNoticeById(id);
  invalidateNoticeCaches();
  return deletedNotice;
};
