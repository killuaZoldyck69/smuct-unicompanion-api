import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

process.env.DATABASE_URL ??= "postgresql://postgres:postgres@localhost:5432/test";
process.env.DIRECT_URL ??= "postgresql://postgres:postgres@localhost:5432/test";
process.env.BETTER_AUTH_SECRET ??= "test-secret-key-at-least-32-characters-long";
process.env.BETTER_AUTH_URL ??= "http://localhost:5000";
process.env.FRONTEND_URL ??= "http://localhost:8081";
process.env.BREVO_API_KEY ??= "test-brevo-key";
process.env.EMAIL_FROM ??= "noreply@smuct.ac.bd";

const {
  getNotificationsQuerySchema,
  markNotificationReadSchema,
  registerPushTokenSchema,
  unregisterPushTokenSchema,
} = await import("../src/modules/notification/notification.schema");
const {
  buildNotificationPushBatches,
  chunkNotificationItems,
  courseContextCacheKey,
  deduplicateRecipientNotifications,
  extractCourseHubIdFromRoute,
  normalizeNotificationPagination,
  sanitizeNotificationBody,
  sanitizeNotificationSingleLine,
  withCourseHubContext,
} = await import("../src/modules/notification/notification.domain");
const {
  notificationPublicSelect,
  pushTokenPublicSelect,
} = await import("../src/modules/notification/notification.repository");
const {
  createHubNotifications,
  createNotificationsForRecipients,
  getNotifications,
  MAX_HUB_NOTIFICATION_RECIPIENTS,
  MAX_PUSH_TOKENS_PER_USER,
  NOTIFICATION_LIMITS,
  UUID_PATTERN,
} = await import("../src/modules/notification/notification.service");
const { getNotifications: getNotificationsController } = await import(
  "../src/modules/notification/notification.controller"
);
const {
  cronRemindersLimiter,
  notificationMutationLimiter,
  pushTokenMutationLimiter,
  setNotificationNoStoreHeaders,
} = await (async () => {
  const routes = await import("../src/modules/notification/notification.routes");
  const appMod = await import("../src/app");
  return {
    ...routes,
    cronRemindersLimiter: appMod.cronRemindersLimiter,
  };
})();
const { createAcademicReminderCronHandler } = await import("../src/app");
const {
  drainPendingPushDispatches,
  extractDeadTokensForChunk,
  MAX_CONCURRENT_PUSH_JOBS,
  PUSH_TOKEN_LOOKUP_BATCH_SIZE,
  sendPushNotifications,
  summarizePushTicketErrors,
  truncatePushText,
} = await import("../src/services/push-notification.service");
const {
  filterUndispatchedClassReminders,
  markClassReminderDispatched,
  resetDispatchedClassReminderCache,
  runAcademicReminderPass,
} = await import("../src/services/academic-reminder.service");
const {
  cleanupExpiredNotifications,
  NOTIFICATION_RETENTION_DAYS,
} = await import("../src/services/cleanup.service");
const { prisma } = await import("../src/lib/prisma");
const { appCache } = await import("../src/lib/cache");
const { Expo } = await import("expo-server-sdk");

const API_ROOT = process.cwd();
const VALID_UUID = "11111111-1111-4111-8111-111111111111";
const VALID_HUB_ID = "22222222-2222-4222-8222-222222222222";
const MISSING_HUB_ID = "33333333-3333-4333-8333-333333333333";

function readApiFile(relPath: string): string {
  return fs.readFileSync(path.resolve(API_ROOT, relPath), "utf8");
}

