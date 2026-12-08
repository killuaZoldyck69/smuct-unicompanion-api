export interface PostgresDiagnostics {
  status: "healthy" | "degraded" | "error";
  usedBytes: number;
  usedFormatted: string;
  limitBytes: number;
  limitFormatted: string;
  remainingBytes: number;
  remainingFormatted: string;
  percentUsed: number;
  activeConnections: number;
  totalTables: number;
  latencyMs: number;
  error?: string;
}

export interface CloudinaryDiagnostics {
  status: "healthy" | "degraded" | "unconfigured" | "error";
  plan?: string;
  storageUsedBytes: number;
  storageUsedFormatted: string;
  creditsUsed: number;
  creditsLimit: number;
  creditsRemaining: number;
  creditsPercentUsed: number;
  objectsCount: number;
  bandwidthUsedBytes: number;
  bandwidthUsedFormatted: string;
  error?: string;
}

export interface BrevoDiagnostics {
  status: "healthy" | "degraded" | "unconfigured" | "error";
  planType?: string;
  dailyCreditLimit: number;
  creditsRemaining: number;
  creditsUsed: number;
  creditsPercentUsed: number;
  accountEmail?: string;
  relayStatus?: string;
  error?: string;
}

export interface RuntimeDiagnostics {
  status: "healthy" | "degraded";
  uptimeSeconds: number;
  uptimeFormatted: string;
  nodeVersion: string;
  platform: string;
  arch: string;
  memory: {
    rssBytes: number;
    rssFormatted: string;
    containerLimitBytes: number;
    containerLimitFormatted: string;
    percentContainerRam: number;
    headroomFormatted: string;

    heapUsedBytes: number;
    heapUsedFormatted: string;
    heapTotalBytes: number;
    heapTotalFormatted: string;
    heapLimitBytes: number;
    heapLimitFormatted: string;
    percentHeapUsed: number;
  };
}

export interface SystemLogItem {
  id: string;
  level: "INFO" | "SUCCESS" | "WARN" | "SYSTEM";
  service: "API" | "DATABASE" | "STORAGE" | "EMAIL" | "AUTH";
  message: string;
  timestamp: string;
}

export interface ServiceMatrixItem {
  name: string;
  category: string;
  status: "OPERATIONAL" | "DEGRADED" | "STANDBY";
  latencyMs?: number;
  info: string;
}

export interface SystemDiagnosticsResponse {
  timestamp: string;
  isOverallHealthy: boolean;
  overallLatencyMs: number;
  environment: string;
  hostNode: string;
  database: PostgresDiagnostics;
  cloudinary: CloudinaryDiagnostics;
  brevo: BrevoDiagnostics;
  runtime: RuntimeDiagnostics;
  servicesMatrix: ServiceMatrixItem[];
  systemLogs: SystemLogItem[];
}

export interface RecentUserLogSnapshot {
  name: string;
  role: string;
  createdAt: Date;
}

export interface RecentNoticeLogSnapshot {
  title: string;
  issuerName: string;
  createdAt: Date;
}

export const DEFAULT_POSTGRES_MAX_STORAGE_MB = 500;
export const DEFAULT_SERVER_MAX_RAM_MB = 512;
export const DEFAULT_BREVO_DAILY_CREDIT_LIMIT = 300;
export const DEFAULT_CLOUDINARY_CREDITS_LIMIT = 25;
export const DIAGNOSTICS_CACHE_KEY = "admin:system-diagnostics";
export const DIAGNOSTICS_CACHE_TTL_SECONDS = 15;
export const DIAGNOSTICS_ERROR_CACHE_TTL_SECONDS = 5;
export const DIAGNOSTICS_REFRESH_COOLDOWN_MS = 5_000;
export const DIAGNOSTICS_PROBE_TIMEOUT_MS = 5_000;
export const MAX_LOG_SNIPPET_LENGTH = 80;

export function toFiniteNumber(value: unknown, fallback = 0): number {
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : fallback;
  }
  if (typeof value === "bigint") {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : fallback;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return fallback;
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) ? parsed : fallback;
  }
  return fallback;
}

export function resolvePositiveCapacityMb(
  configuredValue: unknown,
  fallbackMb: number,
): number {
  const parsed = toFiniteNumber(configuredValue, 0);
  return parsed > 0 ? Math.floor(parsed) : fallbackMb;
}

export function clampPercent(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  if (value >= 100) return 100;
  return Number(value.toFixed(1));
}

