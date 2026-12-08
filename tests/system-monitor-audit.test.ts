import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import type { Request, Response } from "express";

process.env.DATABASE_URL ??= "postgresql://user:pass@localhost:5432/testdb";
process.env.DIRECT_URL ??= "postgresql://user:pass@localhost:5432/testdb";
process.env.BETTER_AUTH_SECRET ??= "test-secret-minimum-32-characters-long";
process.env.BETTER_AUTH_URL ??= "http://localhost:5000";
process.env.FRONTEND_URL ??= "http://localhost:8081";
process.env.BREVO_API_KEY ??= "test-brevo-key";
process.env.EMAIL_FROM ??= "no-reply@example.com";
process.env.NODE_ENV ??= "test";

const { adminSystemDiagnosticsQuerySchema } = await import(
  "../src/modules/admin/admin.schema"
);
const { adminDiagnosticsLimiter } = await import(
  "../src/modules/admin/admin.routes"
);
const {
  clampPercent,
  DIAGNOSTICS_CACHE_KEY,
  DIAGNOSTICS_ERROR_CACHE_TTL_SECONDS,
  formatBytes,
  formatUptime,
  parseCloudinaryUsagePayload,
  resolvePositiveCapacityMb,
  sanitizeLogSnippet,
  selectBrevoEmailPlan,
  toFiniteNumber,
} = await import("../src/modules/admin/system-diagnostics.domain");
const {
  getSystemDiagnosticsService,
  invalidateSystemDiagnosticsCache,
} = await import("../src/modules/admin/system-diagnostics.service");
const { getSystemDiagnostics } = await import(
  "../src/modules/admin/admin.controller"
);
const { appCache } = await import("../src/lib/cache");

function readApiFile(relPath: string): string {
  return fs.readFileSync(path.resolve(process.cwd(), relPath), "utf8");
}

function createMockRes() {
  const headers: Record<string, string | number> = {};
  const res = {
    statusCode: 200,
    headers,
    body: undefined as unknown,
    setHeader(k: string, v: string | number) {
      headers[k] = v;
      return this;
    },
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    json(payload: unknown) {
      this.body = payload;
      return this;
    },
  };
  return res;
}

