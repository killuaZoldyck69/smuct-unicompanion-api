import { createAuthMiddleware, APIError } from "better-auth/api";
import { prisma } from "./prisma";
import { validatePassword } from "../utils/password-validator";
import { envConfig } from "../config/env";
import {
  evaluateDeletionGuardBlock,
  hashAccountIdentifier,
} from "../utils/account-deletion-guard";
import {
  hasActiveVerificationOtpCooldown,
  isPendingTeacherRegistration,
} from "../services/auth-email.service";
import { consumeIdentifierRateLimit } from "../middleware/rateLimit.middleware";

const AUTH_RATE_WINDOW_MS = 15 * 60 * 1000; // 15 minutes
const EMAIL_OTP_LIMIT_PER_WINDOW = 3;
const EMAIL_ACTION_LIMIT_PER_WINDOW = 10;
const RESTRICTED_ACCOUNT_MESSAGE =
  "Your account has been restricted by an administrator. Please contact support.";

export type AuthPathPolicyDecision =
  | { allowed: true }
  | { allowed: false; status: "FORBIDDEN" | "BAD_REQUEST"; message: string };

function matchesAuthPath(cleanPath: string, suffix: string): boolean {
  return cleanPath === suffix || cleanPath.endsWith(suffix);
}

/**
 * Pure policy gate for Better Auth endpoints that must be blocked or restricted by payload type.
 */
export function evaluateAuthPathPolicy(
  cleanPath: string,
  body?: Record<string, unknown>,
): AuthPathPolicyDecision {
  if (matchesAuthPath(cleanPath, "/update-user")) {
    return {
      allowed: false,
      status: "FORBIDDEN",
      message:
        "Direct profile updates via auth endpoint are disabled. Use the profile API.",
    };
  }

  if (matchesAuthPath(cleanPath, "/sign-in/email-otp")) {
    return {
      allowed: false,
      status: "FORBIDDEN",
      message: "Passwordless OTP sign-in is disabled.",
    };
  }

  if (matchesAuthPath(cleanPath, "/email-otp/check-verification-otp")) {
    return {
      allowed: false,
      status: "FORBIDDEN",
      message: "Direct OTP probing is disabled.",
    };
  }

  if (matchesAuthPath(cleanPath, "/email-otp/send-verification-otp")) {
    const otpType = typeof body?.type === "string" ? body.type : "";
    if (otpType !== "email-verification" && otpType !== "forget-password") {
      return {
        allowed: false,
        status: "BAD_REQUEST",
        message: "Unsupported verification OTP type.",
      };
    }
  }

  return { allowed: true };
}

export interface ExistingSignUpUserSnapshot {
  id: string;
  role?: string | null;
  emailVerified?: boolean | null;
  isRestricted?: boolean | null;
  studentProfile?: unknown | null;
  teacherProfile?: unknown | null;
}

export type SignUpCollisionDecision =
  | { action: "allow_new" }
  | { action: "purge_stale_unverified"; userId: string }
  | { action: "forbidden"; message: string }
  | { action: "reject_existing"; message: string }
  | { action: "reject_active_otp"; message: string };

/**
 * Pure decision helper for public sign-up collisions (API-2).
 * Verified accounts (even if onboarding is still in progress) are NEVER deleted.
 */
export function evaluateSignUpAccountCollision(
  existingUser: ExistingSignUpUserSnapshot | null | undefined,
  hasRecentOtpCooldown: boolean,
): SignUpCollisionDecision {
  if (!existingUser) {
    return { action: "allow_new" };
  }

  if (existingUser.isRestricted) {
    return {
      action: "forbidden",
      message:
        "This account has been restricted by an administrator. Please contact support.",
    };
  }

  // CRITICAL (API-2): Never delete a verified account even if studentProfile is null
  // (e.g., a student who just verified their email and is filling out the Onboarding screen).
  const isProtectedAccount =
    Boolean(existingUser.emailVerified) ||
    existingUser.studentProfile !== null && existingUser.studentProfile !== undefined ||
    existingUser.teacherProfile !== null && existingUser.teacherProfile !== undefined ||
    existingUser.role === "TEACHER" ||
    existingUser.role === "ADMIN";

  if (isProtectedAccount) {
    return {
      action: "reject_existing",
      message:
        "An account with this email address already exists. Please log in instead.",
    };
  }

  if (hasRecentOtpCooldown) {
    return {
      action: "reject_active_otp",
      message:
        "A verification code was recently sent to this email. Please check your inbox or sign in to verify your account.",
    };
  }

  return {
    action: "purge_stale_unverified",
    userId: existingUser.id,
  };
}

