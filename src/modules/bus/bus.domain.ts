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
  maxDepartureTimeInputLength: 20,
  maxDriverPhoneInputLength: 30,
  maxRoutesList: 100,
  cacheTtlSeconds: 120,
} as const;

export const BUS_SCHEDULE_CREATE_LOCK_KEY = 720_001;

export type BusDirectionValue = "TO_CAMPUS" | "FROM_CAMPUS";

const ASCII_CONTROL_REGEX = /[\u0000-\u001f\u007f]/g;
const MULTILINE_CONTROL_REGEX = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;
const DAY_ORDER_INDEX = new Map<string, number>(
  BUS_OPERATING_DAYS.map((day, idx) => [day, idx]),
);
const VALID_DAY_SET = new Set<string>(BUS_OPERATING_DAYS);

export function isBusDirection(value: unknown): value is BusDirectionValue {
  return value === "TO_CAMPUS" || value === "FROM_CAMPUS";
}

export function isBusOperatingDay(value: string): value is BusOperatingDay {
  return VALID_DAY_SET.has(value);
}

export function collapseBusSingleLineText(value: string): string {
  return value.replace(ASCII_CONTROL_REGEX, " ").trim().replace(/\s+/g, " ");
}

export function sanitizeBusMultilineText(value: string): string {
  return value
    .replace(/\r\n?/g, "\n")
    .replace(MULTILINE_CONTROL_REGEX, "")
    .trim();
}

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

export function normalizeStopsList(stops: readonly string[]): string[] {
  const result: string[] = [];
  for (const raw of stops) {
    const cleaned = collapseBusSingleLineText(raw);
    if (!cleaned) continue;
    const prev = result[result.length - 1];
    if (prev && prev.toLowerCase() === cleaned.toLowerCase()) {
      continue;
    }
    result.push(cleaned);
  }
  return result;
}

export function normalizeOperatingDays(
  days: readonly string[],
): BusOperatingDay[] {
  const seen = new Set<BusOperatingDay>();
  for (const raw of days) {
    const code = raw.trim().toUpperCase();
    if (isBusOperatingDay(code)) {
      seen.add(code);
    }
  }
  return Array.from(seen).sort(
    (a, b) => (DAY_ORDER_INDEX.get(a) ?? 99) - (DAY_ORDER_INDEX.get(b) ?? 99),
  );
}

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

export function inferDirectionFromRoute(route: string): BusDirectionValue {
  const lower = collapseBusSingleLineText(route).toLowerCase();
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
