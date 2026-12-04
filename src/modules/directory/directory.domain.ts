import { SMUCT_PROGRAM_CATALOG } from "../../constants/smuct-catalog";

export const DIRECTORY_LIMITS = {
  searchMax: 100,
  departmentItemMax: 150,
  rawDepartmentMaxLength: 1000,
  maxDepartments: 20,
  maxPage: 200,
  maxCachedPage: 10,
  defaultLimit: 15,
  maxLimit: 50,
  maxDistinctDepartments: 100,
} as const;

export function normalizeDirectoryPagination(query?: {
  page?: number;
  limit?: number;
}): { page: number; limit: number } {
  const page = Math.max(
    1,
    Math.min(DIRECTORY_LIMITS.maxPage, Number(query?.page) || 1),
  );
  const limit = Math.max(
    1,
    Math.min(
      DIRECTORY_LIMITS.maxLimit,
      Number(query?.limit) || DIRECTORY_LIMITS.defaultLimit,
    ),
  );
  return { page, limit };
}

export function parseDepartmentFilterValues(
  raw?: string | string[] | null,
): string[] {
  if (!raw) return [];
  const rawItems = Array.isArray(raw) ? raw : [raw];
  const seen = new Set<string>();
  const result: string[] = [];

  for (const item of rawItems) {
    if (typeof item !== "string") continue;
    for (const part of item.split(",")) {
      const trimmed = part.trim();
      if (!trimmed) continue;
      const lower = trimmed.toLowerCase();
      if (lower === "all" || seen.has(lower)) continue;
      seen.add(lower);
      result.push(trimmed);
    }
  }

  return result;
}

export function resolveCanonicalDepartmentCode(
  department: string,
): string | null {
  const lower = department.trim().toLowerCase();
  if (!lower) return null;

  for (const entry of SMUCT_PROGRAM_CATALOG) {
    const candidates = [
      entry.deptCode,
      entry.deptFull,
      ...(entry.deptAliases ?? []),
    ];
    if (candidates.some((c) => c.trim().toLowerCase() === lower)) {
      return entry.deptCode.toLowerCase();
    }
  }

  return null;
}

export function expandDirectoryDepartmentAliases(
  departments: string[],
): string[] {
  const seen = new Set<string>();
  const expanded: string[] = [];

  const addToken = (token: string) => {
    const trimmed = token.trim();
    if (!trimmed) return;
    const lower = trimmed.toLowerCase();
    if (seen.has(lower)) return;
    seen.add(lower);
    expanded.push(trimmed);
  };

  for (const rawDept of departments) {
    const trimmed = rawDept.trim();
    if (!trimmed) continue;
    addToken(trimmed);
    const lower = trimmed.toLowerCase();

    for (const entry of SMUCT_PROGRAM_CATALOG) {
      const candidates = [
        entry.deptCode,
        entry.deptFull,
        ...(entry.deptAliases ?? []),
      ];
      const matches = candidates.some(
        (candidate) => candidate.trim().toLowerCase() === lower,
      );
      if (matches) {
        for (const candidate of candidates) {
          addToken(candidate);
        }
      }
    }
  }

  return expanded;
}

export function deduplicateDepartmentNames(rawDepartments: string[]): string[] {
  const seen = new Set<string>();
  const deduped: string[] = [];

  for (const raw of rawDepartments) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const lower = trimmed.toLowerCase();
    if (seen.has(lower)) continue;
    seen.add(lower);
    deduped.push(trimmed);
  }

  return deduped.sort((a, b) =>
    a.localeCompare(b, undefined, { sensitivity: "base" }),
  );
}

export function resolveDirectoryListCacheKey(params: {
  search?: string;
  departments: string[];
  page: number;
  limit: number;
}): string | null {
  if (
    params.search?.trim() ||
    params.page > DIRECTORY_LIMITS.maxCachedPage ||
    params.departments.length > 1
  ) {
    return null;
  }

  if (params.departments.length === 0) {
    return `directory:teachers:list:d=all:p=${params.page}:l=${params.limit}`;
  }

  const code = resolveCanonicalDepartmentCode(params.departments[0]);
  if (!code) {
    return null;
  }

  return `directory:teachers:list:d=${code}:p=${params.page}:l=${params.limit}`;
}
