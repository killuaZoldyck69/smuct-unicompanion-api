import { z } from "zod";

const IPV4_LITERAL_REGEX = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;

function isPrivateOrLoopbackHost(hostname: string): boolean {
  const host = hostname
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "")
    .replace(/\.+$/, "");
  if (!host) return true;
  if (
    host === "localhost" ||
    host === "::" ||
    host === "::1" ||
    host === "0.0.0.0" ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host.startsWith("::ffff:") ||
    /^f[cd][0-9a-f]{2}:/.test(host) ||
    /^fe[89ab][0-9a-f]:/.test(host)
  ) {
    return true;
  }

  const ipv4Match = host.match(IPV4_LITERAL_REGEX);
  if (ipv4Match) {
    const octets = ipv4Match.slice(1).map(Number);
    if (octets.some((n) => n > 255)) return true;
    const [a, b] = octets;
    if (
      a === 10 ||
      a === 127 ||
      a === 0 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168)
    ) {
      return true;
    }
  }

  return false;
}

function isSafePublicUrl(
  rawUrl: string,
  allowedProtocols: readonly string[],
): boolean {
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > 500) return false;
  try {
    const parsed = new URL(trimmed);
    if (!allowedProtocols.includes(parsed.protocol)) return false;
    if (parsed.username || parsed.password) return false;
    const normalizedHost = parsed.hostname.replace(/\.+$/, "");
    if (!normalizedHost || !normalizedHost.includes(".")) return false;
    return !isPrivateOrLoopbackHost(normalizedHost);
  } catch {
    return false;
  }
}

/**
 * Validates that a remote imageUrl is a public HTTPS URL (prevents SSRF / local scheme injection).
 */
export function isSafePublicHttpsUrl(rawUrl: string): boolean {
  return isSafePublicUrl(rawUrl, ["https:"]);
}

/**
 * Validates that a profile link is a public HTTP or HTTPS URL.
 */
export function isSafePublicHttpUrl(rawUrl: string): boolean {
  return isSafePublicUrl(rawUrl, ["http:", "https:"]);
}

/**
 * Shared Zod URL sanitizer for profile social/portfolio links.
 * Prepends https:// when omitted and rejects non-HTTP(S) schemes, credentials, and private hosts.
 */
export const urlSanitizer = z
  .string()
  .trim()
  .max(300, "URL must not exceed 300 characters")
  .transform((val) => {
    if (!val) return "";
    if (/^https?:\/\//i.test(val)) return val;
    if (/^[a-zA-Z][a-zA-Z0-9+-]*:/i.test(val)) return val;
    return `https://${val}`;
  })
  .pipe(
    z
      .string()
      .refine(
        (url) => !url || isSafePublicHttpUrl(url),
        "Must be a valid public http or https URL",
      ),
  );

/**
 * Normalizes and validates profile phone numbers while permitting `""` or `null` to clear.
 * Converts local BD `01XXXXXXXXX` and `8801XXXXXXXXX` into `+8801XXXXXXXXX` and rejects
 * non-phone strings or impossible digit lengths.
 */
export const phoneNumberSanitizer = z
  .string()
  .trim()
  .max(25, "Phone number must not exceed 25 characters")
  .transform((val) => {
    if (!val) return "";
    const compact = val.replace(/[\s()-]/g, "");
    if (/^01\d{9}$/.test(compact)) {
      return `+880${compact.slice(1)}`;
    }
    if (/^8801\d{9}$/.test(compact)) {
      return `+${compact}`;
    }
    return compact;
  })
  .pipe(
    z
      .string()
      .refine(
        (val) => !val || /^\+[1-9]\d{6,14}$/.test(val),
        "Enter a valid phone number (e.g. +8801XXXXXXXXX) or leave empty to clear.",
      ),
  );
