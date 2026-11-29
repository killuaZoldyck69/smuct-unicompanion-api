import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import {
  getNotificationsQuerySchema,
  markNotificationReadSchema,
  registerPushTokenSchema,
  unregisterPushTokenSchema,
} from "../src/modules/notification/notification.schema";
import {
  extractDeadTokensForChunk,
  summarizePushTicketErrors,
  truncatePushText,
} from "../src/services/push-notification.service";
import {
  MAX_HUB_NOTIFICATION_RECIPIENTS,
  MAX_PUSH_TOKENS_PER_USER,
  UUID_PATTERN,
} from "../src/modules/notification/notification.service";

const API_ROOT = process.cwd();

function readApiFile(relPath: string): string {
  return fs.readFileSync(path.resolve(API_ROOT, relPath), "utf8");
}

test("Notification Zod schemas validate Expo tokens, UUIDs, pagination, and optional DELETE bodies", () => {
  const validToken = "ExponentPushToken[xxxxxxxxxxxxxxxxxxxxxx]";
  const validUuid = "11111111-1111-4111-8111-111111111111";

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

  assert.equal(
    markNotificationReadSchema.safeParse({ params: { id: "not-a-uuid" } }).success,
    false,
  );
  assert.equal(
    markNotificationReadSchema.safeParse({ params: { id: validUuid } }).success,
    true,
  );

  assert.equal(
    getNotificationsQuerySchema.safeParse({ query: { page: "2", limit: "50" } }).success,
    true,
  );
  assert.equal(
    getNotificationsQuerySchema.safeParse({ query: { page: "0", limit: "250" } }).success,
    false,
  );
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

test("API notification routes, controllers, services & hub deep links enforce Batch 7 guards", () => {
  assert.equal(MAX_HUB_NOTIFICATION_RECIPIENTS, 500);
  assert.equal(MAX_PUSH_TOKENS_PER_USER, 10);
  assert.equal(UUID_PATTERN.test("11111111-1111-4111-8111-111111111111"), true);
  assert.equal(UUID_PATTERN.test("../bad-id"), false);

  const routesSrc = readApiFile("src/modules/notification/notification.routes.ts");
  assert.match(routesSrc, /router\.use\(authenticatedUserLimiter\)/);
  assert.match(routesSrc, /validateRequest\(getNotificationsQuerySchema\)/);
  assert.match(routesSrc, /validateRequest\(markNotificationReadSchema\)/);
  assert.match(routesSrc, /validateRequest\(registerPushTokenSchema\)/);
  assert.match(routesSrc, /validateRequest\(unregisterPushTokenSchema\)/);
  assert.match(routesSrc, /notificationMutationLimiter/);
  assert.match(routesSrc, /pushTokenMutationLimiter/);

  const controllerSrc = readApiFile("src/modules/notification/notification.controller.ts");
  assert.match(controllerSrc, /res\.setHeader\("Cache-Control", "private, no-cache"\)/);
  assert.match(controllerSrc, /\(req\.body \?\? \{\}\)/);

  const serviceSrc = readApiFile("src/modules/notification/notification.service.ts");
  assert.match(serviceSrc, /orderBy:\s*\{\s*id:\s*"asc"\s*\}/);
  assert.match(serviceSrc, /notifications\.hub_recipients_capped/);
  assert.match(serviceSrc, /ALL_USERS_BATCH_SIZE/);
  assert.match(serviceSrc, /UUID_PATTERN\.test\(/);
  assert.match(serviceSrc, /appCache\.get<CourseHubContext>/);
  assert.match(serviceSrc, /prisma\.\$transaction\(async \(tx\)/);
  assert.match(serviceSrc, /skip:\s*MAX_PUSH_TOKENS_PER_USER/);

  const pushSrc = readApiFile("src/services/push-notification.service.ts");
  assert.match(pushSrc, /process\.env\.EXPO_ACCESS_TOKEN/);
  assert.match(pushSrc, /push\.ticket_errors/);
  assert.match(pushSrc, /truncatePushText/);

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
});
