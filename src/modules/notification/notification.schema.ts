import { z } from "zod";
import { Expo } from "expo-server-sdk";

export const getNotificationsQuerySchema = z.object({
  query: z.object({
    page: z.coerce.number().int().min(1).max(1000).optional(),
    limit: z.coerce.number().int().min(1).max(100).optional(),
  }),
});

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

export const unregisterPushTokenSchema = z.object({
  body: z
    .object({
      token: z.string().trim().min(1).max(255).optional(),
    })
    .optional()
    .default({}),
});