function createMockRes() {
  const headers: Record<string, string> = {};
  const res = {
    statusCode: 200,
    body: null as unknown,
    headers,
    setHeader(name: string, value: string) {
      headers[name] = value;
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

test("Notification Zod schemas enforce strict decimal bounds, Expo tokens, UUIDs, and optional DELETE bodies", () => {
  const validToken = "ExponentPushToken[xxxxxxxxxxxxxxxxxxxxxx]";

  const regValid = registerPushTokenSchema.safeParse({
    body: { token: ` ${validToken} `, platform: "android" },
  });
  assert.equal(regValid.success, true);
  if (regValid.success) {
    assert.equal(regValid.data.body.token, validToken);
  }

  assert.equal(
    registerPushTokenSchema.safeParse({
      body: { token: "not-an-expo-token", platform: "android" },
    }).success,
    false,
  );

  assert.equal(
    registerPushTokenSchema.safeParse({
      body: { token: validToken, platform: "windows" },
    }).success,
    false,
  );

  const unregEmpty = unregisterPushTokenSchema.safeParse({ body: undefined });
  assert.equal(unregEmpty.success, true);
  if (unregEmpty.success) {
    assert.deepEqual(unregEmpty.data.body, {});
  }

  const unregBlankToken = unregisterPushTokenSchema.safeParse({
    body: { token: "   " },
  });
  assert.equal(unregBlankToken.success, true);
  if (unregBlankToken.success) {
    assert.equal(unregBlankToken.data.body.token, undefined);
  }

  assert.equal(
    markNotificationReadSchema.safeParse({ params: { id: "not-a-uuid" } }).success,
    false,
  );
  assert.equal(
    markNotificationReadSchema.safeParse({ params: { id: VALID_UUID } }).success,
    true,
  );

  const validQuery = getNotificationsQuerySchema.safeParse({
    query: { page: "2", limit: "50" },
  });
  assert.equal(validQuery.success, true);
  if (validQuery.success) {
    assert.equal(validQuery.data.query.page, 2);
    assert.equal(validQuery.data.query.limit, 50);
  }

  const blankQuery = getNotificationsQuerySchema.safeParse({
    query: { page: " ", limit: "" },
  });
  assert.equal(blankQuery.success, true);
  if (blankQuery.success) {
    assert.equal(blankQuery.data.query.page, undefined);
    assert.equal(validQuery.success && blankQuery.data.query.limit, undefined);
  }

  for (const badQuery of [
    { page: "0", limit: "30" },
    { page: "201", limit: "30" },
    { page: "1", limit: "51" },
    { page: "1e2", limit: "30" },
    { page: ["1"], limit: "30" },
  ]) {
    assert.equal(
      getNotificationsQuerySchema.safeParse({ query: badQuery }).success,
      false,
    );
  }
});

test("Notification domain helpers sanitize control chars, clamp lengths, deduplicate, and group push batches with type", () => {
  assert.equal(
    sanitizeNotificationSingleLine("Hello\u0007\n   World\t!", 20),
    "Hello World !",
  );
  assert.equal(
    sanitizeNotificationSingleLine("A".repeat(40), 10),
    "AAAAAAA...",
  );
  assert.equal(
    sanitizeNotificationBody("Line 1\r\nLine 2\u0000", 50),
    "Line 1\nLine 2",
  );

  const deduped = deduplicateRecipientNotifications([
    {
      userId: "u1",
      type: "NOTICE",
      title: "  New\u0007 Notice  ",
      body: "Body\r\nline 2",
      route: "/(tabs)/notices",
      dedupeKey: "k1",
    },
    {
      userId: "u1",
      type: "NOTICE",
      title: "Duplicate key",
      body: "Later wins",
      route: "/(tabs)/notices",
      dedupeKey: "k1",
    },
    {
      userId: "u2",
      type: "NOTICE",
      title: "   ",
      body: "Should drop empty title",
      route: "/(tabs)/notices",
      dedupeKey: "k2",
    },
  ]);

  assert.equal(deduped.length, 1);
  assert.equal(deduped[0].title, "Duplicate key");
  assert.equal(chunkNotificationItems([1, 2, 3, 4, 5], 2).length, 3);
  assert.equal(extractCourseHubIdFromRoute(`/hub/${VALID_HUB_ID}?tab=stream`), VALID_HUB_ID);
  assert.equal(extractCourseHubIdFromRoute("/hub/not-a-uuid"), null);

  const contextual = withCourseHubContext(
    { title: "New Assignment", body: "Submit HW1" },
    { courseCode: "CSE-301", courseName: "Algorithms" },
  );
  assert.equal(contextual.title, "New Assignment (CSE-301)");
  assert.equal(contextual.body, "CSE-301 - Algorithms: Submit HW1");

  assert.deepEqual(normalizeNotificationPagination(999, 999), {
    page: 200,
    limit: 50,
    skip: 9950,
  });

  const batches = buildNotificationPushBatches([
    {
      userId: "u1",
      type: "ASSESSMENT",
      title: "Quiz",
      body: "Tomorrow",
      route: `/hub/${VALID_HUB_ID}`,
    },
    {
      userId: "u2",
      type: "ASSESSMENT",
      title: "Quiz",
      body: "Tomorrow",
      route: `/hub/${VALID_HUB_ID}`,
    },
    {
      userId: "u1",
      type: "ASSESSMENT",
      title: "Quiz",
      body: "Tomorrow",
      route: `/hub/${VALID_HUB_ID}`,
    },
  ]);
  assert.equal(batches.length, 1);
  assert.deepEqual(batches[0].userIds, ["u1", "u2"]);
  assert.equal(batches[0].type, "ASSESSMENT");
});

test("Push notification helpers truncate oversized payloads and summarize ticket errors", () => {
  assert.equal(truncatePushText("  Hello  ", 20), "Hello");
  const longText = "A".repeat(150);
  const truncated = truncatePushText(longText, 120);
  assert.equal(truncated.length, 120);
  assert.equal(truncated.endsWith("..."), true);

  const chunk = [
    { to: "ExponentPushToken[dead1]", title: "T", body: "B" },
    { to: "ExponentPushToken[ok2]", title: "T", body: "B" },
    { to: "ExponentPushToken[err3]", title: "T", body: "B" },
  ];
  const tickets = [
    {
      status: "error" as const,
      message: "DeviceNotRegistered",
      details: { error: "DeviceNotRegistered" as const },
    },
    { status: "ok" as const, id: "ticket-2" },
    {
      status: "error" as const,
      message: "Rate limit exceeded",
      details: { error: "MessageRateExceeded" as const },
    },
  ];

  assert.deepEqual(extractDeadTokensForChunk(chunk, tickets), [
    "ExponentPushToken[dead1]",
  ]);
  assert.deepEqual(summarizePushTicketErrors(tickets), {
    MessageRateExceeded: 1,
  });
});

test("S1-1 & S1-3: createHubNotifications filters restricted/unverified members, chunks 500-row writes, and forwards type", async () => {
  const origHubMemberFindMany = prisma.hubMember.findMany;
  const origCourseHubFindUnique = prisma.courseHub.findUnique;
  const origCreateManyAndReturn = prisma.notification.createManyAndReturn;
  const origPushTokenFindMany = prisma.pushToken.findMany;

  let capturedHubMemberWhere: Record<string, unknown> | undefined;
  const chunkSizes: number[] = [];
  const pushWhereBatches: Array<Record<string, unknown>> = [];

  appCache.del(courseContextCacheKey(VALID_HUB_ID));
  appCache.set(
    courseContextCacheKey(VALID_HUB_ID),
    { found: true, ctx: { courseCode: "CSE-401", courseName: "AI" } },
    300,
  );

  prisma.hubMember.findMany = (async (args: {
    where: Record<string, unknown>;
  }) => {
    capturedHubMemberWhere = args.where;
    return Array.from({ length: 650 }, (_, idx) => ({
      userId: `user-${idx + 1}`,
    }));
  }) as unknown as typeof prisma.hubMember.findMany;

  prisma.courseHub.findUnique = (async () => ({
    courseCode: "CSE-401",
    courseName: "AI",
  })) as unknown as typeof prisma.courseHub.findUnique;

  prisma.notification.createManyAndReturn = (async (args: {
    data: Array<{ userId: string; type: string; title: string; body: string; route: string }>;
  }) => {
    chunkSizes.push(args.data.length);
    return args.data.map((row) => ({
      userId: row.userId,
      type: row.type,
      title: row.title,
      body: row.body,
      route: row.route,
    }));
  }) as unknown as typeof prisma.notification.createManyAndReturn;

  prisma.pushToken.findMany = (async (args: {
    where: Record<string, unknown>;
  }) => {
    pushWhereBatches.push(args.where);
    return [];
  }) as unknown as typeof prisma.pushToken.findMany;

  try {
    await createHubNotifications(VALID_HUB_ID, "actor-1", {
      type: "HUB_ANNOUNCEMENT",
      title: "Class update",
      body: "Slides uploaded",
      route: `/hub/${VALID_HUB_ID}?tab=stream&fromNotification=true`,
      dedupeKey: "ann-1",
    });

    await drainPendingPushDispatches(2_000);

    assert.deepEqual(capturedHubMemberWhere?.user, {
      isRestricted: false,
      emailVerified: true,
    });
    assert.deepEqual(chunkSizes, [500, 150]);
    assert.equal(pushWhereBatches.length, 2);
    for (const where of pushWhereBatches) {
      assert.deepEqual(where.user, {
        isRestricted: false,
        emailVerified: true,
      });
    }
  } finally {
    appCache.del(courseContextCacheKey(VALID_HUB_ID));
    prisma.hubMember.findMany = origHubMemberFindMany;
    prisma.courseHub.findUnique = origCourseHubFindUnique;
    prisma.notification.createManyAndReturn = origCreateManyAndReturn;
    prisma.pushToken.findMany = origPushTokenFindMany;
  }
});

test("S1-3: sendPushNotifications includes data.type, drains cleanly, and redacts raw error.message", async () => {
  const origPushTokenFindMany = prisma.pushToken.findMany;
  const origSendPush = Expo.prototype.sendPushNotificationsAsync;
  const origConsoleError = console.error;

  const sentPayloads: Array<{ data?: Record<string, unknown> }> = [];
  const loggedErrors: string[] = [];

  prisma.pushToken.findMany = (async () => [
    { id: "pt-1", token: "ExponentPushToken[validtoken123456]" },
  ]) as unknown as typeof prisma.pushToken.findMany;

  Expo.prototype.sendPushNotificationsAsync = (async (messages) => {
    for (const m of messages) {
      sentPayloads.push({ data: m.data });
    }
    const err = new Error("SECRET_UPSTREAM_INTERNAL_URL_LEAK") as Error & {
      code?: string;
    };
    err.code = "ECONNRESET";
    throw err;
  }) as typeof Expo.prototype.sendPushNotificationsAsync;

  console.error = ((...args: unknown[]) => {
    loggedErrors.push(args.map(String).join(" "));
  }) as typeof console.error;

  try {
    sendPushNotifications({
      userIds: ["user-1"],
      title: "Grade posted",
      body: "You scored 18/20",
      route: `/hub/${VALID_HUB_ID}?tab=classwork`,
      data: { type: "GRADE" },
    });

    await drainPendingPushDispatches(2_000);

    assert.equal(sentPayloads.length, 1);
    assert.deepEqual(sentPayloads[0].data, {
      type: "GRADE",
      route: `/hub/${VALID_HUB_ID}?tab=classwork`,
    });
    assert.equal(loggedErrors.length, 1);
    assert.equal(
      loggedErrors[0].includes("SECRET_UPSTREAM_INTERNAL_URL_LEAK"),
      false,
    );
    assert.match(loggedErrors[0], /push\.chunk_send_failed/);
    assert.match(loggedErrors[0], /ECONNRESET/);
  } finally {
    prisma.pushToken.findMany = origPushTokenFindMany;
    Expo.prototype.sendPushNotificationsAsync = origSendPush;
    console.error = origConsoleError;
  }
});

test("S1-5 & S1-6: getNotifications skips page-1 count, hides dedupeKey, omits duplicate items, and caches missing hubs", async () => {
  const origFindMany = prisma.notification.findMany;
  const origCount = prisma.notification.count;
  const origCourseHubFindMany = prisma.courseHub.findMany;

  let totalCountCalls = 0;
  let hubLookupCalls = 0;
  const capturedSelects: Array<Record<string, unknown> | undefined> = [];

  appCache.del(courseContextCacheKey(MISSING_HUB_ID));

  prisma.notification.findMany = (async (args: {
    select?: Record<string, unknown>;
    orderBy?: unknown;
  }) => {
    capturedSelects.push(args.select);
    assert.deepEqual(args.orderBy, [{ createdAt: "desc" }, { id: "desc" }]);
    return [
      {
        id: VALID_UUID,
        type: "HUB_ANNOUNCEMENT",
        title: "Deleted Hub Post",
        body: "Body",
        route: `/hub/${MISSING_HUB_ID}?tab=stream`,
        readAt: null,
        createdAt: new Date("2026-12-17T10:00:00.000Z"),
      },
    ];
  }) as unknown as typeof prisma.notification.findMany;

  prisma.notification.count = (async (args: { where?: { readAt?: unknown } }) => {
    if (args?.where && "readAt" in args.where) {
      return 1;
    }
    totalCountCalls += 1;
    return 1;
  }) as unknown as typeof prisma.notification.count;

  prisma.courseHub.findMany = (async () => {
    hubLookupCalls += 1;
    return [];
  }) as unknown as typeof prisma.courseHub.findMany;

  try {
    // First load queries DB once and negatively caches MISSING_HUB_ID
    const first = await getNotifications("user-1", 1, 30);
    assert.equal(first.items.length, 1);
    assert.equal(totalCountCalls, 0);
    assert.equal(hubLookupCalls, 1);
    assert.equal("dedupeKey" in (notificationPublicSelect as Record<string, unknown>), false);
    assert.equal("token" in (pushTokenPublicSelect as Record<string, unknown>), false);
    assert.deepEqual(capturedSelects[0], notificationPublicSelect);

    // Second load hits negative cache without querying courseHub again
    await getNotifications("user-1", 1, 30);
    assert.equal(hubLookupCalls, 1);

    // Controller returns canonical envelope without duplicate top-level `items`
    const res = createMockRes();
    await new Promise<void>((resolve, reject) => {
      getNotificationsController(
        { user: { id: "user-1" }, query: { page: 1, limit: 30 } } as unknown as Parameters<typeof getNotificationsController>[0],
        res as unknown as Parameters<typeof getNotificationsController>[1],
        (err?: unknown) => (err ? reject(err) : resolve()),
      );
      setImmediate(resolve);
    });
    assert.equal(res.statusCode, 200);
    const body = res.body as Record<string, unknown>;
    assert.equal(Array.isArray(body.data), true);
    assert.equal("items" in body, false);
    assert.equal(body.unreadCount, 1);

    // Fail-closed 401 when req.user is absent
    let nextErr: unknown = null;
    await new Promise<void>((resolve) => {
      getNotificationsController(
        { query: {} } as unknown as Parameters<typeof getNotificationsController>[0],
        createMockRes() as unknown as Parameters<typeof getNotificationsController>[1],
        (err?: unknown) => {
          nextErr = err ?? null;
          resolve();
        },
      );
    });
    assert.equal(
      typeof nextErr === "object" &&
        nextErr !== null &&
        "statusCode" in nextErr &&
        (nextErr as { statusCode: number }).statusCode === 401,
      true,
    );
  } finally {
    appCache.del(courseContextCacheKey(MISSING_HUB_ID));
    prisma.notification.findMany = origFindMany;
    prisma.notification.count = origCount;
    prisma.courseHub.findMany = origCourseHubFindMany;
  }
});

test("S1-4: runAcademicReminderPass isolates sub-pass errors, caches CLASS_REMINDER per Dhaka day, and sets cron no-store", async () => {
  const origEventFindMany = prisma.campusEvent.findMany;
  const origHubFindMany = prisma.courseHub.findMany;
  const origHubMemberFindMany = prisma.hubMember.findMany;
  const origConsoleError = console.error;

  const loggedErrors: string[] = [];
  let hubFindCalled = false;

  prisma.campusEvent.findMany = (async () => {
    throw new Error("Simulated event query failure");
  }) as unknown as typeof prisma.campusEvent.findMany;

  prisma.courseHub.findMany = (async () => {
    hubFindCalled = true;
    return [];
  }) as unknown as typeof prisma.courseHub.findMany;

  prisma.hubMember.findMany = (async () => []) as unknown as typeof prisma.hubMember.findMany;

  console.error = ((...args: unknown[]) => {
    loggedErrors.push(args.map(String).join(" "));
  }) as typeof console.error;

  try {
    await runAcademicReminderPass(new Date("2026-12-17T06:00:00.000Z"));
    assert.equal(hubFindCalled, true);
    assert.equal(
      loggedErrors.some((msg) => msg.includes("academic_reminders.event_pass_failed")),
      true,
    );

    resetDispatchedClassReminderCache();
    const now = new Date("2026-12-17T06:00:00.000Z");
    const sampleReminder = [
      {
        hubId: VALID_HUB_ID,
        payload: {
          type: "CLASS_REMINDER",
          title: "Class starting soon",
          body: "CSE-101 starts soon",
          route: "/(tabs)/my-schedule",
          dedupeKey: `class-reminder:${VALID_HUB_ID}:2026-12-17:730`,
        },
      },
    ];
    assert.equal(filterUndispatchedClassReminders(sampleReminder, now).length, 1);
    markClassReminderDispatched(sampleReminder[0].payload.dedupeKey, now);
    assert.equal(filterUndispatchedClassReminders(sampleReminder, now).length, 0);

    const cronHandler = createAcademicReminderCronHandler(
      async () => ({ ran: true, skipped: false }),
      () => undefined,
    );
    const cronRes = createMockRes();
    await cronHandler({ headers: {} } as Parameters<typeof cronHandler>[0], cronRes as unknown as Parameters<typeof cronHandler>[1]);
    assert.equal(cronRes.statusCode, 503);
    assert.equal(cronRes.headers["Cache-Control"], "no-store");
  } finally {
    resetDispatchedClassReminderCache();
    prisma.campusEvent.findMany = origEventFindMany;
    prisma.courseHub.findMany = origHubFindMany;
    prisma.hubMember.findMany = origHubMemberFindMany;
    console.error = origConsoleError;
  }
});

test("S1-2: cleanupExpiredNotifications prunes notifications older than 90 days in bounded batches", async () => {
  const origFindMany = prisma.notification.findMany;
  const origDeleteMany = prisma.notification.deleteMany;

  let findCall = 0;
  let capturedLtDate: Date | undefined;

  prisma.notification.findMany = (async (args: {
    where?: { createdAt?: { lt?: Date } };
  }) => {
    findCall += 1;
    capturedLtDate = args.where?.createdAt?.lt;
    if (findCall === 1) {
      return [{ id: "n1" }, { id: "n2" }];
    }
    return [];
  }) as unknown as typeof prisma.notification.findMany;

  prisma.notification.deleteMany = (async (args: {
    where: { id: { in: string[] } };
  }) => ({
    count: args.where.id.in.length,
  })) as unknown as typeof prisma.notification.deleteMany;

  try {
    assert.equal(NOTIFICATION_RETENTION_DAYS, 90);
    const result = await cleanupExpiredNotifications(90);
    assert.equal(result.deletedCount, 2);
    assert.equal(capturedLtDate instanceof Date, true);
  } finally {
    prisma.notification.findMany = origFindMany;
    prisma.notification.deleteMany = origDeleteMany;
  }
});

test("API notification routes, repository, domain, push, reminders, schema, and hub deep links enforce Sub-cycle 1 guards", () => {
  assert.equal(MAX_HUB_NOTIFICATION_RECIPIENTS, 500);
  assert.equal(MAX_PUSH_TOKENS_PER_USER, 10);
  assert.equal(NOTIFICATION_LIMITS.maxPage, 200);
  assert.equal(NOTIFICATION_LIMITS.maxLimit, 50);
  assert.equal(PUSH_TOKEN_LOOKUP_BATCH_SIZE, 500);
  assert.equal(MAX_CONCURRENT_PUSH_JOBS, 2);
  assert.equal(UUID_PATTERN.test(VALID_UUID), true);
  assert.equal(UUID_PATTERN.test("../bad-id"), false);
  assert.equal(typeof notificationMutationLimiter, "function");
  assert.equal(typeof pushTokenMutationLimiter, "function");
  assert.equal(typeof setNotificationNoStoreHeaders, "function");
  assert.equal(typeof cronRemindersLimiter, "function");

  const routesSrc = readApiFile("src/modules/notification/notification.routes.ts");
  assert.match(routesSrc, /router\.use\(setNotificationNoStoreHeaders\)/);
  assert.match(routesSrc, /Cache-Control", "private, no-store"/);
  assert.match(routesSrc, /router\.use\(requireAuth\)/);
  assert.match(routesSrc, /validateRequest\(getNotificationsQuerySchema\)/);
  assert.match(routesSrc, /validateRequest\(markNotificationReadSchema\)/);
  assert.match(routesSrc, /validateRequest\(registerPushTokenSchema\)/);
  assert.match(routesSrc, /validateRequest\(unregisterPushTokenSchema\)/);

  const repoSrc = readApiFile("src/modules/notification/notification.repository.ts");
  assert.match(repoSrc, /orderBy:\s*\{\s*id:\s*"asc"\s*\}/);
  assert.match(repoSrc, /isRestricted:\s*false,\s*\r?\n\s*emailVerified:\s*true/);
  assert.match(repoSrc, /orderBy:\s*\[\{\s*createdAt:\s*"desc"\s*\},\s*\{\s*id:\s*"desc"\s*\}\]/);
  assert.match(repoSrc, /skip:\s*maxTokens/);

  const serviceSrc = readApiFile("src/modules/notification/notification.service.ts");
  assert.match(serviceSrc, /notifications\.hub_recipients_capped/);
  assert.match(serviceSrc, /appCache\.getOrSet/);
  assert.match(serviceSrc, /deduplicateRecipientNotifications/);

  const pushSrc = readApiFile("src/services/push-notification.service.ts");
  assert.match(pushSrc, /process\.env\.EXPO_ACCESS_TOKEN/);
  assert.match(pushSrc, /push\.ticket_errors/);
  assert.match(pushSrc, /truncatePushText/);
  assert.equal(pushSrc.includes("errorMessage"), false);

  const migrationSrc = readApiFile(
    "prisma/migrations/20261217120000_add_notification_and_push_token_indexes/migration.sql",
  );
  assert.match(migrationSrc, /CREATE INDEX IF NOT EXISTS "notification_userId_createdAt_id_idx"/);
  assert.match(migrationSrc, /CREATE INDEX IF NOT EXISTS "notification_createdAt_idx"/);
  assert.match(migrationSrc, /CREATE INDEX IF NOT EXISTS "push_token_userId_updatedAt_id_idx"/);

  const contentSvc = readApiFile("src/modules/hub/content/content.service.ts");
  assert.match(contentSvc, /route:\s*`\/hub\/\$\{hubId\}\?tab=stream&fromNotification=true`/);

  const resourcesSvc = readApiFile("src/modules/hub/resources/resources.service.ts");
  assert.match(
    resourcesSvc,
    /`\/hub\/\$\{hubId\}\?tab=materials&section=student&fromNotification=true`/,
  );
  assert.match(
    resourcesSvc,
    /`\/hub\/\$\{hubId\}\?tab=materials&fromNotification=true`/,
  );

  const reviewsSvc = readApiFile("src/modules/hub/reviews/reviews.service.ts");
  assert.match(reviewsSvc, /route:\s*`\/hub\/\$\{hubId\}\?tab=review&fromNotification=true`/);

  void createNotificationsForRecipients;
});

test("Sub-cycle 2 producer hardening: non-blocking dispatch, timestamped dedupeKey, no self-handover notify & redacted logs", () => {
  const complaintSvc = readApiFile("src/modules/complaint/complaint.service.ts");
  assert.equal(complaintSvc.includes("await createNotifications("), false);
  assert.match(complaintSvc, /void createNotifications\(/);
  assert.match(complaintSvc, /dedupeKey:\s*`complaint:\$\{updated\.id\}:status:\$\{newStatus\}:\$\{updated\.updatedAt\.getTime\(\)\}`/);
  assert.match(complaintSvc, /complaint\.status_notification_failed/);

  const forumSvc = readApiFile("src/modules/forum/forum.service.ts");
  assert.equal(forumSvc.includes("await createNotifications("), false);
  assert.match(forumSvc, /void createNotifications\(recipients,/);
  assert.match(forumSvc, /forum\.reply_notification_failed/);

  const noticeSvc = readApiFile("src/modules/notice/notice.service.ts");
  assert.match(noticeSvc, /createNotificationsForAllUsers\([\s\S]*\)\.catch\(/);
  assert.match(noticeSvc, /notice\.broadcast_notification_failed/);

  const eventSvc = readApiFile("src/modules/event/event.service.ts");
  assert.match(eventSvc, /createNotificationsForAllUsers\([\s\S]*\)\.catch\(/);
  assert.match(eventSvc, /events\.broadcast_notification_failed/);
  assert.match(eventSvc, /events\.cancel_notification_failed/);

  const lostFoundSvc = readApiFile("src/modules/lost-found/lost-found.service.ts");
  assert.match(lostFoundSvc, /dispatchNotificationSafe\(\[result\.acceptedClaim\.claimantId\]/);
  assert.match(
    lostFoundSvc,
    /dedupeKey:\s*`lost-found-handover:\$\{claimId\}:v\$\{result\.acceptedClaim\.attemptCount\}`/,
  );
  assert.equal(lostFoundSvc.includes("console.warn(\"[LostFound] Failed to dispatch push notification:\""), false);
  assert.match(lostFoundSvc, /lost_found\.notification_failed/);

  const marketplaceSvc = readApiFile("src/modules/marketplace/marketplace.service.ts");
  assert.equal(marketplaceSvc.includes("console.warn("), false);
  assert.match(marketplaceSvc, /marketplace\.comment_notification_failed/);

  const memeSvc = readApiFile("src/modules/meme/meme.service.ts");
  assert.equal(memeSvc.includes("prisma.notification.findUnique"), false);
  assert.equal(memeSvc.includes("console.warn("), false);
  assert.match(memeSvc, /memes\.milestone_notification_failed/);
});

test("buildNotificationPushBatches includes notificationId only for single-recipient dispatches", () => {
  const batches = buildNotificationPushBatches([
    {
      id: "n-single",
      userId: "u1",
      type: "COMPLAINT_STATUS",
      title: "Status updated",
      body: "Body 1",
      route: "/(tabs)/complaints",
    },
    {
      id: "n-multi-1",
      userId: "u2",
      type: "NOTICE",
      title: "Campus notice",
      body: "Body 2",
      route: "/(tabs)/notices",
    },
    {
      id: "n-multi-2",
      userId: "u3",
      type: "NOTICE",
      title: "Campus notice",
      body: "Body 2",
      route: "/(tabs)/notices",
    },
  ]);

  const single = batches.find((b) => b.type === "COMPLAINT_STATUS");
  const multi = batches.find((b) => b.type === "NOTICE");
  assert.equal(single?.notificationId, "n-single");
  assert.equal(multi?.notificationId, undefined);
  assert.deepEqual(multi?.userIds, ["u2", "u3"]);
});
