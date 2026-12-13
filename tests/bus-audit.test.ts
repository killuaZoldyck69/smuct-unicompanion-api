import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

process.env.DATABASE_URL ??= "postgresql://user:pass@localhost:5432/testdb";
process.env.DIRECT_URL ??= "postgresql://user:pass@localhost:5432/testdb";
process.env.BETTER_AUTH_SECRET ??= "test-secret-minimum-32-characters-long";
process.env.BETTER_AUTH_URL ??= "http://localhost:5000";
process.env.FRONTEND_URL ??= "http://localhost:8081";
process.env.BREVO_API_KEY ??= "test-brevo-key";
process.env.EMAIL_FROM ??= "no-reply@example.com";
process.env.NODE_ENV ??= "test";

import {
  BUS_LIMITS,
  DEFAULT_BUS_OPERATING_DAYS,
  inferDirectionFromRoute,
  normalizeDriverPhone,
  normalizeOperatingDays,
  normalizeStopsList,
  parseAndNormalizeDepartureTime,
  resolveBusListCacheKey,
} from "../src/modules/bus/bus.domain";
import {
  busIdParamSchema,
  createBusSchema,
  getBusRoutesQuerySchema,
  updateBusSchema,
} from "../src/modules/bus/bus.schema";
import { busReadLimiter, busWriteLimiter } from "../src/modules/bus/bus.routes";
import * as busService from "../src/modules/bus/bus.service";
import { appCache } from "../src/lib/cache";

const VALID_UUID = "11111111-1111-4111-8111-111111111111";

function readApiFile(relPath: string): string {
  return fs.readFileSync(path.resolve(process.cwd(), relPath), "utf8");
}

test("Bus domain helpers normalize time, stops, operating days, phone, direction, and cache keys", () => {
  assert.deepEqual(parseAndNormalizeDepartureTime("7:00\u202Fam"), {
    formatted: "07:00 AM",
    minutes: 420,
  });
  assert.deepEqual(parseAndNormalizeDepartureTime("16:35"), {
    formatted: "04:35 PM",
    minutes: 16 * 60 + 35,
  });
  assert.deepEqual(parseAndNormalizeDepartureTime("12:00 am"), {
    formatted: "12:00 AM",
    minutes: 0,
  });
  assert.deepEqual(parseAndNormalizeDepartureTime("12:15 pm"), {
    formatted: "12:15 PM",
    minutes: 12 * 60 + 15,
  });
  assert.equal(parseAndNormalizeDepartureTime("25:00"), null);
  assert.equal(parseAndNormalizeDepartureTime("00:30 AM"), null);
  assert.equal(parseAndNormalizeDepartureTime("morning"), null);

  assert.deepEqual(
    normalizeStopsList(["  Kuril  ", "kuril", "Airport", "  ", "Uttara   Sector 3"]),
    ["Kuril", "Airport", "Uttara Sector 3"],
  );

  assert.deepEqual(
    normalizeOperatingDays(["thu", "SUN", "mon", "THU", "INVALID"]),
    ["SUN", "MON", "THU"],
  );

  assert.deepEqual(normalizeDriverPhone("01712-345 678"), {
    valid: true,
    value: "+8801712345678",
  });
  assert.deepEqual(normalizeDriverPhone("8801812345678"), {
    valid: true,
    value: "+8801812345678",
  });
  assert.deepEqual(normalizeDriverPhone("   "), {
    valid: true,
    value: null,
  });
  assert.equal(normalizeDriverPhone("12345").valid, false);

  assert.equal(inferDirectionFromRoute("Campus to Azimpur"), "FROM_CAMPUS");
  assert.equal(inferDirectionFromRoute("Mirpur 10 (From Campus)"), "FROM_CAMPUS");
  assert.equal(inferDirectionFromRoute("Uttara to Campus"), "TO_CAMPUS");

  assert.equal(
    resolveBusListCacheKey({ includeInactive: false, direction: "TO_CAMPUS" }),
    "bus:list:active:TO_CAMPUS",
  );
  assert.equal(
    resolveBusListCacheKey({ includeInactive: true }),
    "bus:list:all:ALL",
  );
});

