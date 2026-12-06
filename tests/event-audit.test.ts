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
import { appCache } from "../src/lib/cache";
import { prisma } from "../src/lib/prisma";
import { AppError } from "../src/utils/AppError";
import {
  CACHED_EVENT_LIST_LIMITS,
  EVENT_CATEGORIES,
  EVENT_LIMITS,
  eventDetailCacheKey,
  getEventDhakaDayBounds,
  hasMaterialEventUpdate,
  isEventPastInDhaka,
  normalizeEventPagination,
  resolveEventListCacheKey,
  validateAndSanitizeEventDescription,
} from "../src/modules/event/event.domain";
import {
  createEventSchema,
  eventIdParamSchema,
  getEventsQuerySchema,
  updateEventSchema,
} from "../src/modules/event/event.schema";
import {
  eventInterestLimiter,
  eventReadLimiter,
  eventWriteLimiter,
} from "../src/modules/event/event.routes";
import { getEventById, getEvents } from "../src/modules/event/event.controller";
import {
  deleteCampusEventById,
  eventPublicSelect,
  findPaginatedCampusEventsShared,
  toggleEventInterested,
  updateCampusEvent,
} from "../src/modules/event/event.repository";
import {
  createEventService,
  deleteEventService,
  getAllEventsService,
  getEventByIdService,
  invalidateEventCaches,
  invalidateEventInterestCaches,
  sanitizeCreateEventPayload,
  sanitizeUpdateEventPayload,
  toggleEventInterestedService,
  updateEventService,
} from "../src/modules/event/event.service";
import {
  EVENT_REMINDER_MAX_LEAD_MINUTES,
  EVENT_REMINDER_MIN_LEAD_MINUTES,
  MAX_TRACKED_EVENT_REMINDERS,
  computeEventReminderWindow,
  formatEventReminderBody,
  isEventReminderDispatched,
  markEventReminderDispatched,
  resetDispatchedEventReminderCache,
} from "../src/services/academic-reminder.service";

const VALID_UUID = "11111111-1111-4111-8111-111111111111";
const VALID_UUID_2 = "22222222-2222-4222-8222-222222222222";
const VALID_USER_ID = "33333333-3333-4333-8333-333333333333";

function readApiFile(relPath: string): string {
  return fs.readFileSync(path.resolve(process.cwd(), relPath), "utf8");
}