export function formatBytes(bytes: number, decimals = 1): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const k = 1024;
  const dm = decimals < 0 ? 0 : decimals;
  const sizes = ["B", "KB", "MB", "GB", "TB"];
  const rawIndex = Math.floor(Math.log(bytes) / Math.log(k));
  const i = Math.min(sizes.length - 1, Math.max(0, rawIndex));
  return `${parseFloat((bytes / Math.pow(k, i)).toFixed(dm))} ${sizes[i]}`;
}

export function formatUptime(uptimeSeconds: number): string {
  const total =
    Number.isFinite(uptimeSeconds) && uptimeSeconds > 0
      ? Math.floor(uptimeSeconds)
      : 0;
  const days = Math.floor(total / (3600 * 24));
  const hours = Math.floor((total % (3600 * 24)) / 3600);
  const minutes = Math.floor((total % 3600) / 60);

  if (days > 0) return `${days}d ${hours}h ${minutes}m`;
  if (hours > 0) return `${hours}h ${minutes}m`;
  return `${minutes}m`;
}

export function sanitizeLogSnippet(
  raw: unknown,
  maxLength = MAX_LOG_SNIPPET_LENGTH,
): string {
  if (typeof raw !== "string") return "";
  const cleaned = raw
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return "";
  if (maxLength <= 0) return "";
  if (cleaned.length <= maxLength) return cleaned;
  if (maxLength <= 3) return cleaned.slice(0, maxLength);
  return `${cleaned.slice(0, maxLength - 3).trimEnd()}...`;
}

export function isPlainRecord(
  value: unknown,
): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function extractFiniteCredits(plan: Record<string, unknown>): number | null {
  const raw = plan.credits;
  if (raw === null || raw === undefined) return null;
  if (typeof raw === "string" && raw.trim() === "") return null;
  if (typeof raw !== "number" && typeof raw !== "string") return null;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : null;
}

export function selectBrevoEmailPlan(plans: unknown): {
  planType: string;
  creditsRemaining: number;
  dailyCreditLimit: number;
} | null {
  if (!Array.isArray(plans)) return null;

  const candidates = plans.filter((entry): entry is Record<string, unknown> => {
    if (!isPlainRecord(entry)) return false;
    const typeStr =
      typeof entry.type === "string" ? entry.type.trim().toLowerCase() : "";
    const creditsTypeStr =
      typeof entry.creditsType === "string"
        ? entry.creditsType.trim().toLowerCase()
        : "";
    if (typeStr.includes("sms") || creditsTypeStr.includes("sms")) {
      return false;
    }
    return extractFiniteCredits(entry) !== null;
  });

  if (candidates.length === 0) return null;

  const selected =
    candidates.find(
      (p) => typeof p.type === "string" && p.type.trim().toLowerCase() === "free",
    ) ??
    candidates.find((p) => {
      if (typeof p.type !== "string") return false;
      const t = p.type.trim().toLowerCase();
      return t === "subscription" || t === "payasyougo";
    }) ??
    candidates.find(
      (p) =>
        typeof p.creditsType === "string" &&
        p.creditsType.trim().toLowerCase() === "sendlimit",
    ) ??
    candidates[0];

  const credits = extractFiniteCredits(selected);
  if (credits === null) return null;

  const rawType = sanitizeLogSnippet(selected.type, 40);
  const planType = rawType
    ? rawType.charAt(0).toUpperCase() + rawType.slice(1)
    : "Free";
  const creditsRemaining = Math.max(0, Math.round(credits));
  const dailyCreditLimit = Math.max(
    DEFAULT_BREVO_DAILY_CREDIT_LIMIT,
    creditsRemaining,
  );

  return {
    planType,
    creditsRemaining,
    dailyCreditLimit,
  };
}

