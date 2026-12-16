import { betterAuth } from "better-auth";
import { prismaAdapter } from "better-auth/adapters/prisma";
import { bearer, emailOTP } from "better-auth/plugins";
import { prisma } from "./prisma";
import { envConfig, parseAllowedOrigins } from "../config/env";
import { authBeforeHook } from "./auth-hooks";
import { sendAuthVerificationOTP } from "../services/auth-email.service";

const isProd = envConfig.NODE_ENV === "production";

export const auth = betterAuth({
  database: prismaAdapter(prisma, { provider: "postgresql" }),

  advanced: {
    useSecureCookies: isProd,
    defaultCookieAttributes: {
      httpOnly: true,
      secure: isProd,
      sameSite: isProd ? "none" : "lax",
    },
  },

  // Express and authBeforeHook middleware enforce campus-NAT-safe rate limiting.
  rateLimit: {
    enabled: false,
  },

  trustedOrigins: parseAllowedOrigins(
    envConfig.FRONTEND_URL,
    envConfig.TRUSTED_ORIGINS,
  ),

  user: {
    additionalFields: {
      role: { type: "string", required: true, defaultValue: "STUDENT", input: false },
      phoneNumber: { type: "string", required: false, input: false },
      bloodGroup: { type: "string", required: false, input: false },
      isRestricted: { type: "boolean", required: false, defaultValue: false, input: false },
      ugcTermsAcceptedAt: { type: "date", required: false, input: false },
    },
  },

  emailAndPassword: {
    enabled: true,
    minPasswordLength: 8,
    requireEmailVerification: true,
    revokeSessionsOnPasswordReset: true,
  },

  emailVerification: {
    sendOnSignUp: false, // Managed by emailOTP plugin
    autoSignInAfterVerification: true, // Seamless transition to onboarding after verification
  },

  hooks: {
    before: authBeforeHook,
  },

  plugins: [
    bearer(),
    emailOTP({
      expiresIn: 300, // 5 minutes validity window (matches email copy & SHARED_CONTRACT.md)
      storeOTP: "hashed",
      disableSignUp: true,
      sendVerificationOnSignUp: true,
      sendVerificationOTP: sendAuthVerificationOTP,
    }),
  ],
});
