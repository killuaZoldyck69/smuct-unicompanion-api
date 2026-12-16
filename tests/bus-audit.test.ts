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

import { Prisma } from "../generated/prisma/client";
import { BUS_DIRECTION_VALUES } from "../src/constants/enums";
import {
  BUS_LIMITS,
  DEFAULT_BUS_OPERATING_DAYS,
  collapseBusSingleLineText,
  inferDirectionFromRoute,
  normalizeDriverPhone,
  normalizeOperatingDays,
  normalizeStopsList,
  parseAndNormalizeDepartureTime,
  resolveBusListCacheKey,
  sanitizeBusMultilineText,
} from "../src/modules/bus/bus.domain";
import {
  busIdParamSchema,
  createBusSchema,
  getBusRoutesQuerySchema,
  updateBusSchema,
} from "../src/modules/bus/bus.schema";
import {
  busReadLimiter,
  busWriteLimiter,
  setBusNoStoreHeaders,
} from "../src/modules/bus/bus.routes";
import * as busService from "../src/modules/bus/bus.service";
import { appCache } from "../src/lib/cache";
import { prisma } from "../src/lib/prisma";
import { AppError } from "../src/utils/AppError";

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
  assert.equal(inferDirectionFromRoute("Campus\n\nto  Azimpur"), "FROM_CAMPUS");
  assert.equal(inferDirectionFromRoute("Mirpur 10 (From Campus)"), "FROM_CAMPUS");
  assert.equal(inferDirectionFromRoute("Uttara to Campus"), "TO_CAMPUS");
  assert.equal(
    collapseBusSingleLineText("  Route\n\tA\u0000  Express "),
    "Route A Express",
  );
  assert.equal(
    sanitizeBusMultilineText("  Line 1\r\nLine\u0007 2  "),
    "Line 1\nLine 2",
  );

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
  assert.equal(
    getBusRoutesQuerySchema.safeParse({
      query: { direction: ["TO_CAMPUS", "FROM_CAMPUS"] },
    }).success,
    false,
  );
  assert.equal(
    getBusRoutesQuerySchema.safeParse({
      query: { includeInactive: ["true", "false"] },
    }).success,
    false,
  );

  const validCreate = createBusSchema.safeParse({
    body: {
      route: "  Campus\n\nto  Azimpur\u0000  ",
      busNumber: "  SMUCT\n\t01 ",
      departureTime: "7:30 am",
      stops: ["Abdullahpur", "Airport", "Campus"],
      driverName: "  Md.\nKarim ",
      driverPhone: "01712345678",
      notes: "  First trip\r\nSecond\u0000 line  ",
    },
  });
  assert.equal(validCreate.success, true);
  if (validCreate.success) {
    assert.equal(validCreate.data.body.route, "Campus to Azimpur");
    assert.equal(validCreate.data.body.busNumber, "SMUCT 01");
    assert.equal(validCreate.data.body.departureTime, "07:30 AM");
    assert.equal(validCreate.data.body.driverName, "Md. Karim");
    assert.equal(validCreate.data.body.driverPhone, "+8801712345678");
    assert.equal(validCreate.data.body.notes, "First trip\nSecond line");
    assert.deepEqual(
      validCreate.data.body.operatingDays,
      DEFAULT_BUS_OPERATING_DAYS,
    );
    assert.equal(validCreate.data.body.isActive, true);
  }

  // Pre-transform array & string input bounds (API-16)
  assert.equal(
    createBusSchema.safeParse({
      body: {
        route: "Route A",
        departureTime: "07:30 AM",
        stops: Array.from({ length: 26 }, (_, idx) =>
          idx % 2 === 0 ? "Kuril" : "kuril",
        ),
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
        operatingDays: Array.from({ length: 8 }, () => "SUN"),
      },
    }).success,
    false,
  );
  assert.equal(
    createBusSchema.safeParse({
      body: {
        route: "Route A",
        departureTime: `${" ".repeat(15)}07:30 AM`,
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
        stops: ["Stop A"],
        driverPhone: `${"-".repeat(25)}01712345678`,
      },
    }).success,
    false,
  );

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
      body: { route: undefined, notes: undefined },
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

