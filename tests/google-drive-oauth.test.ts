import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

process.env.DATABASE_URL ??= "postgresql://user:pass@localhost:5432/testdb";
process.env.DIRECT_URL ??= "postgresql://user:pass@localhost:5432/testdb";
process.env.BETTER_AUTH_SECRET ??= "test-secret-minimum-32-characters-long";
process.env.BETTER_AUTH_URL ??= "http://localhost:5000";
process.env.FRONTEND_URL ??= "http://localhost:8081";
process.env.BREVO_API_KEY ??= "test-brevo-key";
process.env.EMAIL_FROM ??= "no-reply@example.com";
process.env.NODE_ENV ??= "test";

import {
  appendHashParams,
  createPkcePair,
  decryptDriveToken,
  encryptDriveToken,
  isAllowedDriveReturnUrl,
  signDriveOAuthState,
  verifyDriveOAuthState,
} from "../src/modules/google-drive/google-drive.crypto";

const TEST_SECRET = "super-secret-better-auth-key-32-chars-minimum";

test("encryptDriveToken and decryptDriveToken round-trip AES-256-GCM and reject tampering", () => {
  const token = "1//0gExampleGoogleRefreshToken_987654321";
  const encrypted = encryptDriveToken(token, TEST_SECRET);

  assert.equal(encrypted.startsWith("v1:"), true);
  assert.notEqual(encrypted.includes(token), true);
  assert.equal(decryptDriveToken(encrypted, TEST_SECRET), token);

  assert.throws(() => decryptDriveToken(encrypted, "wrong-secret"));

  const tampered = encrypted.slice(0, -2) + (encrypted.endsWith("00") ? "ff" : "00");
  assert.throws(() => decryptDriveToken(tampered, TEST_SECRET));
});

test("signDriveOAuthState and verifyDriveOAuthState validate HMAC signatures, PKCE verifier, and expiry", () => {
  const now = 1_700_000_000_000;
  const state = signDriveOAuthState(
    {
      userId: "user-123",
      returnUrl: "smuct-unicompanion://oauth/google-drive",
      nonce: "abc123",
      exp: now + 60_000,
      codeVerifierEnc: "v1:encrypted-pkce-verifier",
    },
    TEST_SECRET,
  );

  const valid = verifyDriveOAuthState(state, TEST_SECRET, now + 10_000);
  assert.equal(valid?.userId, "user-123");
  assert.equal(valid?.returnUrl, "smuct-unicompanion://oauth/google-drive");
  assert.equal(valid?.codeVerifierEnc, "v1:encrypted-pkce-verifier");

  const missingPkceState = signDriveOAuthState(
    {
      userId: "user-123",
      returnUrl: "smuct-unicompanion://oauth/google-drive",
      nonce: "abc123",
      exp: now + 60_000,
      codeVerifierEnc: "",
    },
    TEST_SECRET,
  );
  assert.equal(verifyDriveOAuthState(missingPkceState, TEST_SECRET, now), null);

  assert.equal(verifyDriveOAuthState(state, TEST_SECRET, now + 60_001), null);
  assert.equal(verifyDriveOAuthState(state, "other-secret", now), null);
  assert.equal(verifyDriveOAuthState(`${state}x`, TEST_SECRET, now), null);
});

