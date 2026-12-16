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
  parseGoogleIdTokenClaims,
  signDriveOAuthState,
  verifyDriveOAuthState,
} from "../src/modules/google-drive/google-drive.crypto";
import {
  isRevokedDriveRefreshError,
  resolveDriveCallbackAccountState,
} from "../src/modules/google-drive/google-drive.service";
import {
  driveCallbackLimiter,
  setDriveNoStoreHeaders,
} from "../src/modules/google-drive/google-drive.routes";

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
  const userRoutesSrc = fs.readFileSync(
    path.resolve(process.cwd(), "src/modules/user/user.routes.ts"),
    "utf8",
  );
  const userCtrlSrc = fs.readFileSync(
    path.resolve(process.cwd(), "src/modules/user/user.controller.ts"),
    "utf8",
  );
  const userSchemaSrc = fs.readFileSync(
    path.resolve(process.cwd(), "src/modules/user/user.schema.ts"),
    "utf8",
  );
  for (const src of [userRoutesSrc, userCtrlSrc, userSvcSrc, userRepoSrc, userSchemaSrc]) {
    assert.equal(src.includes("google-drive-status"), false);
    assert.equal(src.includes("updateGoogleDriveConnectionStatus"), false);
    assert.equal(src.includes("updateGoogleDriveStatusSchema"), false);
  }
  assert.equal(driveServiceSrc.includes("Set GOOGLE_CLIENT_ID"), false);
  const configFn = driveServiceSrc.slice(
    driveServiceSrc.indexOf("function requireGoogleOAuthConfig"),
    driveServiceSrc.indexOf("export async function createDriveAuthUrlService"),
  );
  const thrownMatch = configFn.match(/throw new AppError\(([\s\S]*?)\);/);
  assert.ok(thrownMatch);
  assert.equal(thrownMatch[1].includes("GOOGLE_CLIENT_ID"), false);
  assert.equal(thrownMatch[1].includes("GOOGLE_CLIENT_SECRET"), false);
});

function makeUnsignedJwt(payload: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })).toString("base64url");
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `${header}.${body}.sig`;
}

test("parseGoogleIdTokenClaims validates iss, aud, exp, and email_verified", () => {
  const clientId = "12345.apps.googleusercontent.com";
  const nowSec = 1_700_000_000;

  assert.deepEqual(
    parseGoogleIdTokenClaims(
      makeUnsignedJwt({
        iss: "https://accounts.google.com",
        aud: clientId,
        exp: nowSec + 300,
        email: " student@gmail.com ",
        email_verified: true,
        name: " Student Name ",
        picture: "https://lh3.googleusercontent.com/a/avatar",
      }),
      clientId,
      nowSec,
    ),
    {
      email: "student@gmail.com",
      name: "Student Name",
      picture: "https://lh3.googleusercontent.com/a/avatar",
    },
  );

  assert.deepEqual(
    parseGoogleIdTokenClaims(
      makeUnsignedJwt({
        iss: "accounts.google.com",
        aud: clientId,
        exp: nowSec + 10,
        email: "alt@gmail.com",
        email_verified: false,
        name: "Unverified Email",
      }),
      clientId,
      nowSec,
    ),
    { name: "Unverified Email" },
  );

  assert.deepEqual(
    parseGoogleIdTokenClaims(
      makeUnsignedJwt({ iss: "https://evil.example.com", aud: clientId, exp: nowSec + 300, email: "a@b.com" }),
      clientId,
      nowSec,
    ),
    {},
  );
  assert.deepEqual(
    parseGoogleIdTokenClaims(
      makeUnsignedJwt({ iss: "https://accounts.google.com", aud: "other-client", exp: nowSec + 300, email: "a@b.com" }),
      clientId,
      nowSec,
    ),
    {},
  );
  assert.deepEqual(
    parseGoogleIdTokenClaims(
      makeUnsignedJwt({ iss: "https://accounts.google.com", aud: clientId, exp: nowSec - 120, email: "a@b.com" }),
      clientId,
      nowSec,
    ),
    {},
  );
  assert.deepEqual(parseGoogleIdTokenClaims("not-a-jwt", clientId, nowSec), {});
});