test("Bus Zod schemas enforce strict UUIDs, bounds, time/phone rules, and non-empty updates", () => {
  assert.equal(
    busIdParamSchema.safeParse({ params: { id: VALID_UUID } }).success,
    true,
  );
  assert.equal(
    busIdParamSchema.safeParse({ params: { id: "not-a-uuid" } }).success,
    false,
  );

  assert.equal(
    getBusRoutesQuerySchema.safeParse({
      query: { direction: "TO_CAMPUS", includeInactive: "true" },
    }).success,
    true,
  );
  assert.equal(
    getBusRoutesQuerySchema.safeParse({
      query: { direction: "INVALID" },
    }).success,
    false,
  );

  const validCreate = createBusSchema.safeParse({
    body: {
      route: "  Uttara to Campus  ",
      departureTime: "7:30 am",
      stops: ["Abdullahpur", "Airport", "Campus"],
      driverPhone: "01712345678",
    },
  });
  assert.equal(validCreate.success, true);
  if (validCreate.success) {
    assert.equal(validCreate.data.body.route, "Uttara to Campus");
    assert.equal(validCreate.data.body.busNumber, "N/A");
    assert.equal(validCreate.data.body.departureTime, "07:30 AM");
    assert.equal(validCreate.data.body.driverPhone, "+8801712345678");
    assert.deepEqual(
      validCreate.data.body.operatingDays,
      DEFAULT_BUS_OPERATING_DAYS,
    );
    assert.equal(validCreate.data.body.isActive, true);
  }

  assert.equal(
    createBusSchema.safeParse({
      body: {
        route: "   ",
        departureTime: "07:30 AM",
        stops: ["Stop A"],
      },
    }).success,
    false,
  );
  assert.equal(
    createBusSchema.safeParse({
      body: {
        route: "Route A",
        departureTime: "invalid",
        stops: ["Stop A"],
      },
    }).success,
    false,
  );
  assert.equal(
    createBusSchema.safeParse({
      body: {
        route: "Route A",
        departureTime: "07:30 AM",
        stops: [],
      },
    }).success,
    false,
  );
  assert.equal(
    createBusSchema.safeParse({
      body: {
        route: "Route A",
        departureTime: "07:30 AM",
        stops: ["Stop A"],
        driverPhone: "999",
      },
    }).success,
    false,
  );

  assert.equal(
    updateBusSchema.safeParse({
      params: { id: VALID_UUID },
      body: {},
    }).success,
    false,
  );
  assert.equal(
    updateBusSchema.safeParse({
      params: { id: VALID_UUID },
      body: { isActive: false, notes: "Exam week schedule" },
    }).success,
    true,
  );
});

test("Bus NAT-safe per-user rate limiters isolate distinct users behind shared campus IP", async () => {
  const makeReq = (userId: string) =>
    ({
      ip: "203.0.113.45",
      user: { id: userId },
      headers: {},
      app: { get: () => false },
    }) as any;

  for (const [limiter, maxLimit, prefix] of [
    [busReadLimiter, 120, "nat-bus-read"],
    [busWriteLimiter, 30, "nat-bus-write"],
  ] as const) {
    let blockedStatus = 0;
    for (let i = 0; i <= maxLimit; i += 1) {
      await new Promise<void>((resolve) => {
        const res = {
          setHeader: () => res,
          status: (code: number) => {
            blockedStatus = code;
            return res;
          },
          json: () => {
            resolve();
            return res;
          },
        } as any;
        (limiter as any)(makeReq(`${prefix}-user-1`), res, () => resolve());
      });
    }
    assert.equal(blockedStatus, 429);

    let secondUserAllowed = false;
    await new Promise<void>((resolve) => {
      const res = {
        setHeader: () => res,
        status: () => res,
        json: () => {
          resolve();
          return res;
        },
      } as any;
      (limiter as any)(makeReq(`${prefix}-user-2`), res, () => {
        secondUserAllowed = true;
        resolve();
      });
    });
    assert.equal(secondUserAllowed, true);
  }
});

test("Bus service enforces non-admin active-only visibility, caching, and source guards", async () => {
  appCache.delPattern(/^bus:/);

  const routesSrc = readApiFile("src/modules/bus/bus.routes.ts");
  assert.match(routesSrc, /requireAuth/);
  assert.match(routesSrc, /requireAdmin/);
  assert.match(routesSrc, /busReadLimiter/);
  assert.match(routesSrc, /busWriteLimiter/);
  assert.match(routesSrc, /createUserKeyGenerator\("bus-read"\)/);
  assert.match(routesSrc, /createUserKeyGenerator\("bus-write"\)/);
  assert.match(routesSrc, /validateRequest\(getBusRoutesQuerySchema\)/);
  assert.match(routesSrc, /validateRequest\(busIdParamSchema\)/);
  assert.match(routesSrc, /validateRequest\(createBusSchema\)/);
  assert.match(routesSrc, /validateRequest\(updateBusSchema\)/);
  assert.match(routesSrc, /router\.patch\(/);

  const controllerSrc = readApiFile("src/modules/bus/bus.controller.ts");
  assert.match(controllerSrc, /"private, no-cache"/);
  assert.match(controllerSrc, /"no-store"/);

  const repoSrc = readApiFile("src/modules/bus/bus.repository.ts");
  assert.match(repoSrc, /busScheduleSelect/);
  assert.match(repoSrc, /departureMinutes:\s*"asc"/);
  assert.equal(/\breturn await\b/.test(repoSrc), false);
  assert.equal(/\bas any\b/.test(repoSrc), false);

  const serviceSrc = readApiFile("src/modules/bus/bus.service.ts");
  assert.match(serviceSrc, /appCache\.getOrSet/);
  assert.match(serviceSrc, /appCache\.delPattern\(\/\^bus:\/\)/);
  assert.match(serviceSrc, /"P2025"/);
  assert.equal(/\breturn await\b/.test(serviceSrc), false);
  assert.equal(/\bas any\b/.test(serviceSrc), false);
  assert.equal(BUS_LIMITS.maxRoutesList, 100);
  assert.equal(typeof busService.updateBusRouteService, "function");
});
