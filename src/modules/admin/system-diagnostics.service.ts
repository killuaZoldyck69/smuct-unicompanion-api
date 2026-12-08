import os from "node:os";
import v8 from "node:v8";
import { envConfig } from "../../config/env";
import { appCache } from "../../lib/cache";
import cloudinary from "../../lib/cloudinary";
import { maskEmail } from "../../lib/email";
import { prisma } from "../../lib/prisma";
import {
  buildServicesMatrix,
  buildSystemLogs,
  clampPercent,
  DEFAULT_BREVO_DAILY_CREDIT_LIMIT,
  DEFAULT_CLOUDINARY_CREDITS_LIMIT,
  DEFAULT_POSTGRES_MAX_STORAGE_MB,
  DEFAULT_SERVER_MAX_RAM_MB,
  DIAGNOSTICS_CACHE_KEY,
  DIAGNOSTICS_CACHE_TTL_SECONDS,
  DIAGNOSTICS_ERROR_CACHE_TTL_SECONDS,
  DIAGNOSTICS_PROBE_TIMEOUT_MS,
  DIAGNOSTICS_REFRESH_COOLDOWN_MS,
  evaluateOverallHealth,
  formatBytes,
  formatUptime,
  isPlainRecord,
  parseCloudinaryUsagePayload,
  resolvePositiveCapacityMb,
  selectBrevoEmailPlan,
  toFiniteNumber,
  type BrevoDiagnostics,
  type CloudinaryDiagnostics,
  type PostgresDiagnostics,
  type RecentNoticeLogSnapshot,
  type RecentUserLogSnapshot,
  type RuntimeDiagnostics,
  type ServiceMatrixItem,
  type SystemDiagnosticsResponse,
  type SystemLogItem,
} from "./system-diagnostics.domain";

export type {
  BrevoDiagnostics,
  CloudinaryDiagnostics,
  PostgresDiagnostics,
  RecentNoticeLogSnapshot,
  RecentUserLogSnapshot,
  RuntimeDiagnostics,
  ServiceMatrixItem,
  SystemDiagnosticsResponse,
  SystemLogItem,
};

export {
  DIAGNOSTICS_CACHE_KEY,
  DIAGNOSTICS_CACHE_TTL_SECONDS,
  DIAGNOSTICS_ERROR_CACHE_TTL_SECONDS,
  DIAGNOSTICS_PROBE_TIMEOUT_MS,
  DIAGNOSTICS_REFRESH_COOLDOWN_MS,
};

class ProbeTimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProbeTimeoutError";
  }
}

function isTimeoutError(error: unknown): boolean {
  if (error instanceof ProbeTimeoutError) return true;
  if (error instanceof Error) {
    return error.name === "TimeoutError" || error.name === "AbortError";
  }
  return false;
}

async function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  timeoutMessage: string,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new ProbeTimeoutError(timeoutMessage)),
          timeoutMs,
        );
      }),
    ]);
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
}

interface PostgresStatsRow {
  size_bytes: string | number | bigint;
  active_connections: string | number | bigint;
  total_tables: string | number | bigint;
}

export interface SystemDiagnosticsDeps {
  now: () => number;
  queryPostgresStats: () => Promise<PostgresStatsRow[]>;
  fetchCloudinaryUsage: () => Promise<unknown>;
  fetchImpl: typeof fetch;
  findRecentUser: () => Promise<RecentUserLogSnapshot | null>;
  findRecentNotice: () => Promise<RecentNoticeLogSnapshot | null>;
  getMemoryUsage: () => NodeJS.MemoryUsage;
  getUptime: () => number;
  getHeapStats: () => v8.HeapInfo;
  nodeVersion: string;
  platform: string;
  arch: string;
  osType: string;
  nodeEnv: string;
  postgresMaxStorageMb: number | undefined;
  serverMaxRamMb: number | undefined;
  cloudinaryCloudName: string;
  cloudinaryApiKey: string;
  cloudinaryApiSecret: string;
  brevoApiKey: string;
  probeTimeoutMs: number;
}

