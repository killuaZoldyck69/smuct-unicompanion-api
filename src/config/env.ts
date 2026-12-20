import dotenv from "dotenv";
import { z } from "zod";

dotenv.config();

const emptyStringToUndefined = <T extends z.ZodTypeAny>(schema: T) =>
  z.preprocess(
    (val) => (typeof val === "string" && val.trim() === "" ? undefined : val),
    schema,
  );

const urlValidator = z.string().refine(
  (url) => {
    try {
      new URL(url);
      return true;
    } catch {
      return false;
    }
  },
  { message: "Invalid URL format" },
);

export const envSchema = z.object({
  DATABASE_URL: urlValidator.describe("Transaction pooler URL for app queries"),
  DIRECT_URL: urlValidator.describe(
    "Direct connection URL for Prisma migrations",
  ),

  BETTER_AUTH_SECRET: z.string().min(32),
  BETTER_AUTH_URL: urlValidator,
  TRUSTED_ORIGINS: z.string().optional(),

  FRONTEND_URL: urlValidator,
  BREVO_API_KEY: z.string().min(1, "Brevo API key is required"),
  EMAIL_FROM: z.email(),

  PORT: emptyStringToUndefined(
    z.coerce.number().int().min(1).max(65535).default(5000),
  ),
  NODE_ENV: z
    .enum(["development", "production", "test"])
    .default("development"),

  CLOUDINARY_CLOUD_NAME: z.string().optional().default(""),
  CLOUDINARY_API_KEY: z.string().optional().default(""),
  CLOUDINARY_API_SECRET: z.string().optional().default(""),
  CRON_SECRET: emptyStringToUndefined(z.string().min(16).optional()),

  GOOGLE_CLIENT_ID: z.string().optional().default(""),
  GOOGLE_CLIENT_SECRET: z.string().optional().default(""),
  GOOGLE_DRIVE_REDIRECT_URI: z
    .preprocess(
      (val) => (typeof val === "string" ? val.trim() : val),
      z.union([z.literal(""), urlValidator]).optional().default(""),
    ),
  ALLOW_DEV_DRIVE_REDIRECTS: z
    .enum(["true", "false"])
    .optional()
    .default("false"),

  EXPO_ACCESS_TOKEN: emptyStringToUndefined(z.string().min(1).optional()),
  TRUST_PROXY_HOPS: emptyStringToUndefined(
    z.coerce.number().int().min(0).max(5).optional(),
  ),
  POSTGRES_MAX_STORAGE_MB: emptyStringToUndefined(
    z.coerce.number().int().positive().optional(),
  ),
  SERVER_MAX_RAM_MB: emptyStringToUndefined(
    z.coerce.number().int().positive().optional(),
  ),
});

export type EnvConfig = z.infer<typeof envSchema>;

export function parseEnv(rawEnv: NodeJS.ProcessEnv = process.env): EnvConfig {
  return envSchema.parse(rawEnv);
}

/**
 * Resolves Express `trust proxy` hop count.
 * Render sits behind Cloudflare + Render edge (2 hops); local/direct deployments default to 1.
 */
export function resolveTrustProxyHops(
  configuredHops?: number,
  isRenderRuntime: boolean = process.env.RENDER === "true",
): number {
  if (typeof configuredHops === "number") {
    return configuredHops;
  }
  return isRenderRuntime ? 2 : 1;
}

const HTTP_ORIGIN_SCHEME_REGEX = /^https?:\/\//i;

function normalizeOriginEntry(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  if (HTTP_ORIGIN_SCHEME_REGEX.test(trimmed)) {
    try {
      return new URL(trimmed).origin;
    } catch {
      return null;
    }
  }

  return trimmed;
}

/**
 * Parse and normalize CORS / Better Auth allowed origins while preserving custom mobile schemes verbatim.
 */
export function parseAllowedOrigins(
  frontendUrl?: string,
  trustedOrigins?: string,
): string[] {
  const candidates = [
    "smuct-unicompanion://",
    frontendUrl ?? "",
    ...(trustedOrigins ? trustedOrigins.split(",") : []),
  ];

  const seen = new Set<string>();
  const origins: string[] = [];

  for (const candidate of candidates) {
    const normalized = normalizeOriginEntry(candidate);
    if (normalized && !seen.has(normalized)) {
      seen.add(normalized);
      origins.push(normalized);
    }
  }

  return origins;
}

export function isOriginAllowed(
  origin: string | undefined,
  allowedOrigins: readonly string[],
): boolean {
  if (!origin) return true;
  const normalized = normalizeOriginEntry(origin);
  if (!normalized) return false;
  return allowedOrigins.includes(normalized);
}

let parsedEnv: EnvConfig;

try {
  parsedEnv = parseEnv(process.env);
} catch (error) {
  if (error instanceof z.ZodError) {
    console.error("❌ Invalid Environment Variables:");
    error.issues.forEach((issue) => {
      console.error(`   - ${issue.path.join(".")}: ${issue.message}`);
    });
  } else {
    console.error("❌ Environment validation failed:", error);
  }
  process.exit(1);
}

export const envConfig = parsedEnv;
