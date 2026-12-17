import { z } from "zod";
import { Expo } from "expo-server-sdk";
import { NOTIFICATION_LIMITS } from "./notification.domain";

const STRICT_DECIMAL_INT_REGEX = /^\d+$/;

function boundedQueryInt(min: number, max: number, label: string) {
  return z.preprocess(
    (val) => {
      if (val === undefined || val === null) return undefined;
      if (Array.isArray(val)) return val;
      if (typeof val === "number") {
        return Number.isInteger(val) ? val : val;
      }
      if (typeof val === "string") {
        const trimmed = val.trim();
        if (!trimmed) return undefined;
        if (!STRICT_DECIMAL_INT_REGEX.test(trimmed)) return val;
        return Number(trimmed);
      }
      return val;
    },
    z
      .number({ message: `${label} must be a whole number.` })
      .int(`${label} must be a whole number.`)
      .min(min, `${label} must be at least ${min}.`)
      .max(max, `${label} cannot exceed ${max}.`)
      .optional(),
  );
}

export const getNotificationsQuerySchema = z.object({
  query: z.object({
    page: boundedQueryInt(1, NOTIFICATION_LIMITS.maxPage, "Page"),
    limit: boundedQueryInt(
      NOTIFICATION_LIMITS.minLimit,
      NOTIFICATION_LIMITS.maxLimit,
      "Limit",
    ),
  }),
});

export type GetNotificationsQuery = z.infer<
  typeof getNotificationsQuerySchema
>["query"];

export const markNotificationReadSchema = z.object({
  params: z.object({
    id: z.string().uuid("Invalid notification ID."),
  }),
});

export const registerPushTokenSchema = z.object({
  body: z.object({
    token: z
      .string({ message: "Valid push token is required." })
      .trim()
      .min(10, "Valid push token is required.")
      .max(255, "Push token is too long.")
      .refine((value) => Expo.isExpoPushToken(value), {
        message: "Push token must be a valid Expo push token.",
      }),
    platform: z.enum(["android", "ios", "web"]).default("android"),
  }),
});

export type RegisterPushTokenBody = z.infer<
  typeof registerPushTokenSchema
>["body"];

const optionalPushTokenField = z.preprocess((val) => {
  if (val === undefined || val === null) return undefined;
  if (typeof val === "string") {
    const trimmed = val.trim();
    return trimmed === "" ? undefined : trimmed;
  }
  return val;
}, z.string().min(1).max(255).optional());

export const unregisterPushTokenSchema = z.object({
  body: z
    .object({
      token: optionalPushTokenField,
    })
    .optional()
    .default({}),
});

export type UnregisterPushTokenBody = z.infer<
  typeof unregisterPushTokenSchema
>["body"];