function getDefaultDeps(): SystemDiagnosticsDeps {
  return {
    now: () => Date.now(),
    queryPostgresStats: () =>
      prisma.$queryRaw<PostgresStatsRow[]>`
        SELECT
          pg_database_size(current_database())::text AS size_bytes,
          (SELECT count(*)::text FROM pg_stat_activity WHERE datname = current_database()) AS active_connections,
          (SELECT count(*)::text FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE') AS total_tables
      `,
    fetchCloudinaryUsage: () =>
      cloudinary.api.usage({
        timeout: DIAGNOSTICS_PROBE_TIMEOUT_MS,
      }) as Promise<unknown>,
    fetchImpl: fetch,
    findRecentUser: () =>
      prisma.user.findFirst({
        orderBy: { createdAt: "desc" },
        select: { name: true, role: true, createdAt: true },
      }),
    findRecentNotice: () =>
      prisma.notice.findFirst({
        orderBy: { createdAt: "desc" },
        select: { title: true, issuerName: true, createdAt: true },
      }),
    getMemoryUsage: () => process.memoryUsage(),
    getUptime: () => process.uptime(),
    getHeapStats: () => v8.getHeapStatistics(),
    nodeVersion: process.version,
    platform: process.platform,
    arch: process.arch,
    osType: os.type(),
    nodeEnv: envConfig.NODE_ENV || process.env.NODE_ENV || "production",
    postgresMaxStorageMb: envConfig.POSTGRES_MAX_STORAGE_MB,
    serverMaxRamMb: envConfig.SERVER_MAX_RAM_MB,
    cloudinaryCloudName:
      envConfig.CLOUDINARY_CLOUD_NAME || process.env.CLOUDINARY_CLOUD_NAME || "",
    cloudinaryApiKey:
      envConfig.CLOUDINARY_API_KEY || process.env.CLOUDINARY_API_KEY || "",
    cloudinaryApiSecret:
      envConfig.CLOUDINARY_API_SECRET || process.env.CLOUDINARY_API_SECRET || "",
    brevoApiKey: envConfig.BREVO_API_KEY || process.env.BREVO_API_KEY || "",
    probeTimeoutMs: DIAGNOSTICS_PROBE_TIMEOUT_MS,
  };
}

let inFlightDiagnostics: Promise<SystemDiagnosticsResponse> | null = null;
let lastLiveRefreshAtMs = 0;
let cacheGeneration = 0;

export function invalidateSystemDiagnosticsCache(): void {
  cacheGeneration += 1;
  inFlightDiagnostics = null;
  appCache.del(DIAGNOSTICS_CACHE_KEY);
  lastLiveRefreshAtMs = 0;
}

async function getPostgresDiagnostics(
  deps: SystemDiagnosticsDeps,
): Promise<PostgresDiagnostics> {
  const startTime = deps.now();
  try {
    const limitMb = resolvePositiveCapacityMb(
      deps.postgresMaxStorageMb,
      DEFAULT_POSTGRES_MAX_STORAGE_MB,
    );
    const limitBytes = limitMb * 1024 * 1024;

    const rows = await withTimeout(
      deps.queryPostgresStats(),
      deps.probeTimeoutMs,
      "Database diagnostics timed out",
    );

    const row = rows[0];
    if (!row) {
      console.warn("[SystemDiagnostics:PostgreSQL] Empty stats result");
      return {
        status: "error",
        usedBytes: 0,
        usedFormatted: "N/A",
        limitBytes: 0,
        limitFormatted: "N/A",
        remainingBytes: 0,
        remainingFormatted: "N/A",
        percentUsed: 0,
        activeConnections: 0,
        totalTables: 0,
        latencyMs: Math.max(0, deps.now() - startTime),
        error: "Failed to query database statistics",
      };
    }

    const usedBytes = Math.max(0, toFiniteNumber(row.size_bytes, 0));
    const activeConnections = Math.max(
      0,
      Math.round(toFiniteNumber(row.active_connections, 1)),
    );
    const totalTables = Math.max(
      0,
      Math.round(toFiniteNumber(row.total_tables, 0)),
    );
    const latencyMs = Math.max(0, deps.now() - startTime);

    const remainingBytes = Math.max(0, limitBytes - usedBytes);
    const percentUsed =
      limitBytes > 0 ? clampPercent((usedBytes / limitBytes) * 100) : 0;

    return {
      status: percentUsed >= 95 ? "degraded" : "healthy",
      usedBytes,
      usedFormatted: formatBytes(usedBytes),
      limitBytes,
      limitFormatted: formatBytes(limitBytes),
      remainingBytes,
      remainingFormatted: formatBytes(remainingBytes),
      percentUsed,
      activeConnections,
      totalTables,
      latencyMs,
    };
  } catch (error: unknown) {
    const timedOut = isTimeoutError(error);
    console.warn(
      "[SystemDiagnostics:PostgreSQL]",
      timedOut
        ? "Database diagnostics timed out"
        : error instanceof Error
          ? error.name
          : "Query failed",
    );
    return {
      status: "error",
      usedBytes: 0,
      usedFormatted: "N/A",
      limitBytes: 0,
      limitFormatted: "N/A",
      remainingBytes: 0,
      remainingFormatted: "N/A",
      percentUsed: 0,
      activeConnections: 0,
      totalTables: 0,
      latencyMs: Math.max(0, deps.now() - startTime),
      error: timedOut
        ? "Database diagnostics timed out"
        : "Failed to query database statistics",
    };
  }
}

