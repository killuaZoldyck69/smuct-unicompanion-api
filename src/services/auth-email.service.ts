import { APIError } from "better-auth/api";
import { maskEmail, sendEmail } from "../lib/email";
import { prisma } from "../lib/prisma";
import {
  renderPasswordResetOtpEmail,
  renderPasswordResetOtpText,
  renderTeacherWelcomeEmail,
  renderTeacherWelcomeText,
  renderVerificationOtpEmail,
  renderVerificationOtpText,
  type TeacherWelcomeEmailPayload,
} from "./auth-email.templates";

export {
  DEVELOPER_CREDIT,
  UNICOMPANION_SPLASH_LOGO_URL,
  renderPasswordResetOtpEmail,
  renderPasswordResetOtpText,
  renderTeacherWelcomeEmail,
  renderTeacherWelcomeText,
  renderVerificationOtpEmail,
  renderVerificationOtpText,
  type TeacherWelcomeEmailPayload,
} from "./auth-email.templates";

export interface SendOtpPayload {
  email: string;
  otp: string;
  type: "email-verification" | "forget-password" | string;
}

// Ref-counted so concurrent admin teacher provisioning calls do not clear each other's suppression state.
const pendingTeacherRegistrationCounts = new Map<string, number>();

export function markPendingTeacherRegistration(email: string): void {
  const key = email.toLowerCase().trim();
  if (!key) return;
  pendingTeacherRegistrationCounts.set(
    key,
    (pendingTeacherRegistrationCounts.get(key) ?? 0) + 1,
  );
}

export function unmarkPendingTeacherRegistration(email: string): void {
  const key = email.toLowerCase().trim();
  if (!key) return;
  const current = pendingTeacherRegistrationCounts.get(key) ?? 0;
  if (current <= 1) {
    pendingTeacherRegistrationCounts.delete(key);
  } else {
    pendingTeacherRegistrationCounts.set(key, current - 1);
  }
}

export function isPendingTeacherRegistration(email: string): boolean {
  const key = email.toLowerCase().trim();
  return (pendingTeacherRegistrationCounts.get(key) ?? 0) > 0;
}

// Tracks successfully delivered OTP timestamps so failed Brevo calls never lock out retries.
const lastVerificationOtpDeliveredAt = new Map<string, number>();
export const MAX_TRACKED_OTP_EMAILS = 5_000;
export const UNVERIFIED_OTP_COOLDOWN_MS = 2 * 60 * 1000;

export function recordVerificationOtpDelivered(
  email: string,
  nowMs: number = Date.now(),
): void {
  const key = email.toLowerCase().trim();
  lastVerificationOtpDeliveredAt.delete(key);

  if (lastVerificationOtpDeliveredAt.size >= MAX_TRACKED_OTP_EMAILS) {
    const cutoff = nowMs - UNVERIFIED_OTP_COOLDOWN_MS;
    for (const [k, ts] of lastVerificationOtpDeliveredAt.entries()) {
      if (ts < cutoff) {
        lastVerificationOtpDeliveredAt.delete(k);
      }
    }

    if (lastVerificationOtpDeliveredAt.size >= MAX_TRACKED_OTP_EMAILS) {
      const targetSize = Math.floor(MAX_TRACKED_OTP_EMAILS * 0.9);
      for (const k of lastVerificationOtpDeliveredAt.keys()) {
        if (lastVerificationOtpDeliveredAt.size <= targetSize) break;
        lastVerificationOtpDeliveredAt.delete(k);
      }
    }
  }

  lastVerificationOtpDeliveredAt.set(key, nowMs);
}

export function clearVerificationOtpDelivered(email: string): void {
  lastVerificationOtpDeliveredAt.delete(email.toLowerCase().trim());
}

export function hasActiveVerificationOtpCooldown(
  email: string,
  nowMs: number = Date.now(),
  cooldownMs: number = UNVERIFIED_OTP_COOLDOWN_MS,
): boolean {
  const key = email.toLowerCase().trim();
  const sentAt = lastVerificationOtpDeliveredAt.get(key);
  if (!sentAt) return false;
  if (nowMs - sentAt >= cooldownMs) {
    lastVerificationOtpDeliveredAt.delete(key);
    return false;
  }
  return true;
}

export async function sendAuthVerificationOTP({
  email,
  otp,
  type,
}: SendOtpPayload): Promise<void> {
  const normalizedEmail = email.toLowerCase().trim();
  const masked = maskEmail(normalizedEmail);

  // Never send self-verification OTP to admin-provisioned teachers (verified or currently provisioning).
  const existingUser = await prisma.user.findFirst({
    where: {
      email: { equals: normalizedEmail, mode: "insensitive" },
    },
    select: {
      role: true,
      emailVerified: true,
    },
  });

  if (
    type === "email-verification" &&
    ((existingUser?.role === "TEACHER" && existingUser.emailVerified) ||
      isPendingTeacherRegistration(normalizedEmail))
  ) {
    console.log(`[AuthEmail] Skipping verification OTP for teacher: ${masked}`);
    return;
  }

  let delivered = false;
  if (type === "email-verification") {
    delivered = await sendEmail({
      to: normalizedEmail,
      subject: "Your SMUCT UniCompanion Verification Code 🚀",
      html: renderVerificationOtpEmail(otp),
      text: renderVerificationOtpText(otp),
      category: "auth",
    });
    if (delivered) {
      recordVerificationOtpDelivered(normalizedEmail);
    } else {
      clearVerificationOtpDelivered(normalizedEmail);
    }
  } else if (type === "forget-password") {
    delivered = await sendEmail({
      to: normalizedEmail,
      subject: "Reset Your Password - SMUCT UniCompanion 🔒",
      html: renderPasswordResetOtpEmail(otp),
      text: renderPasswordResetOtpText(otp),
      category: "auth",
    });
  } else {
    console.warn(`[AuthEmail] Unhandled OTP email type: ${type} for ${masked}`);
    return;
  }

  if (!delivered) {
    const message =
      type === "forget-password"
        ? "Unable to send password reset email right now. Please try again shortly."
        : "Unable to send verification email right now. Please try again shortly.";
    throw new APIError("SERVICE_UNAVAILABLE", { message });
  }
}

export async function sendTeacherWelcomeEmail(
  data: TeacherWelcomeEmailPayload,
): Promise<boolean> {
  const normalizedPayload: TeacherWelcomeEmailPayload = {
    ...data,
    email: data.email.toLowerCase().trim(),
  };

  return sendEmail({
    to: normalizedPayload.email,
    subject: "Welcome to SMUCT UniCompanion - Faculty Account Credentials 🎓",
    html: renderTeacherWelcomeEmail(normalizedPayload),
    text: renderTeacherWelcomeText(normalizedPayload),
    category: "auth",
  });
}