test("resolveDriveCallbackAccountState prevents same-account revocation and cross-account profile leakage", () => {
  const existing = {
    googleDriveEmail: "alpha@gmail.com",
    googleDriveName: "Alpha User",
    googleDriveAvatarUrl: "https://example.com/alpha.png",
    googleDriveRefreshTokenEnc: "v1:iv:tag:cipher",
  };

  // Reconnecting same account: NEVER revoke previous token (even though new ciphertext differs)
  const sameReconnect = resolveDriveCallbackAccountState(
    existing,
    { email: "ALPHA@gmail.com" },
    "new-refresh-token",
  );
  assert.equal(sameReconnect.isSameAccount, true);
  assert.equal(sameReconnect.shouldRevokePreviousToken, false);
  assert.equal(sameReconnect.name, "Alpha User");
  assert.equal(sameReconnect.avatarUrl, "https://example.com/alpha.png");

  // Switching to a different account with missing name/avatar: revoke old token, do NOT inherit Alpha's profile
  const crossSwitch = resolveDriveCallbackAccountState(
    existing,
    { email: "beta@gmail.com" },
    "beta-refresh-token",
  );
  assert.equal(crossSwitch.isSameAccount, false);
  assert.equal(crossSwitch.shouldRevokePreviousToken, true);
  assert.equal(crossSwitch.reuseExistingRefreshToken, false);
  assert.equal(crossSwitch.email, "beta@gmail.com");
  assert.equal(crossSwitch.name, null);
  assert.equal(crossSwitch.avatarUrl, null);

  // Unknown new email: do NOT revoke previous token and do NOT inherit Alpha's email/token
  const unknownEmail = resolveDriveCallbackAccountState(
    existing,
    {},
    undefined,
  );
  assert.equal(unknownEmail.isSameAccount, false);
  assert.equal(unknownEmail.shouldRevokePreviousToken, false);
  assert.equal(unknownEmail.reuseExistingRefreshToken, false);
  assert.equal(unknownEmail.email, null);

  // Same account with omitted refresh_token reuses existing encrypted token
  const sameNoNewRefresh = resolveDriveCallbackAccountState(
    existing,
    { email: "alpha@gmail.com", name: "Alpha Updated" },
    undefined,
  );
  assert.equal(sameNoNewRefresh.reuseExistingRefreshToken, true);
  assert.equal(sameNoNewRefresh.name, "Alpha Updated");
});

test("isRevokedDriveRefreshError, setDriveNoStoreHeaders, and NAT-safe driveCallbackLimiter", async () => {
  assert.equal(isRevokedDriveRefreshError("invalid_grant"), true);
  assert.equal(isRevokedDriveRefreshError("invalid_token"), true);
  assert.equal(isRevokedDriveRefreshError("invalid_client"), false);
  assert.equal(isRevokedDriveRefreshError(undefined), false);

  const headers: Record<string, string> = {};
  let nextCalled = false;
  setDriveNoStoreHeaders(
    {} as any,
    {
      setHeader(name: string, value: string) {
        headers[name] = value;
      },
    } as any,
    () => {
      nextCalled = true;
    },
  );
  assert.equal(nextCalled, true);
  assert.equal(headers["Cache-Control"], "private, no-store");
  assert.equal(headers["Pragma"], "no-cache");

  // driveCallbackLimiter allows > 30 callbacks behind shared campus Wi-Fi NAT
  let lastCode = 0;
  for (let i = 0; i < 35; i += 1) {
    await new Promise<void>((resolve) => {
      const res = {
        setHeader: () => res,
        status: (code: number) => {
          lastCode = code;
          return res;
        },
        json: () => {
          resolve();
          return res;
        },
      } as any;
      (driveCallbackLimiter as any)(
        { ip: "203.0.113.99", headers: {}, app: { get: () => false } },
        res,
        () => resolve(),
      );
    });
  }
  assert.equal(lastCode, 0);
});