test("isAllowedDriveReturnUrl permits APK, Expo Go LAN/tunnel, and configured web origins only", () => {
  const opts = {
    frontendUrl: "https://unicompanion.example.com",
    trustedOrigins: "https://admin.example.com",
  };

  assert.equal(
    isAllowedDriveReturnUrl("smuct-unicompanion://oauth/google-drive", opts),
    true,
  );
  assert.equal(
    isAllowedDriveReturnUrl("exp://192.168.0.104:8081/--/oauth/google-drive", opts),
    true,
  );
  assert.equal(
    isAllowedDriveReturnUrl("exp://10.0.2.2:8081/--/oauth/google-drive", opts),
    true,
  );
  assert.equal(
    isAllowedDriveReturnUrl("exp://u123.anonymous.exp.direct/--/oauth/google-drive", opts),
    true,
  );
  assert.equal(
    isAllowedDriveReturnUrl("http://localhost:8081/oauth/google-drive", opts),
    true,
  );
  assert.equal(
    isAllowedDriveReturnUrl("https://unicompanion.example.com/oauth/google-drive", opts),
    true,
  );

  assert.equal(isAllowedDriveReturnUrl("https://evil.example.com/steal", opts), false);
  assert.equal(isAllowedDriveReturnUrl("exp://evil.example.com/--/steal", opts), false);
  assert.equal(isAllowedDriveReturnUrl("javascript:alert(1)", opts), false);
  assert.equal(isAllowedDriveReturnUrl("smuct-unicompanion://admin", opts), false);
  assert.equal(
    isAllowedDriveReturnUrl("exp://192.168.0.104:8081/--/other-route", opts),
    false,
  );
  assert.equal(
    isAllowedDriveReturnUrl("https://unicompanion.example.com/other", opts),
    false,
  );
  assert.equal(
    isAllowedDriveReturnUrl("https://user:pass@unicompanion.example.com/oauth/google-drive", opts),
    false,
  );

  // Production guard: exp:// and http://localhost are rejected when allowDevUrls is false
  const prodOpts = { ...opts, allowDevUrls: false };
  assert.equal(
    isAllowedDriveReturnUrl("smuct-unicompanion://oauth/google-drive", prodOpts),
    true,
  );
  assert.equal(
    isAllowedDriveReturnUrl("https://unicompanion.example.com/oauth/google-drive", prodOpts),
    true,
  );
  assert.equal(
    isAllowedDriveReturnUrl("exp://192.168.0.104:8081/--/oauth/google-drive", prodOpts),
    false,
  );
  assert.equal(
    isAllowedDriveReturnUrl("http://localhost:8081/oauth/google-drive", prodOpts),
    false,
  );
});

test("appendHashParams appends OAuth callback params without losing path or existing hash", () => {
  assert.equal(
    appendHashParams("smuct-unicompanion://oauth/google-drive", {
      drive_connected: "1",
      email: "student@example.com",
    }),
    "smuct-unicompanion://oauth/google-drive#drive_connected=1&email=student%40example.com",
  );
});

test("createPkcePair and Batch 1 Drive OAuth hardening guards hold across service, controller, and user lifecycle", () => {
  const pair1 = createPkcePair();
  const pair2 = createPkcePair();
  assert.equal(pair1.codeVerifier.length >= 43, true);
  assert.equal(pair1.codeChallenge.length >= 43, true);
  assert.notEqual(pair1.codeVerifier, pair1.codeChallenge);
  assert.notEqual(pair1.codeVerifier, pair2.codeVerifier);

  const driveServiceSrc = fs.readFileSync(
    path.resolve(process.cwd(), "src/modules/google-drive/google-drive.service.ts"),
    "utf8",
  );
  assert.equal(driveServiceSrc.includes("code_challenge_method"), true);
  assert.equal(driveServiceSrc.includes("code_verifier"), true);
  assert.equal(driveServiceSrc.includes("gdrive:oauth:nonce:"), true);
  assert.equal(driveServiceSrc.includes("existing.isRestricted"), true);
  assert.equal(driveServiceSrc.includes("existing.emailVerified"), true);
  assert.equal(driveServiceSrc.includes("consumeDriveOAuthNonce"), true);
  assert.equal(driveServiceSrc.includes("error_description"), false);
  assert.equal(driveServiceSrc.includes("revokeEncryptedDriveTokenBestEffort"), true);
  assert.equal(driveServiceSrc.includes('prompt: "select_account consent"'), true);

  const driveRepoSrc = fs.readFileSync(
    path.resolve(process.cwd(), "src/modules/google-drive/google-drive.repository.ts"),
    "utf8",
  );
  assert.equal(driveRepoSrc.includes("emailVerified: true"), true);
  assert.equal(driveRepoSrc.includes("pg_advisory_xact_lock"), true);

  const driveControllerSrc = fs.readFileSync(
    path.resolve(process.cwd(), "src/modules/google-drive/google-drive.controller.ts"),
    "utf8",
  );
  assert.equal(driveControllerSrc.includes("applyHtmlSecurityHeaders"), true);
  assert.equal(driveControllerSrc.includes('setHeader("Referrer-Policy", "no-referrer")'), true);

  const userSvcSrc = fs.readFileSync(
    path.resolve(process.cwd(), "src/modules/user/user.service.ts"),
    "utf8",
  );
  assert.equal(userSvcSrc.includes("revokeEncryptedDriveTokenBestEffort"), true);

  const userRepoSrc = fs.readFileSync(
    path.resolve(process.cwd(), "src/modules/user/user.repository.ts"),
    "utf8",
  );
  const statusFn = userRepoSrc.slice(
    userRepoSrc.indexOf("export const updateGoogleDriveConnectionStatus"),
    userRepoSrc.indexOf("export const setUserRestrictedById"),
  );
  assert.equal(statusFn.includes("googleDriveRefreshTokenEnc: null"), false);
});