function enforcePerEmailRateLimit(
  rawEmail: unknown,
  bucket: "auth-otp-email" | "auth-action-email",
  limit: number,
  message: string,
): void {
  if (!rawEmail || typeof rawEmail !== "string") return;
  const normalizedEmail = rawEmail.trim().toLowerCase();
  if (!normalizedEmail) return;

  const check = consumeIdentifierRateLimit(
    normalizedEmail,
    bucket,
    limit,
    AUTH_RATE_WINDOW_MS,
  );
  if (!check.allowed) {
    throw new APIError("TOO_MANY_REQUESTS", {
      message,
    });
  }
}

/**
 * Enforces role lockdown and abandoned-account cleanup during public registration.
 */
async function handleSignUpSecurity(body?: Record<string, any>): Promise<void> {
  if (!body || typeof body !== "object") return;

  // 1. PRIVILEGE ESCALATION DEFENSE:
  // Public registrations are strictly assigned the STUDENT role.
  // Administrative or Faculty roles can never be self-assigned via the public API.
  body.role = "STUDENT";

  const email = body.email;
  if (!email || typeof email !== "string") return;

  const normalizedEmail = email.toLowerCase().trim();
  body.email = normalizedEmail;

  // Admin-initiated faculty provisioning creates the core auth user via auth.api.signUpEmail
  // before assigning TEACHER role; do not apply student deletion cooldowns or purge logic.
  if (isPendingTeacherRegistration(normalizedEmail)) {
    return;
  }

  const deletionGuard = await prisma.accountDeletionGuard.findUnique({
    where: {
      identifierHash: hashAccountIdentifier(
        "EMAIL",
        normalizedEmail,
        envConfig.BETTER_AUTH_SECRET,
      ),
    },
    select: { isPermanentlyBlocked: true, blockedUntil: true },
  });
  const guardCheck = evaluateDeletionGuardBlock(deletionGuard);
  if (guardCheck.blocked && guardCheck.message) {
    throw new APIError("FORBIDDEN", {
      message: guardCheck.message,
    });
  }

  const [existingUser, activeDbVerification] = await Promise.all([
    prisma.user.findFirst({
      where: {
        email: {
          equals: normalizedEmail,
          mode: "insensitive",
        },
      },
      select: {
        id: true,
        role: true,
        emailVerified: true,
        isRestricted: true,
        studentProfile: { select: { id: true } },
        teacherProfile: { select: { id: true } },
      },
    }),
    prisma.verification.findFirst({
      where: {
        identifier: `email-verification-otp-${normalizedEmail}`,
        expiresAt: { gt: new Date() },
      },
      select: { id: true },
    }),
  ]);

  const hasActiveOtp =
    hasActiveVerificationOtpCooldown(normalizedEmail) ||
    Boolean(activeDbVerification);

  const decision = evaluateSignUpAccountCollision(existingUser, hasActiveOtp);

  if (decision.action === "allow_new") return;

  if (decision.action === "forbidden") {
    throw new APIError("FORBIDDEN", { message: decision.message });
  }

  if (
    decision.action === "reject_existing" ||
    decision.action === "reject_active_otp"
  ) {
    throw new APIError("BAD_REQUEST", { message: decision.message });
  }

  // Only purge atomically if the account is still unverified, unrestricted, and profile-less
  await prisma.user.deleteMany({
    where: {
      id: decision.userId,
      emailVerified: false,
      isRestricted: false,
      role: "STUDENT",
      studentProfile: null,
      teacherProfile: null,
    },
  });
}

