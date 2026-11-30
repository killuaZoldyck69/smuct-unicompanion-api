import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import type { AddressInfo } from "node:net";

process.env.DATABASE_URL ??= "postgresql://user:pass@localhost:5432/testdb";
process.env.DIRECT_URL ??= "postgresql://user:pass@localhost:5432/testdb";
process.env.BETTER_AUTH_SECRET ??= "test-secret-minimum-32-characters-long";
process.env.BETTER_AUTH_URL ??= "http://localhost:5000";
process.env.FRONTEND_URL ??= "http://localhost:8081";
process.env.BREVO_API_KEY ??= "test-brevo-key";
process.env.EMAIL_FROM ??= "no-reply@example.com";
process.env.NODE_ENV ??= "test";

const {
  parseEnv,
  parseAllowedOrigins,
  isOriginAllowed,
} = await import("../src/config/env");
const { formatErrorResponse } = await import(
  "../src/middleware/globalErrorHandler"
);
const { default: app } = await import("../src/app");

async function withTestServer<T>(
  fn: (baseUrl: string) => Promise<T>,
): Promise<T> {
  const server = await new Promise<import("node:http").Server>((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  try {
    const { port } = server.address() as AddressInfo;
    return await fn(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });
  }
}

test("B1-2: parseAllowedOrigins normalizes http(s) origins, deduplicates, and preserves custom scheme", () => {
  const origins = parseAllowedOrigins(
    "https://portal.smuct.edu.bd/",
    "https://portal.smuct.edu.bd/app, exp://127.0.0.1:8081 , http://localhost:8081/",
  );

  assert.deepEqual(origins, [
    "smuct-unicompanion://",
    "https://portal.smuct.edu.bd",
    "exp://127.0.0.1:8081",
    "http://localhost:8081",
  ]);

  assert.equal(isOriginAllowed(undefined, origins), true);
  assert.equal(isOriginAllowed("smuct-unicompanion://", origins), true);
  assert.equal(isOriginAllowed("https://portal.smuct.edu.bd", origins), true);
  assert.equal(isOriginAllowed("https://portal.smuct.edu.bd/", origins), true);
  assert.equal(isOriginAllowed("https://evil.example.com", origins), false);
  assert.equal(isOriginAllowed("http://not valid", origins), false);
});

test("B1-5: parseEnv validates PORT bounds, normalizes empty optional strings, and checks redirect URI", () => {
  const baseEnv: NodeJS.ProcessEnv = {
    DATABASE_URL: "postgresql://user:pass@localhost:5432/testdb",
    DIRECT_URL: "postgresql://user:pass@localhost:5432/testdb",
    BETTER_AUTH_SECRET: "test-secret-minimum-32-characters-long",
    BETTER_AUTH_URL: "http://localhost:5000",
    FRONTEND_URL: "http://localhost:8081",
    BREVO_API_KEY: "test-brevo-key",
    EMAIL_FROM: "no-reply@example.com",
    NODE_ENV: "production",
    PORT: "",
    CRON_SECRET: "",
    GOOGLE_DRIVE_REDIRECT_URI: "  ",
    EXPO_ACCESS_TOKEN: "",
    POSTGRES_MAX_STORAGE_MB: "512",
    SERVER_MAX_RAM_MB: "512",
  };

  const parsed = parseEnv(baseEnv);
  assert.equal(parsed.PORT, 5000);
  assert.equal(parsed.CRON_SECRET, undefined);
  assert.equal(parsed.GOOGLE_DRIVE_REDIRECT_URI, "");
  assert.equal(parsed.EXPO_ACCESS_TOKEN, undefined);
  assert.equal(parsed.POSTGRES_MAX_STORAGE_MB, 512);
  assert.equal(parsed.SERVER_MAX_RAM_MB, 512);

  assert.throws(() => parseEnv({ ...baseEnv, PORT: "70000" }));
  assert.throws(() => parseEnv({ ...baseEnv, CRON_SECRET: "too-short" }));
  assert.throws(() =>
    parseEnv({ ...baseEnv, GOOGLE_DRIVE_REDIRECT_URI: "not-a-url" }),
  );
});

test("B1-4: formatErrorResponse maps entity.parse.failed to 400 without leaking parser internals", () => {
  const payload = formatErrorResponse(
    {
      type: "entity.parse.failed",
      statusCode: 400,
      message: "Unexpected token b in JSON at position 1",
    },
    { method: "POST", originalUrl: "/api/test" },
    "production",
  );

  assert.equal(payload.statusCode, 400);
  assert.equal(payload.body.success, false);
  assert.equal(payload.body.message, "Malformed JSON request body.");
});

test("B1-1/B1-2/B1-4/B1-6: Express entry point enforces Helmet headers, clean CORS, no-store health, JSON 404, and JSON 400", async () => {
  await withTestServer(async (baseUrl) => {
    const healthRes = await fetch(`${baseUrl}/health`, {
      headers: { Origin: "smuct-unicompanion://" },
    });
    assert.equal(healthRes.status, 200);
    assert.equal(healthRes.headers.get("x-powered-by"), null);
    assert.equal(healthRes.headers.get("x-content-type-options"), "nosniff");
    assert.equal(healthRes.headers.get("x-frame-options"), "DENY");
    assert.equal(healthRes.headers.get("referrer-policy"), "no-referrer");
    assert.equal(healthRes.headers.get("cache-control"), "no-store");
    assert.equal(
      healthRes.headers.get("access-control-allow-origin"),
      "smuct-unicompanion://",
    );
    assert.ok(
      (healthRes.headers.get("access-control-expose-headers") ?? "")
        .toLowerCase()
        .includes("set-auth-token"),
    );

    const untrustedCorsRes = await fetch(`${baseUrl}/health`, {
      headers: { Origin: "https://untrusted.example.com" },
    });
    assert.equal(untrustedCorsRes.status, 200);
    assert.equal(
      untrustedCorsRes.headers.get("access-control-allow-origin"),
      null,
    );

    const notFoundRes = await fetch(`${baseUrl}/api/nonexistent-route-check`);
    assert.equal(notFoundRes.status, 404);
    const notFoundBody = (await notFoundRes.json()) as {
      success: boolean;
      message: string;
    };
    assert.equal(notFoundBody.success, false);
    assert.equal(notFoundBody.message, "Route not found.");

    const malformedRes = await fetch(`${baseUrl}/api/nonexistent-route-check`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{bad-json",
    });
    assert.equal(malformedRes.status, 400);
    const malformedBody = (await malformedRes.json()) as {
      success: boolean;
      message: string;
    };
    assert.equal(malformedBody.success, false);
    assert.equal(malformedBody.message, "Malformed JSON request body.");
  });
});

test("B1-3/B1-5/B1-6: server lifecycle hardening, prisma envConfig usage, and .env.example hygiene hold", () => {
  const apiRoot = path.resolve(import.meta.dirname, "..");
  const serverSrc = fs.readFileSync(path.join(apiRoot, "src/server.ts"), "utf8");
  const prismaSrc = fs.readFileSync(
    path.join(apiRoot, "src/lib/prisma.ts"),
    "utf8",
  );
  const pkgJson = JSON.parse(
    fs.readFileSync(path.join(apiRoot, "package.json"), "utf8"),
  ) as { dependencies: Record<string, string> };
  const envExample = fs.readFileSync(path.join(apiRoot, ".env.example"), "utf8");

  assert.equal(serverSrc.includes("keepAliveTimeout"), true);
  assert.equal(serverSrc.includes("headersTimeout"), true);
  assert.equal(serverSrc.includes("closeIdleConnections"), true);
  assert.equal(serverSrc.includes("unhandledRejection"), true);
  assert.equal(serverSrc.includes("uncaughtException"), true);
  assert.equal(serverSrc.includes("isShuttingDown"), true);

  assert.equal(prismaSrc.includes("envConfig.DATABASE_URL"), true);
  assert.equal(prismaSrc.includes("connectionTimeoutMillis"), true);

  assert.equal("helmet" in pkgJson.dependencies, true);
  assert.equal("express-rate-limit" in pkgJson.dependencies, false);

  assert.equal(envExample.includes("SMTP_"), false);
  assert.equal(envExample.includes("CLOUDINARY_CLOUD_NAME"), true);
  assert.equal(envExample.includes("CRON_SECRET"), true);
  assert.equal(envExample.includes("EXPO_ACCESS_TOKEN"), true);
});