export function parseCloudinaryUsagePayload(
  usage: unknown,
): Omit<CloudinaryDiagnostics, "error"> {
  const root = isPlainRecord(usage) ? usage : {};
  const storageObj = isPlainRecord(root.storage) ? root.storage : {};
  const creditsObj = isPlainRecord(root.credits) ? root.credits : {};
  const objectsObj = isPlainRecord(root.objects) ? root.objects : {};
  const bandwidthObj = isPlainRecord(root.bandwidth) ? root.bandwidth : {};

  const storageUsedBytes = Math.max(0, toFiniteNumber(storageObj.usage, 0));
  const creditsUsedRaw = Math.max(0, toFiniteNumber(creditsObj.usage, 0));
  const creditsLimitRaw = toFiniteNumber(
    creditsObj.limit,
    DEFAULT_CLOUDINARY_CREDITS_LIMIT,
  );
  const creditsLimit =
    creditsLimitRaw > 0 ? creditsLimitRaw : DEFAULT_CLOUDINARY_CREDITS_LIMIT;

  const rawUsedPercent = creditsObj.used_percent;
  const hasExplicitPercent =
    rawUsedPercent !== null &&
    rawUsedPercent !== undefined &&
    rawUsedPercent !== "" &&
    Number.isFinite(Number(rawUsedPercent));

  const creditsPercentUsed = hasExplicitPercent
    ? clampPercent(Number(rawUsedPercent))
    : clampPercent((creditsUsedRaw / creditsLimit) * 100);

  const creditsUsed = Number(creditsUsedRaw.toFixed(2));
  const creditsRemaining = Math.max(
    0,
    Number((creditsLimit - creditsUsed).toFixed(2)),
  );
  const objectsCount = Math.max(
    0,
    Math.round(toFiniteNumber(objectsObj.usage, 0)),
  );
  const bandwidthUsedBytes = Math.max(
    0,
    toFiniteNumber(bandwidthObj.usage, 0),
  );
  const rawPlan = sanitizeLogSnippet(root.plan, 40);
  const plan = rawPlan || "Free";

  return {
    status: creditsPercentUsed >= 95 ? "degraded" : "healthy",
    plan,
    storageUsedBytes,
    storageUsedFormatted: formatBytes(storageUsedBytes),
    creditsUsed,
    creditsLimit,
    creditsRemaining,
    creditsPercentUsed,
    objectsCount,
    bandwidthUsedBytes,
    bandwidthUsedFormatted: formatBytes(bandwidthUsedBytes),
  };
}

export function evaluateOverallHealth(input: {
  database: PostgresDiagnostics;
  cloudinary: CloudinaryDiagnostics;
  brevo: BrevoDiagnostics;
  runtime: RuntimeDiagnostics;
}): boolean {
  return (
    input.database.status === "healthy" &&
    input.cloudinary.status === "healthy" &&
    input.brevo.status === "healthy" &&
    input.runtime.status === "healthy"
  );
}

export function mapServiceMatrixStatus(
  status: "healthy" | "degraded" | "unconfigured" | "error",
): "OPERATIONAL" | "DEGRADED" | "STANDBY" {
  if (status === "healthy") return "OPERATIONAL";
  if (status === "unconfigured") return "STANDBY";
  return "DEGRADED";
}

export function buildServicesMatrix(input: {
  database: PostgresDiagnostics;
  cloudinary: CloudinaryDiagnostics;
  brevo: BrevoDiagnostics;
  runtime: RuntimeDiagnostics;
}): ServiceMatrixItem[] {
  const { database, cloudinary, brevo, runtime } = input;

  return [
    {
      name: "API Gateway",
      category: "Express v5 Node Cluster",
      status: mapServiceMatrixStatus(runtime.status),
      info:
        runtime.status === "healthy"
          ? "HTTP 200 OK • Rate Limiters Armed"
          : `High Container RAM (${runtime.memory.percentContainerRam}%)`,
    },
    {
      name: "PostgreSQL Database",
      category: "Prisma Connection Pool",
      status: mapServiceMatrixStatus(database.status),
      latencyMs: database.latencyMs,
      info:
        database.status === "error"
          ? database.error || "Database diagnostics unavailable"
          : `${database.activeConnections} Pool Conns • ${database.totalTables} Tables • ${database.usedFormatted}`,
    },
    {
      name: "Cloudinary CDN",
      category: "Media Pipeline",
      status: mapServiceMatrixStatus(cloudinary.status),
      info:
        cloudinary.status === "unconfigured"
          ? "Not Configured"
          : cloudinary.status === "error"
            ? cloudinary.error || "Usage metrics unavailable"
            : `${cloudinary.objectsCount} Assets • ${cloudinary.storageUsedFormatted} Stored`,
    },
    {
      name: "Brevo Mail Service",
      category: "REST API v3 Dispatcher",
      status: mapServiceMatrixStatus(brevo.status),
      info:
        brevo.status === "unconfigured"
          ? "Not Configured"
          : brevo.status === "error"
            ? brevo.error || "Account diagnostics unavailable"
            : `${brevo.creditsRemaining} Credits Available (${brevo.planType || "Free"})`,
    },
  ];
}