/**
 * Validates password complexity requirements against institutional policy,
 * selecting strictly the field that Better Auth will persist for the route.
 */
export function validatePasswordForAuthPath(
  cleanPath: string,
  body?: Record<string, unknown>,
): void {
  const isEmailOtpResetPassword = matchesAuthPath(
    cleanPath,
    "/email-otp/reset-password",
  );
  const usesNewPasswordField =
    matchesAuthPath(cleanPath, "/change-password") ||
    (!isEmailOtpResetPassword && matchesAuthPath(cleanPath, "/reset-password"));

  const candidate = usesNewPasswordField ? body?.newPassword : body?.password;
  if (typeof candidate !== "string" || candidate.length === 0) {
    throw new APIError("BAD_REQUEST", {
      message: "Password is required.",
    });
  }

  const result = validatePassword(candidate);
  if (!result.isValid) {
    throw new APIError("BAD_REQUEST", {
      message:
        result.error ||
        "Password must be at least 8 characters long and include an uppercase letter, a lowercase letter, a number, and a special character.",
    });
  }
}

/**
 * Validates that an existing, verified account exists before dispatching a password reset OTP.
 * Prevents misleading success feedback and improves UX when an unregistered email is entered.
 */
async function handlePasswordResetRequest(body?: Record<string, any>): Promise<void> {
  const email = body?.email;
  if (!email || typeof email !== "string") {
    throw new APIError("BAD_REQUEST", {
      message: "Email address is required.",
    });
  }

  const normalizedEmail = email.toLowerCase().trim();

  const existingUser = await prisma.user.findFirst({
    where: {
      email: {
        equals: normalizedEmail,
        mode: "insensitive",
      },
    },
    select: {
      id: true,
      email: true,
      emailVerified: true,
      isRestricted: true,
    },
  });

  if (!existingUser) {
    throw new APIError("BAD_REQUEST", {
      message: "No account found with this email address. Please register or check for typos.",
    });
  }

  if (existingUser.isRestricted) {
    throw new APIError("FORBIDDEN", {
      message: "Your account has been restricted by an administrator. Please contact support.",
    });
  }

  if (!existingUser.emailVerified) {
    throw new APIError("BAD_REQUEST", {
      message: "This account has not been verified yet. Please complete verification or register again.",
    });
  }
}

/**
 * Validates account existence when requesting a verification OTP resend.
 */
async function handleVerificationOtpRequest(body?: Record<string, any>): Promise<void> {
  const email = body?.email;
  if (!email || typeof email !== "string") {
    throw new APIError("BAD_REQUEST", {
      message: "Email address is required.",
    });
  }

  const normalizedEmail = email.toLowerCase().trim();

  const existingUser = await prisma.user.findFirst({
    where: {
      email: {
        equals: normalizedEmail,
        mode: "insensitive",
      },
    },
    select: {
      id: true,
      emailVerified: true,
      isRestricted: true,
    },
  });

  if (!existingUser) {
    throw new APIError("BAD_REQUEST", {
      message: "No account found with this email address. Please register first.",
    });
  }

  if (existingUser.isRestricted) {
    throw new APIError("FORBIDDEN", {
      message: RESTRICTED_ACCOUNT_MESSAGE,
    });
  }

  if (existingUser.emailVerified) {
    throw new APIError("BAD_REQUEST", {
      message: "This email address is already verified. Please log in directly.",
    });
  }
}

async function assertUserNotRestrictedByEmail(rawEmail: unknown): Promise<void> {
  if (!rawEmail || typeof rawEmail !== "string") return;
  const normalizedEmail = rawEmail.toLowerCase().trim();
  if (!normalizedEmail) return;

  const user = await prisma.user.findFirst({
    where: {
      email: { equals: normalizedEmail, mode: "insensitive" },
    },
    select: { isRestricted: true },
  });
  if (user?.isRestricted) {
    throw new APIError("FORBIDDEN", {
      message: RESTRICTED_ACCOUNT_MESSAGE,
    });
  }
}

/**
 * Centralized Better Auth Pre-Execution Security Middleware
 */
