export const BUS_OPERATING_DAYS = [
  "SUN",
  "MON",
  "TUE",
  "WED",
  "THU",
  "FRI",
  "SAT",
] as const;

export type BusOperatingDay = (typeof BUS_OPERATING_DAYS)[number];

export const DEFAULT_BUS_OPERATING_DAYS: readonly BusOperatingDay[] = [
  "SUN",
  "MON",
  "TUE",
  "WED",
  "THU",
];

export const BUS_LIMITS = {
  maxRouteLength: 120,
  maxBusNumberLength: 40,
  maxStopLength: 80,
  maxStopsCount: 25,
  maxDriverNameLength: 80,
  maxNotesLength: 300,
  maxRoutesList: 100,
  cacheTtlSeconds: 120,
} as const;

export type BusDirectionValue = "TO_CAMPUS" | "FROM_CAMPUS";

const DAY_ORDER_INDEX = new Map<string, number>(
  BUS_OPERATING_DAYS.map((day, idx) => [day, idx]),
);

const VALID_DAY_SET = new Set<string>(BUS_OPERATING_DAYS);

/**
 * Parses 12-hour ("7:00 AM", "04:30 pm") or 24-hour ("07:00", "16:30") departure
 * strings into canonical zero-padded `"HH:MM AM/PM"` and minutes from midnight.
 */
export function parseAndNormalizeDepartureTime(
  raw: string,
): { formatted: string; minutes: number } | null {
  if (typeof raw !== "string") return null;
  const normalized = raw.replace(/[\u202F\u00A0]/g, " ").trim();
  if (!normalized) return null;

  const match12 = /^(\d{1,2}):(\d{2})\s*(AM|PM)$/i.exec(normalized);
  if (match12) {
    const hour12 = Number(match12[1]);
    const minute = Number(match12[2]);
    const meridiem = match12[3].toUpperCase();
    if (hour12 < 1 || hour12 > 12 || minute < 0 || minute > 59) {
      return null;
    }

    const hour24 =
      meridiem === "AM"
        ? hour12 === 12
          ? 0
          : hour12
        : hour12 === 12
          ? 12
          : hour12 + 12;

    return {
      formatted: `${String(hour12).padStart(2, "0")}:${String(minute).padStart(2, "0")} ${meridiem}`,
      minutes: hour24 * 60 + minute,
    };
  }

  const match24 = /^(\d{1,2}):(\d{2})$/.exec(normalized);
  if (match24) {
    const hour24 = Number(match24[1]);
    const minute = Number(match24[2]);
    if (hour24 < 0 || hour24 > 23 || minute < 0 || minute > 59) {
      return null;
    }

    const meridiem = hour24 >= 12 ? "PM" : "AM";
    const hour12 = hour24 % 12 === 0 ? 12 : hour24 % 12;

    return {
      formatted: `${String(hour12).padStart(2, "0")}:${String(minute).padStart(2, "0")} ${meridiem}`,
      minutes: hour24 * 60 + minute,
    };
  }

  return null;
}

/**
 * Trims stops, collapses repeated internal whitespace, drops blanks, and removes
 * consecutive case-insensitive duplicates.
 */
export function normalizeStopsList(stops: readonly string[]): string[] {
  const result: string[] = [];
  for (const raw of stops) {
    const cleaned = raw.trim().replace(/\s+/g, " ");
    if (!cleaned) continue;
    const prev = result[result.length - 1];
    if (prev && prev.toLowerCase() === cleaned.toLowerCase()) {
      continue;
    }
    result.push(cleaned);
  }
  return result;
}

/**
 * Normalizes, deduplicates, and sorts operating days in canonical SUN..SAT order.
 */
export function normalizeOperatingDays(
  days: readonly string[],
): BusOperatingDay[] {
  const seen = new Set<BusOperatingDay>();
  for (const raw of days) {
    const code = raw.trim().toUpperCase();
    if (VALID_DAY_SET.has(code)) {
      seen.add(code as BusOperatingDay);
    }
  }
  return Array.from(seen).sort(
    (a, b) => (DAY_ORDER_INDEX.get(a) ?? 99) - (DAY_ORDER_INDEX.get(b) ?? 99),
  );
}

/**
 * Validates and normalizes an optional Bangladesh driver mobile number to `+8801XXXXXXXXX`.
 */
export function normalizeDriverPhone(
  raw?: string | null,
): { valid: boolean; value: string | null } {
  if (raw === undefined || raw === null) {
    return { valid: true, value: null };
  }
  const stripped = raw.trim().replace(/[\s\-()]/g, "");
  if (!stripped) {
    return { valid: true, value: null };
  }

  if (/^\+8801[3-9]\d{8}$/.test(stripped)) {
    return { valid: true, value: stripped };
  }
  if (/^8801[3-9]\d{8}$/.test(stripped)) {
    return { valid: true, value: `+${stripped}` };
  }
  if (/^01[3-9]\d{8}$/.test(stripped)) {
    return { valid: true, value: `+88${stripped}` };
  }

  return { valid: false, value: null };
}

/**
 * Infers campus travel direction from legacy route naming conventions when omitted.
 */
export function inferDirectionFromRoute(route: string): BusDirectionValue {
  const lower = route.trim().toLowerCase();
  if (lower.startsWith("campus to") || lower.includes("from campus")) {
    return "FROM_CAMPUS";
  }
  return "TO_CAMPUS";
}

export function resolveBusListCacheKey(params: {
  includeInactive: boolean;
  direction?: string;
}): string {
  return `bus:list:${params.includeInactive ? "all" : "active"}:${params.direction || "ALL"}`;
}