test("Bus service enforces non-admin active-only visibility, caching, fleet cap, headers, and P2025 404s at runtime", async () => {
  appCache.delPattern(/^bus:/);

  // Router no-store header middleware (API-21)
  const headers: Record<string, string> = {};
  let nextCalled = false;
  setBusNoStoreHeaders(
    {} as any,
    {
      setHeader: (name: string, value: string) => {
        headers[name] = value;
      },
    } as any,
    () => {
      nextCalled = true;
    },
  );
  assert.equal(headers["Cache-Control"], "private, no-store");
  assert.equal(nextCalled, true);

  const routesSrc = readApiFile("src/modules/bus/bus.routes.ts");
  assert.match(routesSrc, /requireAuth/);
  assert.match(routesSrc, /requireAdmin/);
  assert.match(routesSrc, /setBusNoStoreHeaders/);
  assert.match(routesSrc, /"private, no-store"/);
  assert.match(routesSrc, /busReadLimiter/);
  assert.match(routesSrc, /busWriteLimiter/);
  assert.match(routesSrc, /createUserKeyGenerator\("bus-read"\)/);
  assert.match(routesSrc, /createUserKeyGenerator\("bus-write"\)/);
  assert.match(routesSrc, /validateRequest\(getBusRoutesQuerySchema\)/);
  assert.match(routesSrc, /validateRequest\(busIdParamSchema\)/);
  assert.match(routesSrc, /validateRequest\(createBusSchema\)/);
  assert.match(routesSrc, /validateRequest\(updateBusSchema\)/);
  assert.match(routesSrc, /router\.patch\(/);

  const schemaSrc = readApiFile("src/modules/bus/bus.schema.ts");
  assert.match(schemaSrc, /BUS_DIRECTION_VALUES/);
  assert.equal(BUS_DIRECTION_VALUES.includes("TO_CAMPUS"), true);

  const repoSrc = readApiFile("src/modules/bus/bus.repository.ts");
  assert.match(repoSrc, /busScheduleSelect/);
  assert.match(repoSrc, /createBusRouteWithinLimit/);
  assert.match(repoSrc, /pg_advisory_xact_lock/);
  assert.match(repoSrc, /departureMinutes:\s*"asc"/);
  assert.equal(/\breturn await\b/.test(repoSrc), false);
  assert.equal(/\bas any\b/.test(repoSrc), false);

  const serviceSrc = readApiFile("src/modules/bus/bus.service.ts");
  assert.match(serviceSrc, /appCache\.getOrSet/);
  assert.match(serviceSrc, /appCache\.delPattern\(\/\^bus:\/\)/);
  assert.match(serviceSrc, /Object\.freeze/);
  assert.match(serviceSrc, /"P2025"/);
  assert.equal(/\breturn await\b/.test(serviceSrc), false);
  assert.equal(/\bas any\b/.test(serviceSrc), false);
  assert.equal(BUS_LIMITS.maxRoutesList, 100);

  const makeRow = (overrides: Record<string, unknown> = {}) => ({
    id: VALID_UUID,
    route: "Uttara to Campus",
    direction: "TO_CAMPUS",
    busNumber: "SMUCT-01",
    departureTime: "07:30 AM",
    departureMinutes: 450,
    stops: ["Abdullahpur", "Campus"],
    operatingDays: ["SUN", "MON", "TUE", "WED", "THU"],
    driverName: "Driver A",
    driverPhone: "+8801712345678",
    notes: null,
    isActive: true,
    createdAt: new Date("2026-12-14T00:00:00.000Z"),
    updatedAt: new Date("2026-12-14T00:00:00.000Z"),
    ...overrides,
  });

  const prismaClientMock = prisma as unknown as {
    $transaction: typeof prisma.$transaction;
  };
  const origTransaction = prismaClientMock.$transaction;

  const busDelegate = prisma.busSchedule as unknown as {
    findMany: typeof prisma.busSchedule.findMany;
    findUnique: typeof prisma.busSchedule.findUnique;
    count: typeof prisma.busSchedule.count;
    create: typeof prisma.busSchedule.create;
    update: typeof prisma.busSchedule.update;
    delete: typeof prisma.busSchedule.delete;
  };
  const origFindMany = busDelegate.findMany;
  const origFindUnique = busDelegate.findUnique;
  const origCount = busDelegate.count;
  const origCreate = busDelegate.create;
  const origUpdate = busDelegate.update;
  const origDelete = busDelegate.delete;

  const txOperations: string[] = [];

  try {
    prismaClientMock.$transaction = (async (
      fn: (tx: unknown) => Promise<unknown>,
    ) => {
      const tx = {
        $executeRaw: async (strings: TemplateStringsArray) => {
          txOperations.push(strings.join("?"));
          return 1;
        },
        busSchedule: {
          count: async (...args: Parameters<typeof busDelegate.count>) => {
            txOperations.push("count");
            return busDelegate.count(...args);
          },
          create: async (...args: Parameters<typeof busDelegate.create>) => {
            txOperations.push("create");
            return busDelegate.create(...args);
          },
        },
      };
      return fn(tx);
    }) as unknown as typeof prisma.$transaction;

    const findManyArgs: Array<Record<string, unknown>> = [];
    busDelegate.findMany = (async (args: Record<string, unknown>) => {
      findManyArgs.push(args);
      const where = (args.where ?? {}) as { isActive?: boolean };
      return where.isActive === true
        ? [makeRow({ isActive: true })]
        : [makeRow({ isActive: true }), makeRow({ id: "22222222-2222-4222-8222-222222222222", isActive: false })];
    }) as unknown as typeof prisma.busSchedule.findMany;

    // 1. Student cannot read inactive routes even with includeInactive=true; cache keys stay isolated & frozen
    const studentList1 = await busService.getAllBusRoutesService(
      { includeInactive: true },
      "STUDENT",
    );
    const studentList2 = await busService.getAllBusRoutesService(
      { includeInactive: true },
      "STUDENT",
    );
    assert.equal(studentList1.length, 1);
    assert.equal(studentList2.length, 1);
    assert.equal(Object.isFrozen(studentList1), true);
    assert.equal(Object.isFrozen(studentList1[0]), true);
    assert.equal(Object.isFrozen(studentList1[0].stops), true);
    assert.equal(Object.isFrozen(studentList1[0].operatingDays), true);
    assert.equal(findManyArgs.length, 1);
    assert.deepEqual(findManyArgs[0].where, { isActive: true });
    assert.equal(findManyArgs[0].take, BUS_LIMITS.maxRoutesList);

    const adminList = await busService.getAllBusRoutesService(
      { includeInactive: true },
      "ADMIN",
    );
    assert.equal(adminList.length, 2);
    assert.equal(findManyArgs.length, 2);
    assert.deepEqual(findManyArgs[1].where, {});
    assert.ok(appCache.get("bus:list:active:ALL"));
    assert.ok(appCache.get("bus:list:all:ALL"));

    // 2. Detail view hides inactive routes from non-admins with 404 while allowing admins
    busDelegate.findUnique = (async () =>
      makeRow({ isActive: false })) as unknown as typeof prisma.busSchedule.findUnique;
    await assert.rejects(
      () => busService.getBusRouteByIdService(VALID_UUID, "STUDENT"),
      (err: unknown) => err instanceof AppError && err.statusCode === 404,
    );
    const adminDetail = await busService.getBusRouteByIdService(VALID_UUID, "ADMIN");
    assert.equal(adminDetail.isActive, false);

    busDelegate.findUnique = (async () => null) as unknown as typeof prisma.busSchedule.findUnique;
    await assert.rejects(
      () => busService.getBusRouteByIdService(VALID_UUID, "ADMIN"),
      (err: unknown) => err instanceof AppError && err.statusCode === 404,
    );

    // 3. Create acquires advisory lock inside $transaction and enforces fleet cap (409) without creating or flushing cache
    let createCalls = 0;
    txOperations.length = 0;
    busDelegate.count = (async () => 100) as typeof prisma.busSchedule.count;
    busDelegate.create = (async () => {
      createCalls++;
      return makeRow();
    }) as unknown as typeof prisma.busSchedule.create;
    await assert.rejects(
      () =>
        busService.createBusRouteService({
          route: "Campus to Azimpur",
          busNumber: "N/A",
          departureTime: "04:30 PM",
          stops: ["Campus", "Azimpur"],
          operatingDays: ["SUN", "MON"],
          driverName: undefined,
          driverPhone: undefined,
          notes: undefined,
          isActive: true,
        }),
      (err: unknown) => err instanceof AppError && err.statusCode === 409,
    );
    assert.equal(createCalls, 0);
    assert.equal(txOperations.length, 2);
    assert.match(txOperations[0], /pg_advisory_xact_lock/);
    assert.equal(txOperations[1], "count");
    assert.ok(appCache.get("bus:list:active:ALL"));

    // 4. Successful create locks -> counts -> inserts, infers FROM_CAMPUS, stores departureMinutes, and invalidates cache
    let capturedCreateData: Record<string, unknown> | undefined;
    txOperations.length = 0;
    busDelegate.count = (async () => 2) as typeof prisma.busSchedule.count;
    busDelegate.create = (async (args: { data: Record<string, unknown> }) => {
      capturedCreateData = args.data;
      return makeRow({
        route: "Campus to Azimpur",
        direction: "FROM_CAMPUS",
        departureTime: "04:30 PM",
        departureMinutes: 16 * 60 + 30,
      });
    }) as unknown as typeof prisma.busSchedule.create;
    const created = await busService.createBusRouteService({
      route: "Campus to Azimpur",
      busNumber: "N/A",
      departureTime: "04:30 PM",
      stops: ["Campus", "Azimpur"],
      operatingDays: ["SUN", "MON"],
      driverName: undefined,
      driverPhone: undefined,
      notes: undefined,
      isActive: true,
    });
    assert.equal(created.direction, "FROM_CAMPUS");
    assert.equal(capturedCreateData?.direction, "FROM_CAMPUS");
    assert.equal(capturedCreateData?.departureMinutes, 16 * 60 + 30);
    assert.equal(txOperations.length, 3);
    assert.match(txOperations[0], /pg_advisory_xact_lock/);
    assert.equal(txOperations[1], "count");
    assert.equal(txOperations[2], "create");
    assert.equal(appCache.get("bus:list:active:ALL"), undefined);

    // 5. Update & Delete map P2025 -> 404 without flushing cache, and invalidate on success
    appCache.set("bus:list:active:ALL", [makeRow()], 120);
    const p2025 = new Prisma.PrismaClientKnownRequestError("Record not found", {
      code: "P2025",
      clientVersion: "7.8.0",
    });
    busDelegate.update = (async () => {
      throw p2025;
    }) as unknown as typeof prisma.busSchedule.update;
    await assert.rejects(
      () => busService.updateBusRouteService(VALID_UUID, { isActive: false }),
      (err: unknown) => err instanceof AppError && err.statusCode === 404,
    );
    assert.ok(appCache.get("bus:list:active:ALL"));

    let capturedUpdateData: Record<string, unknown> | undefined;
    busDelegate.update = (async (args: { data: Record<string, unknown> }) => {
      capturedUpdateData = args.data;
      return makeRow({ departureTime: "05:15 PM", departureMinutes: 17 * 60 + 15 });
    }) as unknown as typeof prisma.busSchedule.update;
    await busService.updateBusRouteService(VALID_UUID, {
      departureTime: "05:15 PM",
    });
    assert.equal(capturedUpdateData?.departureTime, "05:15 PM");
    assert.equal(capturedUpdateData?.departureMinutes, 17 * 60 + 15);
    assert.equal(appCache.get("bus:list:active:ALL"), undefined);

    appCache.set("bus:list:active:ALL", [makeRow()], 120);
    busDelegate.delete = (async () => {
      throw p2025;
    }) as unknown as typeof prisma.busSchedule.delete;
    await assert.rejects(
      () => busService.deleteBusRouteService(VALID_UUID),
      (err: unknown) => err instanceof AppError && err.statusCode === 404,
    );
    assert.ok(appCache.get("bus:list:active:ALL"));

    busDelegate.delete = (async () => makeRow()) as unknown as typeof prisma.busSchedule.delete;
    await busService.deleteBusRouteService(VALID_UUID);
    assert.equal(appCache.get("bus:list:active:ALL"), undefined);
  } finally {
    prismaClientMock.$transaction = origTransaction;
    busDelegate.findMany = origFindMany;
    busDelegate.findUnique = origFindUnique;
    busDelegate.count = origCount;
    busDelegate.create = origCreate;
    busDelegate.update = origUpdate;
    busDelegate.delete = origDelete;
    appCache.delPattern(/^bus:/);
  }
});