export const authBeforeHook = createAuthMiddleware(async (ctx) => {
  const rawPath = ctx.path || "";
  const cleanPath = rawPath.split("?")[0].replace(/\/+$/, "");
  const body = ctx.body as Record<string, any> | undefined;

  const policy = evaluateAuthPathPolicy(cleanPath, body);
  if (!policy.allowed) {
    throw new APIError(policy.status, {
      message: policy.message,
    });
  }

  // 0. Per-email rate limiting (API-8 & API-14): isolates individual accounts on shared campus NAT IPs
  const isOtpDispatchPath =
    matchesAuthPath(cleanPath, "/email-otp/send-verification-otp") ||
    matchesAuthPath(cleanPath, "/email-otp/request-password-reset") ||
    matchesAuthPath(cleanPath, "/forget-password/email-otp") ||
    matchesAuthPath(cleanPath, "/forget-password");

  if (isOtpDispatchPath) {
    enforcePerEmailRateLimit(
      body?.email,
      "auth-otp-email",
      EMAIL_OTP_LIMIT_PER_WINDOW,
      "Too many verification code requests for this email address. You can request up to 3 codes every 15 minutes.",
    );
  }

  const isAuthActionPath =
    matchesAuthPath(cleanPath, "/sign-up/email") ||
    matchesAuthPath(cleanPath, "/sign-in/email") ||
    matchesAuthPath(cleanPath, "/email-otp/verify-email") ||
    matchesAuthPath(cleanPath, "/email-otp/reset-password") ||
    matchesAuthPath(cleanPath, "/reset-password") ||
    matchesAuthPath(cleanPath, "/email-otp/check-verification-otp") ||
    matchesAuthPath(cleanPath, "/sign-in/email-otp");

  if (isAuthActionPath) {
    enforcePerEmailRateLimit(
      body?.email,
      "auth-action-email",
      EMAIL_ACTION_LIMIT_PER_WINDOW,
      "Too many authentication attempts for this email address. Please try again after 15 minutes.",
    );
  }

  // 1. Registration security & duplicate profile checks
  if (matchesAuthPath(cleanPath, "/sign-up/email")) {
    await handleSignUpSecurity(body);
  }

  // 2. Strict password validation for password creation and updates
  const isPasswordPath =
    matchesAuthPath(cleanPath, "/sign-up/email") ||
    matchesAuthPath(cleanPath, "/reset-password") ||
    matchesAuthPath(cleanPath, "/change-password") ||
    matchesAuthPath(cleanPath, "/email-otp/reset-password");

  if (isPasswordPath) {
    validatePasswordForAuthPath(cleanPath, body);
  }

  // 3. Password reset request verification: ensure account exists before sending OTP
  const isPasswordResetRequest =
    matchesAuthPath(cleanPath, "/email-otp/request-password-reset") ||
    matchesAuthPath(cleanPath, "/forget-password/email-otp") ||
    matchesAuthPath(cleanPath, "/forget-password") ||
    (cleanPath.includes("send-verification-otp") && body?.type === "forget-password");

  if (isPasswordResetRequest) {
    await handlePasswordResetRequest(body);
  }

  // 4. Email verification OTP resend verification: ensure account exists and is unverified
  const isEmailVerificationOtpRequest =
    matchesAuthPath(cleanPath, "/email-otp/send-verification-otp") &&
    body?.type === "email-verification";

  if (isEmailVerificationOtpRequest) {
    await handleVerificationOtpRequest(body);
  }

  // 5. Restrict sign-in, OTP verification, and password reset completion for restricted accounts
  const isRestrictedCheckPath =
    matchesAuthPath(cleanPath, "/sign-in/email") ||
    matchesAuthPath(cleanPath, "/sign-in") ||
    matchesAuthPath(cleanPath, "/email-otp/verify-email") ||
    matchesAuthPath(cleanPath, "/email-otp/reset-password") ||
    matchesAuthPath(cleanPath, "/reset-password");

  if (isRestrictedCheckPath) {
    await assertUserNotRestrictedByEmail(body?.email);
  }
});