async function getCloudinaryDiagnostics(
  deps: SystemDiagnosticsDeps,
): Promise<CloudinaryDiagnostics> {
  if (
    !deps.cloudinaryCloudName ||
    !deps.cloudinaryApiKey ||
    !deps.cloudinaryApiSecret
  ) {
    return {
      status: "unconfigured",
      storageUsedBytes: 0,
      storageUsedFormatted: "Not configured",
      creditsUsed: 0,
      creditsLimit: DEFAULT_CLOUDINARY_CREDITS_LIMIT,
      creditsRemaining: DEFAULT_CLOUDINARY_CREDITS_LIMIT,
      creditsPercentUsed: 0,
      objectsCount: 0,
      bandwidthUsedBytes: 0,
      bandwidthUsedFormatted: "0 B",
      error: "Cloudinary credentials are not configured",
    };
  }

  try {
    const usage = await withTimeout(
      deps.fetchCloudinaryUsage(),
      deps.probeTimeoutMs,
      "Cloudinary diagnostics timed out",
    );
    return parseCloudinaryUsagePayload(usage);
  } catch (error: unknown) {
    const timedOut = isTimeoutError(error);
    console.warn(
      "[SystemDiagnostics:Cloudinary]",
      timedOut
        ? "Cloudinary diagnostics timed out"
        : error instanceof Error
          ? error.name
          : "Usage check failed",
    );
    return {
      status: "error",
      storageUsedBytes: 0,
      storageUsedFormatted: "Unavailable",
      creditsUsed: 0,
      creditsLimit: DEFAULT_CLOUDINARY_CREDITS_LIMIT,
      creditsRemaining: 0,
      creditsPercentUsed: 0,
      objectsCount: 0,
      bandwidthUsedBytes: 0,
      bandwidthUsedFormatted: "Unavailable",
      error: timedOut
        ? "Cloudinary diagnostics timed out"
        : "Failed to retrieve Cloudinary usage metrics",
    };
  }
}