export function buildSystemLogs(input: {
  nowMs: number;
  nowIso: string;
  platform: string;
  arch: string;
  database: PostgresDiagnostics;
  cloudinary: CloudinaryDiagnostics;
  brevo: BrevoDiagnostics;
  runtime: RuntimeDiagnostics;
  recentUser: RecentUserLogSnapshot | null;
  recentNotice: RecentNoticeLogSnapshot | null;
}): SystemLogItem[] {
  const {
    nowMs,
    nowIso,
    platform,
    arch,
    database,
    cloudinary,
    brevo,
    runtime,
    recentUser,
    recentNotice,
  } = input;

  const systemLogs: SystemLogItem[] = [
    {
      id: `log-gw-${nowMs}`,
      level: runtime.status === "healthy" ? "SUCCESS" : "WARN",
      service: "API",
      message: `Core API Gateway online (Node ${runtime.nodeVersion}) on ${platform} ${arch}`,
      timestamp: nowIso,
    },
    {
      id: `log-db-${nowMs}`,
      level: database.status === "healthy" ? "SUCCESS" : "WARN",
      service: "DATABASE",
      message:
        database.status === "healthy"
          ? `PostgreSQL connection pool verified (${database.activeConnections} active clients, ${database.latencyMs}ms latency, ${database.usedFormatted} used)`
          : database.status === "degraded" && !database.error
            ? `PostgreSQL storage near limit (${database.usedFormatted} / ${database.limitFormatted}, ${database.percentUsed}% used)`
            : `PostgreSQL alert: ${database.error || "Database diagnostics unavailable"}`,
      timestamp: nowIso,
    },
    {
      id: `log-cld-${nowMs}`,
      level: cloudinary.status === "healthy" ? "INFO" : "WARN",
      service: "STORAGE",
      message:
        cloudinary.status === "healthy"
          ? `Cloudinary asset sync OK: ${cloudinary.objectsCount} files (${cloudinary.storageUsedFormatted} used, ${cloudinary.creditsRemaining} credits left)`
          : cloudinary.status === "degraded" && !cloudinary.error
            ? `Cloudinary quota near limit (${cloudinary.creditsPercentUsed}% used, ${cloudinary.creditsRemaining} credits left)`
            : `Cloudinary pipeline: ${cloudinary.error || "Usage metrics unavailable"}`,
      timestamp: nowIso,
    },
    {
      id: `log-mail-${nowMs}`,
      level: brevo.status === "healthy" ? "INFO" : "WARN",
      service: "EMAIL",
      message:
        brevo.status === "healthy"
          ? `Brevo REST API v3 active (${brevo.creditsRemaining} of ${brevo.dailyCreditLimit} daily email quota remaining)`
          : brevo.status === "degraded" && !brevo.error
            ? `Brevo REST API v3: Low daily quota (${brevo.creditsRemaining} of ${brevo.dailyCreditLimit} remaining)`
            : `Brevo REST API v3: ${brevo.error || "Service unavailable"}`,
      timestamp: nowIso,
    },
    {
      id: `log-mem-${nowMs}`,
      level: runtime.status === "healthy" ? "SYSTEM" : "WARN",
      service: "API",
      message:
        runtime.status === "healthy"
          ? `V8 memory heap normal (${runtime.memory.heapUsedFormatted} used of ${runtime.memory.heapTotalFormatted} allocated, RSS: ${runtime.memory.rssFormatted})`
          : `High container RAM pressure (${runtime.memory.rssFormatted} / ${runtime.memory.containerLimitFormatted}, ${runtime.memory.percentContainerRam}%)`,
      timestamp: nowIso,
    },
  ];

  if (recentUser) {
    const safeRole = sanitizeLogSnippet(recentUser.role, 24) || "USER";
    const safeName = sanitizeLogSnippet(recentUser.name) || "User";
    systemLogs.push({
      id: `log-user-${nowMs}`,
      level: "INFO",
      service: "AUTH",
      message: `User lifecycle event: ${safeRole} "${safeName}" account active`,
      timestamp: recentUser.createdAt.toISOString(),
    });
  }

  if (recentNotice) {
    const safeTitle = sanitizeLogSnippet(recentNotice.title) || "Campus Notice";
    const safeIssuer =
      sanitizeLogSnippet(recentNotice.issuerName) || "Administration";
    systemLogs.push({
      id: `log-notice-${nowMs}`,
      level: "INFO",
      service: "API",
      message: `Noticeboard broadcast: "${safeTitle}" issued by ${safeIssuer}`,
      timestamp: recentNotice.createdAt.toISOString(),
    });
  }

  systemLogs.sort(
    (a, b) => Date.parse(b.timestamp) - Date.parse(a.timestamp),
  );

  return systemLogs;
}
