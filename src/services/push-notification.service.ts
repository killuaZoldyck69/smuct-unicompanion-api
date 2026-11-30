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

export const sendPushNotifications = (options: SendPushOptions): void => {
  const { userIds, title, body, route, data = {} } = options;
  const uniqueUserIds = [...new Set((userIds ?? []).filter(Boolean))];
  if (!uniqueUserIds.length) return;

  const safeTitle = truncatePushText(title, MAX_PUSH_TITLE_LENGTH);
  const safeBody = truncatePushText(body, MAX_PUSH_BODY_LENGTH);

  // Detached dispatch keeps request latency isolated from Expo push network round-trips.
  setImmediate(async () => {
    try {
      const tokenRecords = await prisma.pushToken.findMany({
        where: { userId: { in: uniqueUserIds } },
        select: { id: true, token: true },
      });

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
          title: safeTitle,
          body: safeBody,
          data: { ...data, route },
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
              errorMessage: error instanceof Error ? error.message : String(error),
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
          errorMessage: error instanceof Error ? error.message : String(error),
        }),
      );
    }
  });
};
