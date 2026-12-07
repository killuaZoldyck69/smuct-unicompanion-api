import {
  expandDirectoryDepartmentAliases,
  resolveCanonicalDepartmentCode,
} from "../directory/directory.domain";

export const ALUMNI_LIMITS = {
  nameMin: 2,
  nameMax: 100,
  studentIdMin: 4,
  studentIdMax: 20,
  emailMax: 150,
  batchMax: 40,
  graduationYearMin: 1990,
  graduationYearMax: 2035,
  departmentMax: 120,
  degreeMax: 120,
  companyMax: 120,
  positionMax: 120,
  skillsMaxCount: 30,
  skillItemMax: 60,
  skillsRawMaxCount: 100,
  skillsRawItemMax: 120,
  skillsRawStringMax: 3000,
  imageUrlMax: 500,
  bulkMaxRecords: 500,
  searchMax: 100,
  departmentFilterMax: 150,
  maxPage: 200,
  maxCachedPage: 10,
  defaultLimit: 20,
  maxLimit: 50,
  maxDistinctDepartments: 100,
} as const;

export const CACHED_ALUMNI_LIST_LIMITS = new Set<number>([10, 15, 20]);
export const ALUMNI_DEPARTMENTS_CACHE_KEY = "alumni:departments";
export const ALUMNI_CACHE_PATTERN = /^alumni:/;

export interface SkippedRecord {
  name: string;
  studentId?: string | null;
  email?: string | null;
  reason: string;
}

export function normalizeAlumniPagination(query?: {
  page?: number;
  limit?: number;
}): { page: number; limit: number } {
  const rawPage = Number(query?.page);
  const rawLimit = Number(query?.limit);
  const page = Number.isFinite(rawPage)
    ? Math.max(1, Math.min(ALUMNI_LIMITS.maxPage, Math.trunc(rawPage)))
    : 1;
  const limit = Number.isFinite(rawLimit)
    ? Math.max(1, Math.min(ALUMNI_LIMITS.maxLimit, Math.trunc(rawLimit)))
    : ALUMNI_LIMITS.defaultLimit;
  return { page, limit };
}

export function getDepartmentAmpersandVariants(value: string): string[] {
  const trimmed = value.trim();
  if (!trimmed) return [];
  const variants = [trimmed];
  const swapped = /\sand\s/i.test(trimmed)
    ? trimmed.replace(/\s+and\s+/gi, " & ")
    : /\s&\s/.test(trimmed)
      ? trimmed.replace(/\s+&\s+/g, " and ")
      : null;
  if (swapped && swapped.toLowerCase() !== trimmed.toLowerCase()) {
    variants.push(swapped);
  }
  return variants;
}

export function expandAlumniDepartmentFilter(
  department?: string | null,
): string[] {
  const trimmed = department?.trim();
  if (!trimmed || trimmed.toLowerCase() === "all") {
    return [];
  }
  const seedVariants = getDepartmentAmpersandVariants(trimmed);
  const baseAliases = expandDirectoryDepartmentAliases(seedVariants);
  const seen = new Set(baseAliases.map((a) => a.toLowerCase()));
  const result = [...baseAliases];

  for (const alias of baseAliases) {
    for (const variant of getDepartmentAmpersandVariants(alias)) {
      if (!seen.has(variant.toLowerCase())) {
        seen.add(variant.toLowerCase());
        result.push(variant);
      }
    }
  }

  return result;
}

export function resolveAlumniListCacheKey(params: {
  department?: string | null;
  search?: string | null;
  page: number;
  limit: number;
}): string | null {
  if (
    params.search?.trim() ||
    params.page > ALUMNI_LIMITS.maxCachedPage ||
    !CACHED_ALUMNI_LIST_LIMITS.has(params.limit)
  ) {
    return null;
  }

  const trimmedDept = params.department?.trim();
  if (!trimmedDept || trimmedDept.toLowerCase() === "all") {
    return `alumni:list:d=all:p=${params.page}:l=${params.limit}`;
  }

  let code: string | null = null;
  for (const candidate of getDepartmentAmpersandVariants(trimmedDept)) {
    code = resolveCanonicalDepartmentCode(candidate);
    if (code) break;
  }
  if (!code) {
    return null;
  }

  return `alumni:list:d=${code}:p=${params.page}:l=${params.limit}`;
}

export function deduplicateAlumniSkills(skills: string[]): string[] {
  const seen = new Set<string>();
  const deduped: string[] = [];

  for (const raw of skills) {
    const normalized = raw.trim().replace(/\s+/g, " ");
    if (!normalized) continue;
    const lower = normalized.toLowerCase();
    if (seen.has(lower)) continue;
    seen.add(lower);
    deduped.push(normalized);
  }

  return deduped;
}

export function deduplicateBulkAlumniBatch<
  T extends {
    name: string;
    department: string;
    batch: string;
    studentId?: string | null;
    email?: string | null;
  },
>(
  rawItems: T[],
): {
  candidates: T[];
  skippedRecords: SkippedRecord[];
  studentIds: string[];
  emails: string[];
} {
  const seenStudentIds = new Set<string>();
  const seenEmails = new Set<string>();
  const seenNoIdentifierCombos = new Set<string>();

  const candidates: T[] = [];
  const skippedRecords: SkippedRecord[] = [];

  for (const item of rawItems) {
    const cleanStudentId = item.studentId ? item.studentId.trim() : null;
    const cleanEmail = item.email ? item.email.trim().toLowerCase() : null;

    if (cleanStudentId && seenStudentIds.has(cleanStudentId)) {
      skippedRecords.push({
        name: item.name,
        studentId: cleanStudentId,
        email: cleanEmail,
        reason: `Duplicate Student ID in import payload (${cleanStudentId})`,
      });
      continue;
    }

    if (cleanEmail && seenEmails.has(cleanEmail)) {
      skippedRecords.push({
        name: item.name,
        studentId: cleanStudentId,
        email: cleanEmail,
        reason: `Duplicate email in import payload (${cleanEmail})`,
      });
      continue;
    }

    // Only apply name+department+batch fallback when both unique identifiers are absent
    if (!cleanStudentId && !cleanEmail) {
      const combo = `${item.name.trim().toLowerCase()}#${item.department.trim().toLowerCase()}#${item.batch.trim().toLowerCase()}`;
      if (seenNoIdentifierCombos.has(combo)) {
        skippedRecords.push({
          name: item.name,
          studentId: cleanStudentId,
          email: cleanEmail,
          reason: "Duplicate record within import payload",
        });
        continue;
      }
      seenNoIdentifierCombos.add(combo);
    }

    if (cleanStudentId) seenStudentIds.add(cleanStudentId);
    if (cleanEmail) seenEmails.add(cleanEmail);
    candidates.push(item);
  }

  return {
    candidates,
    skippedRecords,
    studentIds: Array.from(seenStudentIds),
    emails: Array.from(seenEmails),
  };
}

export function aggregateNormalizedDepartments(
  groups: Array<{ department: string; count: number }>,
): Array<{ department: string; count: number }> {
  const merged = new Map<string, { department: string; count: number }>();

  for (const group of groups) {
    const trimmed = group.department.trim();
    if (!trimmed) continue;
    const lower = trimmed.toLowerCase();
    const existing = merged.get(lower);
    if (existing) {
      existing.count += group.count;
    } else {
      merged.set(lower, { department: trimmed, count: group.count });
    }
  }

  return Array.from(merged.values())
    .sort((a, b) =>
      a.department.localeCompare(b.department, undefined, {
        sensitivity: "base",
      }),
    )
    .slice(0, ALUMNI_LIMITS.maxDistinctDepartments);
}