function createHealthyDeps(
  overrides: Partial<
    Parameters<typeof getSystemDiagnosticsService>[1]
  > = {},
): NonNullable<Parameters<typeof getSystemDiagnosticsService>[1]> {
  let clock = 1_700_000_000_000;
  return {
    now: () => clock,
    queryPostgresStats: async () => [
      {
        size_bytes: String(50 * 1024 * 1024),
        active_connections: "4",
        total_tables: "28",
      },
    ],
    fetchCloudinaryUsage: async () => ({
      plan: "Free",
      storage: { usage: 10 * 1024 * 1024 },
      credits: { usage: 2.5, limit: 25, used_percent: 10 },
      objects: { usage: 140 },
      bandwidth: { usage: 25 * 1024 * 1024 },
    }),
    fetchImpl: (async () =>
      new Response(
        JSON.stringify({
          email: "admin@smuct.ac.bd",
          relay: { enabled: false },
          plan: [{ type: "free", creditsType: "sendLimit", credits: 280 }],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      )) as typeof fetch,
    findRecentUser: async () => ({
      name: "Student\n\x07One",
      role: "STUDENT",
      createdAt: new Date(clock - 60_000),
    }),
    findRecentNotice: async () => ({
      title: "Midterm\r\nSchedule   Update   " + "X".repeat(90),
      issuerName: "Registrar",
      createdAt: new Date(clock - 120_000),
    }),
    getMemoryUsage: () => ({
      rss: 128 * 1024 * 1024,
      heapTotal: 64 * 1024 * 1024,
      heapUsed: 32 * 1024 * 1024,
      external: 4 * 1024 * 1024,
      arrayBuffers: 1024 * 1024,
    }),
    getUptime: () => 3665,
    getHeapStats: () =>
      ({
        heap_size_limit: 512 * 1024 * 1024,
      }) as ReturnType<typeof import("node:v8").getHeapStatistics>,
    nodeVersion: "v22.0.0",
    platform: "linux",
    arch: "x64",
    osType: "Linux",
    nodeEnv: "production",
    postgresMaxStorageMb: undefined,
    serverMaxRamMb: undefined,
    cloudinaryCloudName: "demo-cloud",
    cloudinaryApiKey: "demo-key",
    cloudinaryApiSecret: "demo-secret",
    brevoApiKey: "demo-brevo-key",
    probeTimeoutMs: 100,
    ...overrides,
  };
}

test("API-16: adminSystemDiagnosticsQuerySchema validates refresh strictly", () => {
  const omitted = adminSystemDiagnosticsQuerySchema.parse({ query: {} });
  assert.equal(omitted.query.refresh, false);

  const truthy = adminSystemDiagnosticsQuerySchema.parse({
    query: { refresh: "true" },
  });
  assert.equal(truthy.query.refresh, true);

  const falsy = adminSystemDiagnosticsQuerySchema.parse({
    query: { refresh: "false" },
  });
  assert.equal(falsy.query.refresh, false);

  assert.throws(() =>
    adminSystemDiagnosticsQuerySchema.parse({ query: { refresh: "yes" } }),
  );
  assert.throws(() =>
    adminSystemDiagnosticsQuerySchema.parse({ query: { refresh: "1" } }),
  );
  assert.throws(() =>
    adminSystemDiagnosticsQuerySchema.parse({
      query: { refresh: ["true", "false"] },
    }),
  );
});

test("API-8: adminDiagnosticsLimiter isolates per-admin quotas behind shared campus NAT IP", () => {
  const sharedIp = "203.0.113.55";
  const makeReq = (userId: string) =>
    ({
      ip: sharedIp,
      socket: { remoteAddress: sharedIp },
      user: { id: userId },
      headers: {},
    }) as unknown as Request;

  for (let i = 0; i < 30; i += 1) {
    const res = createMockRes();
    let passed = false;
    adminDiagnosticsLimiter(
      makeReq("admin-nat-a"),
      res as unknown as Response,
      () => {
        passed = true;
      },
    );
    assert.equal(passed, true);
  }

  const blockedRes = createMockRes();
  let blockedNext = false;
  adminDiagnosticsLimiter(
    makeReq("admin-nat-a"),
    blockedRes as unknown as Response,
    () => {
      blockedNext = true;
    },
  );
  assert.equal(blockedNext, false);
  assert.equal(blockedRes.statusCode, 429);
  assert.ok(Number(blockedRes.headers["Retry-After"]) >= 1);

  const peerRes = createMockRes();
  let peerPassed = false;
  adminDiagnosticsLimiter(
    makeReq("admin-nat-b"),
    peerRes as unknown as Response,
    () => {
      peerPassed = true;
    },
  );
  assert.equal(peerPassed, true);
});

test("F4 & F7: domain helpers handle boundaries, sanitization, and Cloudinary parsing safely", () => {
  assert.equal(formatBytes(0), "0 B");
  assert.equal(formatBytes(-5), "0 B");
  assert.equal(formatBytes(0.5), "0.5 B");
  assert.equal(formatBytes(Number.NaN), "0 B");
  assert.equal(formatBytes(Number.POSITIVE_INFINITY), "0 B");
  assert.equal(formatBytes(Math.pow(1024, 5)), "1024 TB");
  assert.equal(formatBytes(Math.pow(1024, 6)), "1048576 TB");

  assert.equal(formatUptime(-10), "0m");
  assert.equal(formatUptime(90061), "1d 1h 1m");

  assert.equal(clampPercent(-5), 0);
  assert.equal(clampPercent(Number.NaN), 0);
  assert.equal(clampPercent(42.345), 42.3);
  assert.equal(clampPercent(137.5), 100);

  assert.equal(resolvePositiveCapacityMb(undefined, 500), 500);
  assert.equal(resolvePositiveCapacityMb(-100, 500), 500);
  assert.equal(resolvePositiveCapacityMb("NaN", 500), 500);
  assert.equal(resolvePositiveCapacityMb(1024.9, 500), 1024);

  // S1: bigint support in toFiniteNumber
  assert.equal(toFiniteNumber(52428800n), 52428800);
  assert.equal(toFiniteNumber(0n, 99), 0);

  const sanitized = sanitizeLogSnippet("Hello\r\n\x00   World\t" + "A".repeat(100), 20);
  assert.equal(sanitized.length <= 20, true);
  assert.equal(/[\r\n\t\x00]/.test(sanitized), false);
  assert.equal(sanitized.endsWith("..."), true);

  const cld = parseCloudinaryUsagePayload({
    plan: "  Plus  ",
    storage: { usage: "2048" },
    credits: { usage: "24.5", limit: 0 },
    objects: { usage: "19" },
    bandwidth: { usage: 4096 },
  });
  assert.equal(cld.plan, "Plus");
  assert.equal(cld.creditsLimit, 25);
  assert.equal(cld.creditsUsed, 24.5);
  assert.equal(cld.creditsPercentUsed, 98);
  assert.equal(cld.status, "degraded");
  assert.equal(cld.objectsCount, 19);
});

test("F2 (API-10): selectBrevoEmailPlan ignores SMS entries and rejects missing/NaN balances", () => {
  const smsFirst = selectBrevoEmailPlan([
    { type: "sms", creditsType: "sendLimit", credits: 0 },
    { type: "free", creditsType: "sendLimit", credits: 245 },
  ]);
  assert.deepEqual(smsFirst, {
    planType: "Free",
    creditsRemaining: 245,
    dailyCreditLimit: 300,
  });

  const paid = selectBrevoEmailPlan([
    { type: "subscription", creditsType: "sendLimit", credits: 10000 },
  ]);
  assert.deepEqual(paid, {
    planType: "Subscription",
    creditsRemaining: 10000,
    dailyCreditLimit: 10000,
  });

  assert.equal(selectBrevoEmailPlan([]), null);
  assert.equal(
    selectBrevoEmailPlan([{ type: "free", credits: "not-a-number" }]),
    null,
  );
  assert.equal(
    selectBrevoEmailPlan([{ type: "sms", credits: 50 }]),
    null,
  );

  // S1: Brevo planType sanitization
  const dirtyType = selectBrevoEmailPlan([
    { type: "pay\n\x07asYouGo_" + "Z".repeat(60), credits: 120 },
  ]);
  assert.ok(dirtyType);
  assert.equal(dirtyType.planType.length <= 40, true);
  assert.equal(/[\n\x07]/.test(dirtyType.planType), false);
});

test("F1, F3, F4, F6: orchestrator coalesces probes, enforces cooldown, redacts errors, and reports accurate health", async () => {
  invalidateSystemDiagnosticsCache();
  let nowMs = 1_700_000_000_000;
  let probeCount = 0;

  let releaseProbe!: () => void;
  const firstBarrier = new Promise<void>((resolve) => {
    releaseProbe = resolve;
  });

  const deps = createHealthyDeps({
    now: () => nowMs,
    queryPostgresStats: async () => {
      probeCount += 1;
      if (probeCount === 1) {
        await firstBarrier;
      }
      return [
        {
          size_bytes: String(50 * 1024 * 1024),
          active_connections: "4",
          total_tables: "28",
        },
      ];
    },
  });

  const p1 = getSystemDiagnosticsService(false, deps);
  const p2 = getSystemDiagnosticsService(true, deps);
  releaseProbe();
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(probeCount, 1);
  assert.equal(r1, r2);

  // Default Supabase limit 500 MB and sanitized hostNode (no hostname)
  assert.equal(r1.database.limitBytes, 500 * 1024 * 1024);
  assert.equal("databaseName" in r1.database, false);
  assert.equal(r1.hostNode, "Linux x64");
  assert.equal(r1.brevo.accountEmail, "ad***@smuct.ac.bd");
  assert.equal(r1.isOverallHealthy, true);

  // V8 memory log uses service API and real timestamps (no synthetic offsets)
  const memLog = r1.systemLogs.find((item) =>
    item.message.includes("V8 memory heap"),
  );
  assert.equal(memLog?.service, "API");
  assert.equal(memLog?.timestamp, r1.timestamp);
  const mailLog = r1.systemLogs.find((item) => item.service === "EMAIL");
  assert.equal(mailLog?.message.includes("REST API v3"), true);
  const userLog = r1.systemLogs.find((item) => item.service === "AUTH");
  assert.equal(userLog?.message.includes("\n"), false);

  // Within 5s cooldown, refresh=true returns cached response
  nowMs += 2_000;
  const cachedDuringCooldown = await getSystemDiagnosticsService(true, deps);
  assert.equal(probeCount, 1);
  assert.equal(cachedDuringCooldown.timestamp, r1.timestamp);

  // Past 5s cooldown, refresh=true triggers new live probe
  nowMs += 4_000;
  const refreshed = await getSystemDiagnosticsService(true, deps);
  assert.equal(probeCount, 2);
  assert.equal(refreshed.timestamp, new Date(nowMs).toISOString());

  // invalidateSystemDiagnosticsCache clears cache & cooldown immediately
  invalidateSystemDiagnosticsCache();
  await getSystemDiagnosticsService(false, deps);
  assert.equal(probeCount, 3);

  // Error redaction, timeout handling, and degraded RAM/Brevo state
  invalidateSystemDiagnosticsCache();
  const degradedRes = await getSystemDiagnosticsService(
    true,
    createHealthyDeps({
      now: () => nowMs + 10_000,
      probeTimeoutMs: 15,
      queryPostgresStats: () => new Promise(() => {}),
      fetchCloudinaryUsage: async () => {
        throw new Error("secret-cloudinary-key-leak");
      },
      fetchImpl: (async () =>
        new Response('{"secret_internal":"raw-brevo-error-body"}', {
          status: 429,
        })) as typeof fetch,
      getMemoryUsage: () => ({
        rss: 490 * 1024 * 1024,
        heapTotal: 64 * 1024 * 1024,
        heapUsed: 32 * 1024 * 1024,
        external: 0,
        arrayBuffers: 0,
      }),
    }),
  );

  assert.equal(degradedRes.isOverallHealthy, false);
  assert.equal(degradedRes.database.status, "error");
  assert.equal(degradedRes.database.error, "Database diagnostics timed out");
  assert.equal(degradedRes.cloudinary.status, "error");
  assert.equal(
    degradedRes.cloudinary.error,
    "Failed to retrieve Cloudinary usage metrics",
  );
  assert.equal(degradedRes.brevo.status, "error");
  assert.equal(degradedRes.brevo.error, "Brevo API returned HTTP 429");
  assert.equal(
    JSON.stringify(degradedRes).includes("secret-cloudinary-key-leak"),
    false,
  );
  assert.equal(
    JSON.stringify(degradedRes).includes("raw-brevo-error-body"),
    false,
  );
  assert.equal(degradedRes.runtime.status, "degraded");

  const gatewayTile = degradedRes.servicesMatrix.find(
    (s) => s.name === "API Gateway",
  );
  const cldTile = degradedRes.servicesMatrix.find(
    (s) => s.name === "Cloudinary CDN",
  );
  const brevoTile = degradedRes.servicesMatrix.find(
    (s) => s.name === "Brevo Mail Service",
  );
  assert.equal(gatewayTile?.status, "DEGRADED");
  assert.equal(cldTile?.status, "DEGRADED");
  assert.equal(brevoTile?.status, "DEGRADED");
});

test("F2 (API-10): missing email quota in Brevo account returns degraded instead of fake healthy 300", async () => {
  invalidateSystemDiagnosticsCache();
  const res = await getSystemDiagnosticsService(
    true,
    createHealthyDeps({
      fetchImpl: (async () =>
        new Response(
          JSON.stringify({
            email: "admin@smuct.ac.bd",
            plan: [{ type: "sms", credits: 0 }],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        )) as typeof fetch,
    }),
  );
  assert.equal(res.brevo.status, "degraded");
  assert.equal(res.brevo.creditsRemaining, 0);
  assert.equal(res.isOverallHealthy, false);
});

test("R1, R3, U1: generation-safe invalidation prevents stale write-back, error TTL is 5s, empty PG rows fail closed, and unconfigured/degraded copy is accurate", async () => {
  invalidateSystemDiagnosticsCache();

  // R1: In-flight probe A invalidated mid-flight cannot overwrite post-cleanup probe B
  let releaseProbeA!: () => void;
  const barrierA = new Promise<void>((resolve) => {
    releaseProbeA = resolve;
  });
  let callIndex = 0;
  const raceDeps = createHealthyDeps({
    now: () => 1_700_000_000_000 + callIndex * 1000,
    queryPostgresStats: async () => {
      callIndex += 1;
      const myCall = callIndex;
      if (myCall === 1) {
        await barrierA;
      }
      return [
        {
          size_bytes: String(myCall * 1024 * 1024),
          active_connections: "2",
          total_tables: "10",
        },
      ];
    },
  });

  const probeAPromise = getSystemDiagnosticsService(false, raceDeps);
  invalidateSystemDiagnosticsCache();
  const probeBResult = await getSystemDiagnosticsService(false, raceDeps);
  assert.equal(probeBResult.database.usedBytes, 2 * 1024 * 1024);

  releaseProbeA();
  const probeAResult = await probeAPromise;
  assert.equal(probeAResult.database.usedBytes, 1 * 1024 * 1024);

  const afterRace = await getSystemDiagnosticsService(false, raceDeps);
  assert.equal(afterRace.database.usedBytes, 2 * 1024 * 1024);

  // R3: empty PG rows fail closed as error, !res.ok cancels body, and unhealthy snapshots use shorter 5s TTL
  invalidateSystemDiagnosticsCache();
  let bodyCancelled = false;
  let capturedSetTtl: number | undefined;
  const origSet = appCache.set.bind(appCache);
  appCache.set = (<T>(key: string, value: T, ttlSeconds?: number) => {
    if (key === DIAGNOSTICS_CACHE_KEY) {
      capturedSetTtl = ttlSeconds;
    }
    origSet(key, value, ttlSeconds);
  }) as typeof appCache.set;

  try {
    const emptyPgRes = await getSystemDiagnosticsService(
      true,
      createHealthyDeps({
        queryPostgresStats: async () => [],
        fetchImpl: (async () => ({
          ok: false,
          status: 502,
          body: {
            cancel: async () => {
              bodyCancelled = true;
            },
          },
        })) as unknown as typeof fetch,
      }),
    );

    assert.equal(emptyPgRes.database.status, "error");
    assert.equal(emptyPgRes.isOverallHealthy, false);
    assert.equal(bodyCancelled, true);
    assert.equal(capturedSetTtl, DIAGNOSTICS_ERROR_CACHE_TTL_SECONDS);

    const dbMatrixTile = emptyPgRes.servicesMatrix.find(
      (s) => s.name === "PostgreSQL Database",
    );
    const brevoMatrixTile = emptyPgRes.servicesMatrix.find(
      (s) => s.name === "Brevo Mail Service",
    );
    assert.equal(
      dbMatrixTile?.info,
      "Failed to query database statistics",
    );
    assert.equal(brevoMatrixTile?.info, "Brevo API returned HTTP 502");
  } finally {
    appCache.set = origSet;
  }

  // U1: unconfigured STANDBY copy & degraded storage/quota logs
  invalidateSystemDiagnosticsCache();
  const unconfiguredRes = await getSystemDiagnosticsService(
    true,
    createHealthyDeps({
      cloudinaryCloudName: "",
      cloudinaryApiKey: "",
      cloudinaryApiSecret: "",
      brevoApiKey: "",
    }),
  );
  const cldStandby = unconfiguredRes.servicesMatrix.find(
    (s) => s.name === "Cloudinary CDN",
  );
  const brevoStandby = unconfiguredRes.servicesMatrix.find(
    (s) => s.name === "Brevo Mail Service",
  );
  assert.equal(cldStandby?.status, "STANDBY");
  assert.equal(cldStandby?.info, "Not Configured");
  assert.equal(brevoStandby?.status, "STANDBY");
  assert.equal(brevoStandby?.info, "Not Configured");

  invalidateSystemDiagnosticsCache();
  const degradedQuotaRes = await getSystemDiagnosticsService(
    true,
    createHealthyDeps({
      queryPostgresStats: async () => [
        {
          size_bytes: BigInt(490 * 1024 * 1024),
          active_connections: 12n,
          total_tables: 30n,
        },
      ],
      fetchImpl: (async () =>
        new Response(
          JSON.stringify({
            email: "admin@smuct.ac.bd",
            plan: [{ type: "free", credits: 4 }],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        )) as typeof fetch,
    }),
  );
  assert.equal(degradedQuotaRes.database.status, "degraded");
  assert.equal(degradedQuotaRes.brevo.status, "degraded");
  const dbDegradedLog = degradedQuotaRes.systemLogs.find(
    (l) => l.service === "DATABASE",
  );
  const mailDegradedLog = degradedQuotaRes.systemLogs.find(
    (l) => l.service === "EMAIL",
  );
  assert.equal(
    dbDegradedLog?.message.includes("PostgreSQL storage near limit"),
    true,
  );
  assert.equal(
    mailDegradedLog?.message.includes("Low daily quota (4 of 300 remaining)"),
    true,
  );
});

test("Source & Controller guards: routes, Cache-Control, single PG query, no-hostname, no-any, and cleanup invalidation", async () => {
  invalidateSystemDiagnosticsCache();
  const cachedSnap = await getSystemDiagnosticsService(false, createHealthyDeps());
  appCache.set(DIAGNOSTICS_CACHE_KEY, cachedSnap, 15);

  const res = createMockRes();
  await new Promise<void>((resolve, reject) => {
    const origJson = res.json.bind(res);
    res.json = (payload: unknown) => {
      origJson(payload);
      resolve();
      return res;
    };
    getSystemDiagnostics(
      { query: { refresh: false } } as unknown as Request,
      res as unknown as Response,
      (err?: unknown) => {
        if (err) reject(err);
      },
    );
  });
  invalidateSystemDiagnosticsCache();

  assert.equal(res.statusCode, 200);
  assert.equal(res.headers["Cache-Control"], "private, no-store");

  const routesSrc = readApiFile("src/modules/admin/admin.routes.ts");
  assert.match(
    routesSrc,
    /router\.get\(\s*"\/system-diagnostics",\s*requireAuth,\s*requireAdmin,\s*adminDiagnosticsLimiter,\s*validateRequest\(adminSystemDiagnosticsQuerySchema\),\s*getSystemDiagnostics/,
  );

  const controllerSrc = readApiFile("src/modules/admin/admin.controller.ts");
  assert.match(
    controllerSrc,
    /getSystemDiagnostics[\s\S]*res\.setHeader\("Cache-Control",\s*"private, no-store"\)/,
  );

  const serviceSrc = readApiFile(
    "src/modules/admin/system-diagnostics.service.ts",
  );
  assert.equal(serviceSrc.includes("cloudinary.config("), false);
  assert.equal(serviceSrc.includes("cloudinary.api.usage({"), true);
  assert.equal(serviceSrc.includes("os.hostname("), false);
  assert.equal(/\bany\b/.test(serviceSrc), false);
  assert.equal(serviceSrc.includes("table_type = 'BASE TABLE'"), true);
  assert.equal(serviceSrc.includes("maskEmail"), true);
  assert.equal(serviceSrc.includes("appCache"), true);

  const domainSrc = readApiFile(
    "src/modules/admin/system-diagnostics.domain.ts",
  );
  assert.equal(/\bany\b/.test(domainSrc), false);

  const cleanupSrc = readApiFile("src/services/cleanup.service.ts");
  assert.equal(cleanupSrc.includes("invalidateSystemDiagnosticsCache()"), true);
});