async function getBrevoDiagnostics(
  deps: SystemDiagnosticsDeps,
): Promise<BrevoDiagnostics> {
  if (!deps.brevoApiKey) {
    return {
      status: "unconfigured",
      dailyCreditLimit: DEFAULT_BREVO_DAILY_CREDIT_LIMIT,
      creditsRemaining: 0,
      creditsUsed: 0,
      creditsPercentUsed: 0,
      error: "Brevo API key is not configured",
    };
  }

  try {
    const res = await deps.fetchImpl("https://api.brevo.com/v3/account", {
      method: "GET",
      headers: {
        Accept: "application/json",
        "api-key": deps.brevoApiKey,
      },
      signal: AbortSignal.timeout(deps.probeTimeoutMs),
    });

    if (!res.ok) {
      void res.body?.cancel().catch(() => {});
      console.warn(`[SystemDiagnostics:Brevo] HTTP ${res.status}`);
      return {
        status: "error",
        dailyCreditLimit: DEFAULT_BREVO_DAILY_CREDIT_LIMIT,
        creditsRemaining: 0,
        creditsUsed: 0,
        creditsPercentUsed: 0,
        error: `Brevo API returned HTTP ${res.status}`,
      };
    }

    const data: unknown = await res.json();
    const record = isPlainRecord(data) ? data : {};

    const selectedPlan = selectBrevoEmailPlan(record.plan);
    const rawEmail =
      typeof record.email === "string" ? record.email.trim() : "";
    const accountEmail = rawEmail ? maskEmail(rawEmail) : undefined;
    const relayObj = isPlainRecord(record.relay) ? record.relay : null;
    const relayStatus = relayObj?.enabled ? "Active" : "Standard";

    if (!selectedPlan) {
      console.warn("[SystemDiagnostics:Brevo] Email plan quota unavailable");
      return {
        status: "degraded",
        dailyCreditLimit: DEFAULT_BREVO_DAILY_CREDIT_LIMIT,
        creditsRemaining: 0,
        creditsUsed: 0,
        creditsPercentUsed: 0,
        ...(accountEmail ? { accountEmail } : {}),
        relayStatus,
        error: "Brevo email plan quota unavailable",
      };
    }

    const { planType, creditsRemaining, dailyCreditLimit } = selectedPlan;
    const creditsUsed = Math.max(0, dailyCreditLimit - creditsRemaining);
    const creditsPercentUsed =
      dailyCreditLimit > 0
        ? clampPercent((creditsUsed / dailyCreditLimit) * 100)
        : 0;

    return {
      status: creditsRemaining <= 10 ? "degraded" : "healthy",
      planType,
      dailyCreditLimit,
      creditsRemaining,
      creditsUsed,
      creditsPercentUsed,
      ...(accountEmail ? { accountEmail } : {}),
      relayStatus,
    };
  } catch (error: unknown) {
    const timedOut = isTimeoutError(error);
    console.warn(
      "[SystemDiagnostics:Brevo]",
      timedOut
        ? "Brevo diagnostics timed out"
        : error instanceof Error
          ? error.name
          : "Account fetch failed",
    );
    return {
      status: "error",
      dailyCreditLimit: DEFAULT_BREVO_DAILY_CREDIT_LIMIT,
      creditsRemaining: 0,
      creditsUsed: 0,
      creditsPercentUsed: 0,
      error: timedOut
        ? "Brevo diagnostics timed out"
        : "Failed to retrieve Brevo account diagnostics",
    };
  }
}

function getRuntimeDiagnostics(
  deps: SystemDiagnosticsDeps,
): RuntimeDiagnostics {
  const mem = deps.getMemoryUsage();
  const rawUptime = deps.getUptime();
  const uptimeSeconds =
    Number.isFinite(rawUptime) && rawUptime > 0 ? Math.floor(rawUptime) : 0;
  const heapStats = deps.getHeapStats();

  const containerLimitMb = resolvePositiveCapacityMb(
    deps.serverMaxRamMb,
    DEFAULT_SERVER_MAX_RAM_MB,
  );
  const containerLimitBytes = containerLimitMb * 1024 * 1024;

  const rssBytes = Math.max(0, toFiniteNumber(mem.rss, 0));
  const percentContainerRam =
    containerLimitBytes > 0
      ? clampPercent((rssBytes / containerLimitBytes) * 100)
      : 0;
  const remainingBytes = Math.max(0, containerLimitBytes - rssBytes);

  const heapUsed = Math.max(0, toFiniteNumber(mem.heapUsed, 0));
  const heapTotal = Math.max(0, toFiniteNumber(mem.heapTotal, 0));
  const heapLimit = Math.max(0, toFiniteNumber(heapStats.heap_size_limit, 0));

  const percentHeapUsed =
    heapLimit > 0 ? clampPercent((heapUsed / heapLimit) * 100) : 0;

  return {
    status: percentContainerRam > 90 ? "degraded" : "healthy",
    uptimeSeconds,
    uptimeFormatted: formatUptime(uptimeSeconds),
    nodeVersion: deps.nodeVersion,
    platform: deps.platform,
    arch: deps.arch,
    memory: {
      rssBytes,
      rssFormatted: formatBytes(rssBytes),
      containerLimitBytes,
      containerLimitFormatted: formatBytes(containerLimitBytes),
      percentContainerRam,
      headroomFormatted: formatBytes(remainingBytes),
      heapUsedBytes: heapUsed,
      heapUsedFormatted: formatBytes(heapUsed),
      heapTotalBytes: heapTotal,
      heapTotalFormatted: formatBytes(heapTotal),
      heapLimitBytes: heapLimit,
      heapLimitFormatted: formatBytes(heapLimit),
      percentHeapUsed,
    },
  };
}