function createMockRes() {
  const res: Record<string, unknown> & {
    statusCode: number;
    headers: Record<string, string | number>;
    body: unknown;
    setHeader: (k: string, v: string | number) => void;
    status: (code: number) => unknown;
    json: (payload: unknown) => unknown;
  } = {
    statusCode: 200,
    headers: {},
    body: undefined,
    setHeader(k: string, v: string | number) {
      this.headers[k] = v;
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

function makeSampleEventRow(overrides: Record<string, unknown> = {}) {
  const now = new Date("2026-12-07T06:00:00.000Z");
  return {
    id: VALID_UUID,
    title: "SMUCT Tech Fest",
    category: "TECH",
    description: "<p>Annual coding competition</p>",
    location: "Main Auditorium",
    organizer: "CSE Club",
    eventDate: new Date("2026-12-20T09:00:00.000Z"),
    createdAt: now,
    updatedAt: now,
    _count: { interested: 4 },
    ...overrides,
  };
}

test("API-15: Event HTML & plain-text sanitization strips executable payloads and empty markup", () => {
  const dirtyDesc =
    '<p style="text-align: center; color: red;">Welcome</p><script>alert(1)</script><iframe src="https://evil.test"></iframe><p onclick="evil()">Details</p>';
  const descRes = validateAndSanitizeEventDescription(dirtyDesc);
  assert.equal(descRes.error, undefined);
  assert.ok(descRes.cleanHtml);
  assert.ok(!descRes.cleanHtml.includes("<script"));
  assert.ok(!descRes.cleanHtml.includes("<iframe"));
  assert.ok(!descRes.cleanHtml.includes("onclick"));
  assert.ok(descRes.cleanHtml.includes('style="text-align: center"'));

  const blankRes = validateAndSanitizeEventDescription("<p><br></p><p>&nbsp;</p>");
  assert.equal(blankRes.error, undefined);
  assert.equal(blankRes.cleanHtml, null);

  const sanitizedCreate = sanitizeCreateEventPayload({
    title: "<b>AI</b> Workshop <script>x()</script>",
    category: "WORKSHOP",
    description: "<p>Hands-on</p>",
    location: "<i>Lab 204</i>",
    organizer: "<span>Robotics Club</span>",
    eventDate: new Date("2026-12-20T09:00:00.000Z"),
  });
  assert.equal(sanitizedCreate.title, "AI Workshop");
  assert.equal(sanitizedCreate.location, "Lab 204");
  assert.equal(sanitizedCreate.organizer, "Robotics Club");

  assert.throws(
    () =>
      sanitizeUpdateEventPayload({
        title: "<script>alert(1)</script>A",
      }),
    (err: unknown) => err instanceof AppError && err.statusCode === 400,
  );
});

test("E6: Asia/Dhaka day boundaries & past-event cutoff align to UTC+6 midnight", () => {
  // 2026-12-07 00:30 Asia/Dhaka == 2026-12-06 18:30Z
  const dhakaNow = new Date("2026-12-06T18:30:00.000Z");
  const bounds = getEventDhakaDayBounds(dhakaNow);

  assert.equal(bounds.dayKey, "2026-12-07");
  assert.equal(bounds.startOfToday.toISOString(), "2026-12-06T18:00:00.000Z");
  assert.equal(bounds.endOfToday.toISOString(), "2026-12-07T17:59:59.999Z");

  // 2026-12-06 23:59 Asia/Dhaka == 2026-12-06 17:59Z -> past on Dec 7 BDT
  assert.equal(isEventPastInDhaka(new Date("2026-12-06T17:59:00.000Z"), dhakaNow), true);
  // 2026-12-07 00:00 Asia/Dhaka == 2026-12-06 18:00Z -> today, NOT past
  assert.equal(isEventPastInDhaka(new Date("2026-12-06T18:00:00.000Z"), dhakaNow), false);
});

test("API-16: Event Zod schemas enforce UUIDs, categories, bounds, sortOrder defaults, and date rejection", () => {
  assert.equal(eventIdParamSchema.safeParse({ params: { id: "not-a-uuid" } }).success, false);
  assert.equal(eventIdParamSchema.safeParse({ params: { id: VALID_UUID } }).success, true);

  for (const cat of EVENT_CATEGORIES) {
    const res = createEventSchema.safeParse({
      body: {
        title: "Valid Event",
        category: cat.toLowerCase(),
        location: "Main Hall",
        eventDate: "2026-12-20T10:00:00.000Z",
      },
    });
    assert.equal(res.success, true);
    if (res.success) {
      assert.equal(res.data.body.category, cat);
    }
  }

  assert.equal(
    updateEventSchema.safeParse({ params: { id: VALID_UUID }, body: {} }).success,
    false,
  );
  assert.equal(
    updateEventSchema.safeParse({
      params: { id: VALID_UUID },
      body: { eventDate: "invalid-date" },
    }).success,
    false,
  );
  assert.equal(
    updateEventSchema.safeParse({
      params: { id: VALID_UUID },
      body: { description: null, organizer: null },
    }).success,
    true,
  );

  const pastQuery = getEventsQuerySchema.safeParse({ query: { tab: "past" } });
  assert.equal(pastQuery.success, true);
  if (pastQuery.success) {
    assert.equal(pastQuery.data.query.sortOrder, undefined);
    assert.equal(normalizeEventPagination(pastQuery.data.query).sortOrder, "desc");
  }

  assert.equal(
    getEventsQuerySchema.safeParse({ query: { page: String(EVENT_LIMITS.maxPage + 1) } }).success,
    false,
  );
  assert.equal(
    getEventsQuerySchema.safeParse({ query: { search: "a".repeat(EVENT_LIMITS.searchMax + 1) } }).success,
    false,
  );
});

test("API-18: Shared cache keys exclude search/deep-pages/non-standard limits and invalidate cleanly", async () => {
  appCache.clear();

  for (const limit of CACHED_EVENT_LIST_LIMITS) {
    const key = resolveEventListCacheKey(
      normalizeEventPagination({ tab: "upcoming", page: 1, limit }),
      "2026-12-07",
    );
    assert.ok(key && key.includes("d=2026-12-07"));
  }

  assert.equal(
    resolveEventListCacheKey(
      normalizeEventPagination({ tab: "upcoming", page: 1, limit: 10, search: "ai" }),
      "2026-12-07",
    ),
    null,
  );
  assert.equal(
    resolveEventListCacheKey(
      normalizeEventPagination({ tab: "upcoming", page: 11, limit: 10 }),
      "2026-12-07",
    ),
    null,
  );
  assert.equal(
    resolveEventListCacheKey(
      normalizeEventPagination({ tab: "upcoming", page: 1, limit: 7 }),
      "2026-12-07",
    ),
    null,
  );
  assert.equal(
    resolveEventListCacheKey(
      normalizeEventPagination({ tab: "past", page: 1, limit: 10 }),
      "2026-12-07",
    ),
    "events:list:d=2026-12-07:t=past:c=ALL:p=1:l=10",
  );
  assert.equal(eventDetailCacheKey(VALID_UUID), `event:detail:${VALID_UUID}`);

  appCache.set("events:list:d=2026-12-07:t=upcoming:c=ALL:p=1:l=10", { ok: true }, 60);
  appCache.set(`event:detail:${VALID_UUID}`, { id: VALID_UUID }, 60);
  invalidateEventCaches();
  assert.equal(
    appCache.get("events:list:d=2026-12-07:t=upcoming:c=ALL:p=1:l=10"),
    undefined,
  );
  assert.equal(appCache.get(`event:detail:${VALID_UUID}`), undefined);
});

test("API-11: dispatchEventReminders window covers [+15m, +75m) and prunes expired dedupe entries", () => {
  resetDispatchedEventReminderCache();
  const now = new Date("2026-12-07T08:00:00.000Z");
  const { start, end } = computeEventReminderWindow(now);

  assert.equal(
    start.getTime() - now.getTime(),
    EVENT_REMINDER_MIN_LEAD_MINUTES * 60_000,
  );
  assert.equal(
    end.getTime() - now.getTime(),
    EVENT_REMINDER_MAX_LEAD_MINUTES * 60_000,
  );

  const eventDate = new Date("2026-12-07T09:00:00.000Z");
  assert.equal(isEventReminderDispatched(VALID_UUID, VALID_USER_ID, now), false);
  markEventReminderDispatched(VALID_UUID, VALID_USER_ID, eventDate, now);
  assert.equal(isEventReminderDispatched(VALID_UUID, VALID_USER_ID, now), true);

  const afterEvent = new Date("2026-12-07T09:01:00.000Z");
  assert.equal(isEventReminderDispatched(VALID_UUID, VALID_USER_ID, afterEvent), false);
  resetDispatchedEventReminderCache();
});

test("Q1 & API-5/API-18/E9/E10: Runtime service, controller, and repository behavior", async () => {
  appCache.clear();

  // Material update detection
  assert.equal(
    hasMaterialEventUpdate(
      { title: "A", location: "Hall", eventDate: new Date("2026-12-20T10:00:00.000Z") },
      { title: "A", location: "Hall", eventDate: new Date("2026-12-20T10:00:00.000Z") },
    ),
    false,
  );
  assert.equal(
    hasMaterialEventUpdate(
      { title: "A", location: "Hall", eventDate: new Date("2026-12-20T10:00:00.000Z") },
      { title: "A", location: "Auditorium", eventDate: new Date("2026-12-20T10:00:00.000Z") },
    ),
    true,
  );

  // EventPublicSelect omits idempotencyKey
  assert.equal("idempotencyKey" in eventPublicSelect, false);

  // Controller fail-closed 401 and Cache-Control headers
  await assert.rejects(
    () =>
      new Promise((resolve, reject) => {
        getEvents({ query: {}, user: undefined } as never, createMockRes() as never, (err?: unknown) =>
          err ? reject(err) : resolve(undefined),
        );
      }),
    (err: unknown) => err instanceof AppError && err.statusCode === 401,
  );

  const prismaEvents = prisma.campusEvent as unknown as Record<string, unknown>;
  const prismaInterest = prisma.eventInterested as unknown as Record<string, unknown>;
  const prismaUser = prisma.user as unknown as Record<string, unknown>;

  const origFindMany = prismaEvents.findMany;
  const origCount = prismaEvents.count;
  const origFindFirst = prismaEvents.findFirst;
  const origFindUnique = prismaEvents.findUnique;
  const origCreate = prismaEvents.create;
  const origUpdate = prismaEvents.update;
  const origDelete = prismaEvents.delete;
  const origIntFindMany = prismaInterest.findMany;
  const origIntDeleteMany = prismaInterest.deleteMany;
  const origIntCreate = prismaInterest.create;
  const origIntCount = prismaInterest.count;
  const origUserFindMany = prismaUser.findMany;

  let capturedNotificationUsersCalled = 0;

  try {
    // 1. Cross-user cache hit shares base payload and hydrates caller-specific isInterested
    let eventFindManyCalls = 0;
    prismaEvents.findMany = async () => {
      eventFindManyCalls += 1;
      return [makeSampleEventRow()];
    };
    prismaEvents.count = async () => 1;
    prismaEvents.findFirst = async () => makeSampleEventRow();
    prismaInterest.findMany = async (args: { where?: { userId?: string } }) =>
      args.where?.userId === VALID_USER_ID ? [{ eventId: VALID_UUID }] : [];

    const user1List = await getAllEventsService(
      { page: 1, limit: 10, tab: "upcoming", sortBy: "eventDate" },
      VALID_USER_ID,
    );
    const user2List = await getAllEventsService(
      { page: 1, limit: 10, tab: "upcoming", sortBy: "eventDate" },
      VALID_UUID_2,
    );
    assert.equal(eventFindManyCalls, 1);
    assert.equal(user1List.items[0]?.isInterested, true);
    assert.equal(user2List.items[0]?.isInterested, false);

    // Cache-Control header check on getEventById
    prismaEvents.findUnique = async () => makeSampleEventRow();
    const res = createMockRes();
    await new Promise<void>((resolve, reject) => {
      const origJson = res.json.bind(res);
      res.json = (payload: unknown) => {
        origJson(payload);
        resolve();
        return res;
      };
      getEventById(
        { params: { id: VALID_UUID }, user: { id: VALID_USER_ID } } as never,
        res as never,
        (err?: unknown) => (err ? reject(err) : resolve()),
      );
    });
    assert.equal(res.headers["Cache-Control"], "private, no-cache");

    // 2. Idempotency replay skips duplicate creation and skips notification fan-out
    prismaEvents.findUnique = async () => makeSampleEventRow();
    prismaEvents.create = async () => {
      throw new Error("Should not call create on idempotency replay");
    };
    prismaUser.findMany = async () => {
      capturedNotificationUsersCalled += 1;
      return [];
    };

    const replayed = await createEventService(
      {
        title: "SMUCT Tech Fest",
        category: "TECH",
        description: "<p>Annual coding competition</p>",
        location: "Main Auditorium",
        organizer: "CSE Club",
        eventDate: new Date("2026-12-20T09:00:00.000Z"),
        idempotencyKey: "evt_replay_12345",
      },
      VALID_USER_ID,
    );
    assert.equal(replayed.id, VALID_UUID);
    assert.equal(capturedNotificationUsersCalled, 0);

    // 3. P2025 maps cleanly to 404 on update & delete
    const p2025 = new Prisma.PrismaClientKnownRequestError("Missing record", {
      code: "P2025",
      clientVersion: "7.10.0",
    });
    prismaEvents.update = async () => {
      throw p2025;
    };
    prismaEvents.delete = async () => {
      throw p2025;
    };
    await assert.rejects(
      () => updateCampusEvent(VALID_UUID, { title: "Updated Title" }),
      (err: unknown) => err instanceof AppError && err.statusCode === 404,
    );
    await assert.rejects(
      () => deleteCampusEventById(VALID_UUID),
      (err: unknown) => err instanceof AppError && err.statusCode === 404,
    );

    // 4. toggleEventInterested handles concurrent P2002 idempotently & P2003 as 404
    prismaInterest.deleteMany = async () => ({ count: 0 });
    prismaInterest.create = async () => {
      throw new Prisma.PrismaClientKnownRequestError("Unique", {
        code: "P2002",
        clientVersion: "7.10.0",
      });
    };
    prismaInterest.count = async () => 5;
    const toggledP2002 = await toggleEventInterested(VALID_UUID, VALID_USER_ID);
    assert.deepEqual(toggledP2002, { isInterested: true, interestedCount: 5 });

    prismaInterest.create = async () => {
      throw new Prisma.PrismaClientKnownRequestError("FK", {
        code: "P2003",
        clientVersion: "7.10.0",
      });
    };
    await assert.rejects(
      () => toggleEventInterested(VALID_UUID, VALID_USER_ID),
      (err: unknown) => err instanceof AppError && err.statusCode === 404,
    );

    // 5. toggleEventInterestedService rejects past events
    prismaEvents.findUnique = async () => ({
      id: VALID_UUID,
      eventDate: new Date("2020-01-01T10:00:00.000Z"),
    });
    await assert.rejects(
      () => toggleEventInterestedService(VALID_UUID, VALID_USER_ID),
      (err: unknown) => err instanceof AppError && err.statusCode === 400,
    );

    // 6. deleteEventService skips cancellation notifications when event is already past
    let interestedQueryCalledOnPastDelete = false;
    prismaEvents.findUnique = async () => ({
      id: VALID_UUID,
      title: "Old Event",
      location: "Hall",
      eventDate: new Date("2020-01-01T10:00:00.000Z"),
    });
    prismaInterest.findMany = async () => {
      interestedQueryCalledOnPastDelete = true;
      return [];
    };
    prismaEvents.delete = async () => makeSampleEventRow();
    await deleteEventService(VALID_UUID, VALID_USER_ID);
    assert.equal(interestedQueryCalledOnPastDelete, false);

    // 7. updateEventService skips notification when only description changes (non-material)
    let interestedQueryCalledOnNonMaterialUpdate = false;
    prismaEvents.findUnique = async () => ({
      id: VALID_UUID,
      title: "SMUCT Tech Fest",
      location: "Main Auditorium",
      eventDate: new Date("2026-12-20T09:00:00.000Z"),
    });
    prismaEvents.update = async () => makeSampleEventRow();
    prismaInterest.findMany = async (args: { where?: { eventId?: unknown } }) => {
      if (typeof args.where?.eventId === "string") {
        interestedQueryCalledOnNonMaterialUpdate = true;
      }
      return [];
    };
    await updateEventService(
      VALID_UUID,
      { description: "<p>Minor typo fix</p>" },
      VALID_USER_ID,
    );
    assert.equal(interestedQueryCalledOnNonMaterialUpdate, false);

    // 8. S3: interestedCount === 0 skips eventInterested.findMany on list & detail
    let zeroCountInterestQueries = 0;
    appCache.clear();
    prismaEvents.findMany = async () => [
      makeSampleEventRow({ _count: { interested: 0 } }),
    ];
    prismaEvents.count = async () => 1;
    prismaEvents.findFirst = async () => null;
    prismaEvents.findUnique = async () =>
      makeSampleEventRow({ _count: { interested: 0 } });
    prismaInterest.findMany = async () => {
      zeroCountInterestQueries += 1;
      return [];
    };

    const zeroList = await getAllEventsService(
      { page: 1, limit: 10, tab: "upcoming", sortBy: "eventDate" },
      VALID_USER_ID,
    );
    const zeroDetail = await getEventByIdService(VALID_UUID, VALID_USER_ID);
    assert.equal(zeroCountInterestQueries, 0);
    assert.equal(zeroList.items[0]?.isInterested, false);
    assert.equal(zeroDetail.isInterested, false);

    // 9. Q2: findPaginatedCampusEventsShared page 1 derives countsAll & page > 1 lookahead zeros counts
    let countCallIndex = 0;
    prismaEvents.findMany = async () => [makeSampleEventRow(), makeSampleEventRow({ id: VALID_UUID_2 })];
    prismaEvents.count = async () => {
      countCallIndex += 1;
      // upcoming=3, today=1, past=2
      return countCallIndex === 1 ? 3 : countCallIndex === 2 ? 1 : 2;
    };
    prismaEvents.findFirst = async () => makeSampleEventRow();
    const page1 = await findPaginatedCampusEventsShared(
      normalizeEventPagination({ page: 1, limit: 1, tab: "upcoming" }),
      new Date("2026-12-07T06:00:00.000Z"),
    );
    assert.equal(page1.counts.upcoming, 3);
    assert.equal(page1.counts.today, 1);
    assert.equal(page1.counts.past, 2);
    assert.equal(page1.counts.all, 5);
    assert.equal(page1.pagination.totalCount, 3);
    assert.equal(page1.pagination.hasNextPage, true);
    assert.equal(page1.items.length, 1);

    const page2 = await findPaginatedCampusEventsShared(
      normalizeEventPagination({ page: 2, limit: 1, tab: "upcoming" }),
      new Date("2026-12-07T06:00:00.000Z"),
    );
    assert.deepEqual(page2.counts, { upcoming: 0, today: 0, past: 0, all: 0 });
    assert.equal(page2.nextUpcomingEvent, null);
    assert.equal(page2.pagination.hasNextPage, true);

    // 10. Q2: updateEventService dispatches CAMPUS_EVENT_UPDATED on material future edit, skips on past edit
    const origNotifCreateMany = (
      prisma.notification as unknown as Record<string, unknown>
    ).createManyAndReturn;
    let notifInsertedCount = 0;
    (prisma.notification as unknown as Record<string, unknown>).createManyAndReturn =
      async (args: { data: unknown[] }) => {
        notifInsertedCount += args.data.length;
        return [];
      };
    try {
      prismaEvents.findUnique = async () => ({
        id: VALID_UUID,
        title: "SMUCT Tech Fest",
        location: "Main Auditorium",
        eventDate: new Date("2030-12-20T09:00:00.000Z"),
      });
      prismaEvents.update = async () =>
        makeSampleEventRow({
          title: "SMUCT Tech Fest v2",
          eventDate: new Date("2030-12-20T09:00:00.000Z"),
        });
      prismaInterest.findMany = async (args: { where?: { eventId?: unknown } }) =>
        typeof args.where?.eventId === "string" ? [{ userId: VALID_UUID_2 }] : [];

      await updateEventService(VALID_UUID, { title: "SMUCT Tech Fest v2" }, VALID_USER_ID);
      await new Promise((resolve) => setTimeout(resolve, 15));
      assert.equal(notifInsertedCount, 1);

      // Past event edit skips update notifications
      prismaEvents.findUnique = async () => ({
        id: VALID_UUID,
        title: "Old Event",
        location: "Hall",
        eventDate: new Date("2020-01-01T09:00:00.000Z"),
      });
      prismaEvents.update = async () =>
        makeSampleEventRow({
          title: "Old Event Edited",
          eventDate: new Date("2020-01-01T09:00:00.000Z"),
        });
      await updateEventService(VALID_UUID, { title: "Old Event Edited" }, VALID_USER_ID);
      await new Promise((resolve) => setTimeout(resolve, 15));
      assert.equal(notifInsertedCount, 1);
    } finally {
      (prisma.notification as unknown as Record<string, unknown>).createManyAndReturn =
        origNotifCreateMany;
    }
  } finally {
    prismaEvents.findMany = origFindMany;
    prismaEvents.count = origCount;
    prismaEvents.findFirst = origFindFirst;
    prismaEvents.findUnique = origFindUnique;
    prismaEvents.create = origCreate;
    prismaEvents.update = origUpdate;
    prismaEvents.delete = origDelete;
    prismaInterest.findMany = origIntFindMany;
    prismaInterest.deleteMany = origIntDeleteMany;
    prismaInterest.create = origIntCreate;
    prismaInterest.count = origIntCount;
    prismaUser.findMany = origUserFindMany;
    appCache.clear();
  }
});

test("S1/S2/S4/U1: Real-calendar date bounds, targeted RSVP cache invalidation, Dhaka reminder copy & bounded O(1) dedupe", () => {
  // S4: Reject calendar rollover dates and out-of-range years
  assert.equal(
    createEventSchema.safeParse({
      body: {
        title: "Invalid Feb Date",
        location: "Main Hall",
        eventDate: "2026-02-31T10:00:00.000Z",
      },
    }).success,
    false,
  );
  assert.equal(
    updateEventSchema.safeParse({
      params: { id: VALID_UUID },
      body: { eventDate: "1999-12-31T10:00:00.000Z" },
    }).success,
    false,
  );
  assert.equal(
    updateEventSchema.safeParse({
      params: { id: VALID_UUID },
      body: { eventDate: "2101-01-01T10:00:00.000Z" },
    }).success,
    false,
  );

  // S2: invalidateEventInterestCaches clears target detail & non-past lists, preserving past & unrelated details
  appCache.clear();
  const upcomingKey = "events:list:d=2026-12-07:t=upcoming:c=ALL:p=1:l=10";
  const pastKey = "events:list:d=2026-12-07:t=past:c=ALL:p=1:l=10";
  const targetDetailKey = eventDetailCacheKey(VALID_UUID);
  const otherDetailKey = eventDetailCacheKey(VALID_UUID_2);
  appCache.set(upcomingKey, { ok: 1 }, 60);
  appCache.set(pastKey, { ok: 2 }, 60);
  appCache.set(targetDetailKey, { ok: 3 }, 60);
  appCache.set(otherDetailKey, { ok: 4 }, 60);

  invalidateEventInterestCaches(VALID_UUID);
  assert.equal(appCache.get(upcomingKey), undefined);
  assert.equal(appCache.get(targetDetailKey), undefined);
  assert.deepEqual(appCache.get(pastKey), { ok: 2 });
  assert.deepEqual(appCache.get(otherDetailKey), { ok: 4 });
  appCache.clear();

  // U1: Dhaka-time reminder copy
  assert.equal(
    formatEventReminderBody("SMUCT Tech Fest", new Date("2026-12-07T04:30:00.000Z")),
    "SMUCT Tech Fest starts at 10:30 AM.",
  );

  // S1: Bounded reminder cache and O(1) pass sweep invariant
  assert.equal(MAX_TRACKED_EVENT_REMINDERS, 20_000);
  const reminderSrc = readApiFile("src/services/academic-reminder.service.ts");
  assert.ok(reminderSrc.includes("hasEventReminderKey"));
  assert.ok(reminderSrc.includes("recordEventReminderKey"));
  assert.ok(reminderSrc.includes("MAX_TRACKED_EVENT_REMINDERS"));

  // S5: getAllEventsService captures single clock instant for cache key and repository
  const serviceSrc = readApiFile("src/modules/event/event.service.ts");
  assert.ok(serviceSrc.includes("getEventDhakaDayBounds(now)"));
  assert.ok(serviceSrc.includes("findPaginatedCampusEventsShared(normalized, now)"));
});

test("Structural & Prisma invariants: limiters, removed routes, zero any, indexes", () => {
  assert.equal(typeof eventReadLimiter, "function");
  assert.equal(typeof eventInterestLimiter, "function");
  assert.equal(typeof eventWriteLimiter, "function");

  assert.equal(
    fs.existsSync(path.resolve(process.cwd(), "src/modules/event/event.cache.ts")),
    false,
  );

  const routesSrc = readApiFile("src/modules/event/event.routes.ts");
  assert.ok(routesSrc.includes("eventReadLimiter"));
  assert.ok(routesSrc.includes("eventInterestLimiter"));
  assert.ok(routesSrc.includes("eventWriteLimiter"));
  assert.ok(!routesSrc.includes("router.put("));
  assert.ok(!routesSrc.includes("getInterestedStatus"));

  const repoSrc = readApiFile("src/modules/event/event.repository.ts");
  assert.ok(!repoSrc.includes(": any"));
  assert.ok(!repoSrc.includes("as any"));
  assert.ok(!repoSrc.includes("findAllCampusEvents"));
  assert.ok(repoSrc.includes("{ id: sortOrder }"));
  assert.ok(!repoSrc.includes("prisma.$transaction"));

  const controllerSrc = readApiFile("src/modules/event/event.controller.ts");
  assert.ok(!controllerSrc.includes("as any"));
  assert.ok(!controllerSrc.includes("getInterestedStatus"));

  const reminderSrc = readApiFile("src/services/academic-reminder.service.ts");
  assert.ok(reminderSrc.includes("isRestricted: false"));
  assert.ok(reminderSrc.includes("emailVerified: true"));
  assert.ok(reminderSrc.includes("EVENT_REMINDER_MAX_RECIPIENTS"));

  const schemaSrc = readApiFile("prisma/schema/notice.prisma");
  assert.ok(schemaSrc.includes("idempotencyKey String?  @unique"));
  assert.ok(schemaSrc.includes("@@index([eventDate, id])"));
  assert.ok(schemaSrc.includes("@@index([category, eventDate, id])"));
});
