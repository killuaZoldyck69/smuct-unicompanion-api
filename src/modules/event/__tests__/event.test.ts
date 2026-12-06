import { appCache } from "../../../lib/cache";
import {
  EVENT_CACHE_INVALIDATION_PATTERN,
  getEventDhakaDayBounds,
  normalizeEventPagination,
  resolveEventListCacheKey,
} from "../event.domain";
import {
  createEventSchema,
  updateEventSchema,
  getEventsQuerySchema,
  eventIdParamSchema,
} from "../event.schema";

const VALID_UUID = "11111111-1111-4111-8111-111111111111";

function assert(condition: boolean, message: string) {
  if (!condition) {
    throw new Error(`Assertion Failed: ${message}`);
  }
}

function assertEquals(actual: unknown, expected: unknown, message: string) {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(
      `Assertion Failed: ${message}\nExpected: ${JSON.stringify(expected)}\nActual: ${JSON.stringify(actual)}`,
    );
  }
}

export function runEventUnitTests() {
  console.log("Running Campus Event Validation & Cache Unit Tests...\n");

  // 1. Create Event: Valid payload with lowercase category normalization
  console.log("  [1/12] Testing Create Event Schema with valid payload...");
  const validCreatePayload = {
    body: {
      title: "Annual Tech Fest 2026",
      category: "tech",
      description: "<p>Inter-university robotics and coding contest</p>",
      location: "Main Auditorium & Lab 3",
      organizer: "CSE Club & Robotics Society",
      eventDate: "2026-11-15T09:00:00.000Z",
      idempotencyKey: "evt_create_2026_001",
    },
  };
  const parsedCreate = createEventSchema.safeParse(validCreatePayload);
  assert(parsedCreate.success, "Valid create payload must succeed parsing");
  if (parsedCreate.success) {
    assert(
      parsedCreate.data.body.eventDate instanceof Date,
      "eventDate must be transformed into a JavaScript Date object",
    );
    assertEquals(
      parsedCreate.data.body.title,
      "Annual Tech Fest 2026",
      "Title must match input",
    );
    assertEquals(
      parsedCreate.data.body.category,
      "TECH",
      "Category must be normalized to canonical uppercase",
    );
  }

  // 2. Create Event: Missing title & whitespace-only title
  console.log("  [2/12] Testing Create Event Schema rejection of missing and whitespace-only title...");
  const missingTitlePayload = {
    body: {
      location: "Room 402",
      eventDate: "2026-11-15T09:00:00.000Z",
    },
  };
  assert(!createEventSchema.safeParse(missingTitlePayload).success, "Payload missing title must fail");

  const whitespaceTitlePayload = {
    body: {
      title: "    ",
      location: "Room 402",
      eventDate: "2026-11-15T09:00:00.000Z",
    },
  };
  assert(!createEventSchema.safeParse(whitespaceTitlePayload).success, "Whitespace-only title must fail");

  // 3. Create Event: Title too short (< 3 chars) & invalid category
  console.log("  [3/12] Testing Create Event Schema rejection of short title and unknown category...");
  const shortTitlePayload = {
    body: {
      title: "Hi",
      location: "Room 402",
      eventDate: "2026-11-15T09:00:00.000Z",
    },
  };
  assert(!createEventSchema.safeParse(shortTitlePayload).success, "2-char title must fail");

  const unknownCategoryPayload = {
    body: {
      title: "Grand Seminar",
      category: "HACKATHON",
      location: "Room 402",
      eventDate: "2026-11-15T09:00:00.000Z",
    },
  };
  assert(!createEventSchema.safeParse(unknownCategoryPayload).success, "Unknown category must fail");

  // 4. Create Event: Missing & short location
  console.log("  [4/12] Testing Create Event Schema rejection of missing or short location...");
  const missingLocPayload = {
    body: {
      title: "Grand Seminar",
      eventDate: "2026-11-15T09:00:00.000Z",
    },
  };
  assert(!createEventSchema.safeParse(missingLocPayload).success, "Missing location must fail");

  const shortLocPayload = {
    body: {
      title: "Grand Seminar",
      location: "A",
      eventDate: "2026-11-15T09:00:00.000Z",
    },
  };
  assert(!createEventSchema.safeParse(shortLocPayload).success, "1-char location must fail");

  // 5. Create Event: Invalid eventDate string
  console.log("  [5/12] Testing Create Event Schema rejection of invalid date string...");
  const invalidDatePayload = {
    body: {
      title: "Science Fair",
      location: "Auditorium",
      eventDate: "not-a-valid-date-string",
    },
  };
  assert(!createEventSchema.safeParse(invalidDatePayload).success, "Invalid date string must fail");

  // 6. Update Event: Valid partial update & nullable clearing
  console.log("  [6/12] Testing Update Event Schema with partial updates and nullable fields...");
  const validUpdatePayload = {
    params: { id: VALID_UUID },
    body: {
      location: "Permanent Campus Ground",
      description: null,
      organizer: null,
    },
  };
  assert(updateEventSchema.safeParse(validUpdatePayload).success, "Partial update with null clearing must succeed");

  // 7. Update Event: Empty body, empty title & invalid eventDate rejection
  console.log("  [7/12] Testing Update Event Schema rejection of empty body, empty title, and invalid date...");
  assert(
    !updateEventSchema.safeParse({ params: { id: VALID_UUID }, body: {} }).success,
    "Empty PATCH body must be rejected",
  );
  assert(
    !updateEventSchema.safeParse({ params: { id: VALID_UUID }, body: { title: "" } }).success,
    "Update with empty title must be rejected",
  );
  assert(
    !updateEventSchema.safeParse({
      params: { id: VALID_UUID },
      body: { eventDate: "not-a-date" },
    }).success,
    "Update with invalid eventDate string must be rejected",
  );

  // 8. Event ID Param Schema Validation (strict UUID)
  console.log("  [8/12] Testing Event ID Parameter Schema UUID validation...");
  assert(eventIdParamSchema.safeParse({ params: { id: VALID_UUID } }).success, "Valid UUID param must pass");
  assert(!eventIdParamSchema.safeParse({ params: { id: "evt-uuid-12345" } }).success, "Non-UUID ID must fail");
  assert(!eventIdParamSchema.safeParse({ params: { id: "   " } }).success, "Whitespace ID param must fail");

  // 9. Get Events Query: Default parameters & past-tab sortOrder preservation
  console.log("  [9/12] Testing Query Schema defaults and past-tab sortOrder...");
  const parsedQuery = getEventsQuerySchema.safeParse({ query: {} });
  assert(parsedQuery.success, "Empty query must succeed and populate defaults");
  if (parsedQuery.success) {
    assertEquals(parsedQuery.data.query.page, 1, "Default page must be 1");
    assertEquals(parsedQuery.data.query.limit, 10, "Default limit must be 10");
    assertEquals(parsedQuery.data.query.tab, "upcoming", "Default tab must be upcoming");
    assertEquals(parsedQuery.data.query.sortBy, "eventDate", "Default sortBy must be eventDate");
    assertEquals(parsedQuery.data.query.sortOrder, undefined, "Omitted sortOrder must remain undefined for domain tab default");
    const normalizedPast = normalizeEventPagination({ ...parsedQuery.data.query, tab: "past" });
    assertEquals(normalizedPast.sortOrder, "desc", "Past tab without explicit sortOrder must default to desc");
  }

  // 10. Get Events Query: Custom search, pagination, category, and tab
  console.log("  [10/12] Testing Query Schema custom pagination, category, and search...");
  const customQuery = {
    query: {
      page: "3",
      limit: "25",
      tab: "past",
      category: "  workshop  ",
      search: "  Robotics Exhibition  ",
      sortBy: "title",
      sortOrder: "desc",
    },
  };
  const parsedCustomQuery = getEventsQuerySchema.safeParse(customQuery);
  assert(parsedCustomQuery.success, "Custom query parameters must parse cleanly");
  if (parsedCustomQuery.success) {
    assertEquals(parsedCustomQuery.data.query.page, 3, "Page must be coerced to 3");
    assertEquals(parsedCustomQuery.data.query.limit, 25, "Limit must be coerced to 25");
    assertEquals(parsedCustomQuery.data.query.category, "WORKSHOP", "Category must be trimmed and uppercased");
    assertEquals(parsedCustomQuery.data.query.search, "Robotics Exhibition", "Search must be trimmed");
    assertEquals(parsedCustomQuery.data.query.tab, "past", "Tab must be past");
  }

  // 11. Event Date Boundary Classification in Asia/Dhaka (UTC+6)
  console.log("  [11/12] Testing Asia/Dhaka day boundary classification...");
  // 2026-12-07 00:30 Asia/Dhaka == 2026-12-06 18:30:00.000Z
  const dhakaAfterMidnight = new Date("2026-12-06T18:30:00.000Z");
  const dhakaBounds = getEventDhakaDayBounds(dhakaAfterMidnight);
  assertEquals(dhakaBounds.dayKey, "2026-12-07", "Dhaka dayKey after midnight BDT must advance to Dec 7");
  assert(
    dhakaAfterMidnight >= dhakaBounds.startOfToday && dhakaAfterMidnight <= dhakaBounds.endOfToday,
    "00:30 BDT must fall within Dec 7 Dhaka day bounds",
  );

  // 12. Shared appCache Store, Key Resolution & Pattern Invalidation
  console.log("  [12/12] Testing appCache shared key resolution and pattern invalidation...");
  const normalized = normalizeEventPagination({ tab: "upcoming", page: 1, limit: 10 });
  const testKey = resolveEventListCacheKey(normalized, "2026-12-07");
  assert(testKey !== null, "Default upcoming query must produce cache key");
  if (testKey) {
    const dummyPayload = { items: [{ id: VALID_UUID, title: "Test Event" }] };
    appCache.set(testKey, dummyPayload, 30);
    assertEquals(appCache.get(testKey), dummyPayload, "Retrieved cache data must match stored data");
    appCache.delPattern(EVENT_CACHE_INVALIDATION_PATTERN);
    assert(appCache.get(testKey) === undefined, "Cache must return undefined after pattern invalidation");
  }

  console.log("\nAll 12 Campus Event Unit Tests Passed Successfully!\n");
}

runEventUnitTests();
