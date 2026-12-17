import { Expo, ExpoPushMessage, ExpoPushTicket } from "expo-server-sdk";
import { envConfig } from "../config/env";
import { prisma } from "../lib/prisma";

const expoAccessToken =
  envConfig.EXPO_ACCESS_TOKEN || process.env.EXPO_ACCESS_TOKEN;

const expo = new Expo(
  expoAccessToken ? { accessToken: expoAccessToken } : undefined,
);

const MAX_PUSH_TITLE_LENGTH = 120;
const MAX_PUSH_BODY_LENGTH = 240;
const EXPO_PUSH_TIMEOUT_MS = 20_000;

export const PUSH_TOKEN_LOOKUP_BATCH_SIZE = 500;
export const MAX_CONCURRENT_PUSH_JOBS = 2;
export const MAX_QUEUED_PUSH_JOBS = 100;

export interface SendPushOptions {
  userIds: string[];
  title: string;
  body: string;
  route: string;
  data?: Record<string, unknown>;
}

type PushTokenWhere = NonNullable<
  Parameters<typeof prisma.pushToken.deleteMany>[0]
>["where"];

interface QueuedPushJob {
  userIds: string[];
  title: string;
  body: string;
  route: string;
  data: Record<string, unknown>;
}

const pendingPushJobs: QueuedPushJob[] = [];
let activePushWorkers = 0;
let pumpScheduled = false;
const idleWaiters = new Set<() => void>();

const extractSafeErrorCode = (error: unknown): string | undefined => {
  if (!error || typeof error !== "object" || !("code" in error)) {
    return undefined;
  }
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" && code.length > 0 && code.length <= 40
    ? code
    : undefined;
};

export const truncatePushText = (text: string, maxLength: number): string => {
  const normalized = text.trim();
  if (normalized.length <= maxLength) return normalized;
  return `${normalized.slice(0, Math.max(0, maxLength - 3)).trimEnd()}...`;
};

export const extractDeadTokensForChunk = (
  chunk: readonly ExpoPushMessage[],
  ticketChunk: readonly ExpoPushTicket[],
): string[] => {
  const dead: string[] = [];
  ticketChunk.forEach((ticket, idx) => {
    if (
      ticket.status === "error" &&
      ticket.details?.error === "DeviceNotRegistered"
    ) {
      const recipientToken = chunk[idx]?.to;
      if (typeof recipientToken === "string") {
        dead.push(recipientToken);
      }
    }
  });
  return dead;
};

export const summarizePushTicketErrors = (
  ticketChunk: readonly ExpoPushTicket[],
): Record<string, number> => {
  const counts: Record<string, number> = {};
  for (const ticket of ticketChunk) {
    if (ticket.status !== "error") continue;
    const code = ticket.details?.error ?? "UnknownTicketError";
    if (code === "DeviceNotRegistered") continue;
    counts[code] = (counts[code] ?? 0) + 1;
  }
  return counts;
};

async function prunePushTokens(
  where: PushTokenWhere,
  reason: string,
): Promise<void> {
  try {
    await prisma.pushToken.deleteMany({ where });
  } catch (error) {
    console.warn(
      JSON.stringify({
        level: "warn",
        event: "push.token_prune_failed",
        reason,
        errorType: error instanceof Error ? error.name : "UnknownError",
        errorCode: extractSafeErrorCode(error),
      }),
    );
  }
}

async function sendChunkWithTimeout(
  chunk: ExpoPushMessage[],
  timeoutMs: number = EXPO_PUSH_TIMEOUT_MS,
): Promise<ExpoPushTicket[]> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      expo.sendPushNotificationsAsync(chunk),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error("Expo push chunk request timed out")),
          timeoutMs,
        );
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function fetchEligiblePushTokens(
  userIds: string[],
): Promise<Array<{ id: string; token: string }>> {
  const results: Array<{ id: string; token: string }> = [];
  for (let i = 0; i < userIds.length; i += PUSH_TOKEN_LOOKUP_BATCH_SIZE) {
    const batch = userIds.slice(i, i + PUSH_TOKEN_LOOKUP_BATCH_SIZE);
    const records = await prisma.pushToken.findMany({
      where: {
        userId: { in: batch },
        user: {
          isRestricted: false,
          emailVerified: true,
        },
      },
      select: { id: true, token: true },
    });
    results.push(...records);
  }
  return results;
}