async function collectSystemDiagnostics(
  deps: SystemDiagnosticsDeps,
): Promise<SystemDiagnosticsResponse> {
  const startTime = deps.now();

  const [dbResult, cloudinaryResult, brevoResult, recentUser, recentNotice] =
    await Promise.all([
      getPostgresDiagnostics(deps),
      getCloudinaryDiagnostics(deps),
      getBrevoDiagnostics(deps),
      withTimeout(
        deps.findRecentUser(),
        deps.probeTimeoutMs,
        "Recent user query timed out",
      ).catch(() => null),
      withTimeout(
        deps.findRecentNotice(),
        deps.probeTimeoutMs,
        "Recent notice query timed out",
      ).catch(() => null),
    ]);

  const runtimeResult = getRuntimeDiagnostics(deps);
  const completedAtMs = deps.now();
  const overallLatencyMs = Math.max(0, completedAtMs - startTime);
  const nowIso = new Date(completedAtMs).toISOString();

  const isOverallHealthy = evaluateOverallHealth({
    database: dbResult,
    cloudinary: cloudinaryResult,
    brevo: brevoResult,
    runtime: runtimeResult,
  });

  const servicesMatrix = buildServicesMatrix({
    database: dbResult,
    cloudinary: cloudinaryResult,
    brevo: brevoResult,
    runtime: runtimeResult,
  });

  const systemLogs = buildSystemLogs({
    nowMs: completedAtMs,
    nowIso,
    platform: deps.platform,
    arch: deps.arch,
    database: dbResult,
    cloudinary: cloudinaryResult,
    brevo: brevoResult,
    runtime: runtimeResult,
    recentUser,
    recentNotice,
  });

  return {
    timestamp: nowIso,
    isOverallHealthy,
    overallLatencyMs,
    environment: deps.nodeEnv,
    hostNode: `${deps.osType} ${deps.arch}`,
    database: dbResult,
    cloudinary: cloudinaryResult,
    brevo: brevoResult,
    runtime: runtimeResult,
    servicesMatrix,
    systemLogs,
  };
}

export async function getSystemDiagnosticsService(
  bypassCache = false,
  depOverrides?: Partial<SystemDiagnosticsDeps>,
): Promise<SystemDiagnosticsResponse> {
  const deps: SystemDiagnosticsDeps = depOverrides
    ? { ...getDefaultDeps(), ...depOverrides }
    : getDefaultDeps();

  const nowMs = deps.now();
  const cached = appCache.get<SystemDiagnosticsResponse>(DIAGNOSTICS_CACHE_KEY);

  if (cached !== undefined) {
    const withinRefreshCooldown =
      lastLiveRefreshAtMs > 0 &&
      nowMs - lastLiveRefreshAtMs < DIAGNOSTICS_REFRESH_COOLDOWN_MS;
    if (!bypassCache || withinRefreshCooldown) {
      return cached;
    }
  }

  if (inFlightDiagnostics) {
    return inFlightDiagnostics;
  }

  const generation = cacheGeneration;
  const runPromise = collectSystemDiagnostics(deps)
    .then((response) => {
      if (generation === cacheGeneration) {
        const ttlSeconds = response.isOverallHealthy
          ? DIAGNOSTICS_CACHE_TTL_SECONDS
          : DIAGNOSTICS_ERROR_CACHE_TTL_SECONDS;
        appCache.set(DIAGNOSTICS_CACHE_KEY, response, ttlSeconds);
        lastLiveRefreshAtMs = deps.now();
      }
      return response;
    })
    .finally(() => {
      if (inFlightDiagnostics === runPromise) {
        inFlightDiagnostics = null;
      }
    });

  inFlightDiagnostics = runPromise;
  return runPromise;
}
