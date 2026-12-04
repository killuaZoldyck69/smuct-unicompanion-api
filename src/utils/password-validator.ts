import { randomInt } from "node:crypto";

/**
 * Password complexity validator and temporary password generator.
 * Requirements:
 * - At least 8 characters
 * - At least one uppercase letter (A-Z)
 * - At least one lowercase letter (a-z)
 * - At least one number (0-9)
 * - At least one special character (!@#$%^&* etc.)
 */
export const MAX_PASSWORD_LENGTH = 128;

const TEMP_PASSWORD_UPPER = "ABCDEFGHJKLMNPQRSTUVWXYZ";
const TEMP_PASSWORD_LOWER = "abcdefghijkmnopqrstuvwxyz";
const TEMP_PASSWORD_DIGITS = "23456789";
const TEMP_PASSWORD_SPECIAL = "!@#$%&*?";
const TEMP_PASSWORD_ALL = `${TEMP_PASSWORD_UPPER}${TEMP_PASSWORD_LOWER}${TEMP_PASSWORD_DIGITS}${TEMP_PASSWORD_SPECIAL}`;

/**
 * Generates a cryptographically random temporary password meeting all complexity rules.
 */
export function generateTemporaryPassword(length = 12): string {
  const targetLength = Math.max(8, Math.min(length, MAX_PASSWORD_LENGTH));
  const chars = [
    TEMP_PASSWORD_UPPER[randomInt(TEMP_PASSWORD_UPPER.length)],
    TEMP_PASSWORD_LOWER[randomInt(TEMP_PASSWORD_LOWER.length)],
    TEMP_PASSWORD_DIGITS[randomInt(TEMP_PASSWORD_DIGITS.length)],
    TEMP_PASSWORD_SPECIAL[randomInt(TEMP_PASSWORD_SPECIAL.length)],
  ];

  while (chars.length < targetLength) {
    chars.push(TEMP_PASSWORD_ALL[randomInt(TEMP_PASSWORD_ALL.length)]);
  }

  for (let i = chars.length - 1; i > 0; i -= 1) {
    const j = randomInt(i + 1);
    const tmp = chars[i];
    chars[i] = chars[j];
    chars[j] = tmp;
  }

  return chars.join("");
}

export interface PasswordValidationResult {
  isValid: boolean;
  error?: string;
}

export function validatePassword(password: string): PasswordValidationResult {
  if (!password || typeof password !== "string") {
    return {
      isValid: false,
      error: "Password is required.",
    };
  }

  if (password.length < 8) {
    return {
      isValid: false,
      error: "Password must be at least 8 characters long.",
    };
  }

  if (password.length > MAX_PASSWORD_LENGTH) {
    return {
      isValid: false,
      error: `Password must not exceed ${MAX_PASSWORD_LENGTH} characters.`,
    };
  }

  if (!/[A-Z]/.test(password)) {
    return {
      isValid: false,
      error: "Password must contain at least one uppercase letter (A-Z).",
    };
  }

  if (!/[a-z]/.test(password)) {
    return {
      isValid: false,
      error: "Password must contain at least one lowercase letter (a-z).",
    };
  }

  if (!/[0-9]/.test(password)) {
    return {
      isValid: false,
      error: "Password must contain at least one number (0-9).",
    };
  }

  if (!/[^A-Za-z0-9]/.test(password)) {
    return {
      isValid: false,
      error:
        "Password must contain at least one special character (e.g. !@#$%^&*).",
    };
  }

  return { isValid: true };
}