async function dispatchPushNotificationJob(job: QueuedPushJob): Promise<void> {
  try {
    const tokenRecords = await fetchEligiblePushTokens(job.userIds);
    if (!tokenRecords.length) return;

    const messages: ExpoPushMessage[] = [];
    const malformedTokenIds: string[] = [];

    for (const record of tokenRecords) {
      if (!Expo.isExpoPushToken(record.token)) {
        malformedTokenIds.push(record.id);
        continue;
      }

      messages.push({
        to: record.token,
        sound: "default",
        title: job.title,
        body: job.body,
        data: { ...job.data, route: job.route },
        channelId: "default",
        priority: "high",
      });
    }

    if (malformedTokenIds.length > 0) {
      await prunePushTokens(
        { id: { in: malformedTokenIds } },
        "malformed_token",
      );
    }

    if (!messages.length) return;

    const chunks = expo.chunkPushNotifications(messages);
    const deadTokens: string[] = [];

    for (const chunk of chunks) {
      try {
        const ticketChunk = await sendChunkWithTimeout(chunk);
        deadTokens.push(...extractDeadTokensForChunk(chunk, ticketChunk));
        const otherErrors = summarizePushTicketErrors(ticketChunk);
        if (Object.keys(otherErrors).length > 0) {
          console.warn(
            JSON.stringify({
              level: "warn",
              event: "push.ticket_errors",
              chunkSize: chunk.length,
              errorCounts: otherErrors,
            }),
          );
        }
      } catch (error) {
        console.error(
          JSON.stringify({
            level: "error",
            event: "push.chunk_send_failed",
            chunkSize: chunk.length,
            errorType: error instanceof Error ? error.name : "UnknownError",
            errorCode: extractSafeErrorCode(error),
          }),
        );
      }
    }

    if (deadTokens.length > 0) {
      await prunePushTokens(
        { token: { in: deadTokens } },
        "device_not_registered",
      );
    }
  } catch (error) {
    console.error(
      JSON.stringify({
        level: "error",
        event: "push.dispatch_unhandled_failure",
        errorType: error instanceof Error ? error.name : "UnknownError",
        errorCode: extractSafeErrorCode(error),
      }),
    );
  }
}

function notifyIdleIfDrained(): void {
  if (activePushWorkers === 0 && pendingPushJobs.length === 0 && !pumpScheduled) {
    for (const resolve of [...idleWaiters]) {
      idleWaiters.delete(resolve);
      resolve();
    }
  }
}

function pumpPushQueue(): void {
  while (
    activePushWorkers < MAX_CONCURRENT_PUSH_JOBS &&
    pendingPushJobs.length > 0
  ) {
    const nextJob = pendingPushJobs.shift();
    if (!nextJob) break;
    activePushWorkers += 1;
    void dispatchPushNotificationJob(nextJob).finally(() => {
      activePushWorkers -= 1;
      if (pendingPushJobs.length > 0) {
        pumpPushQueue();
      } else {
        notifyIdleIfDrained();
      }
    });
  }
  notifyIdleIfDrained();
}

function schedulePushQueuePump(): void {
  if (pumpScheduled) return;
  pumpScheduled = true;
  setImmediate(() => {
    pumpScheduled = false;
    pumpPushQueue();
  });
}

export const drainPendingPushDispatches = async (
  timeoutMs: number = 5_000,
): Promise<void> => {
  if (activePushWorkers === 0 && pendingPushJobs.length === 0 && !pumpScheduled) {
    return;
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  let resolveIdle: (() => void) | undefined;
  try {
    await Promise.race([
      new Promise<void>((resolve) => {
        resolveIdle = resolve;
        idleWaiters.add(resolve);
      }),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
    if (resolveIdle) idleWaiters.delete(resolveIdle);
  }
};

export const sendPushNotifications = (options: SendPushOptions): void => {
  const { userIds, title, body, route, data = {} } = options;
  const uniqueUserIds = [...new Set((userIds ?? []).filter(Boolean))];
  if (!uniqueUserIds.length) return;

  if (pendingPushJobs.length >= MAX_QUEUED_PUSH_JOBS) {
    console.warn(
      JSON.stringify({
        level: "warn",
        event: "push.queue_saturated",
        queuedJobs: pendingPushJobs.length,
        droppedRecipients: uniqueUserIds.length,
      }),
    );
    return;
  }

  pendingPushJobs.push({
    userIds: uniqueUserIds,
    title: truncatePushText(title, MAX_PUSH_TITLE_LENGTH),
    body: truncatePushText(body, MAX_PUSH_BODY_LENGTH),
    route,
    data,
  });

  schedulePushQueuePump();
};
