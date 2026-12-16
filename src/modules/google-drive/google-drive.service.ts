import crypto from "node:crypto";
import { envConfig } from "../../config/env";
import { appCache } from "../../lib/cache";
import { AppError } from "../../utils/AppError";
import {
  appendHashParams,
  createPkcePair,
  decryptDriveToken,
  encryptDriveToken,
  isAllowedDriveReturnUrl,
  parseGoogleIdTokenClaims,
  signDriveOAuthState,
  verifyDriveOAuthState,
} from "./google-drive.crypto";
import * as driveRepo from "./google-drive.repository";

const GOOGLE_OAUTH_SCOPE =
  "https://www.googleapis.com/auth/drive.file email profile openid";
const OAUTH_STATE_TTL_MS = 10 * 60 * 1000;
const GOOGLE_TOKEN_ENDPOINT = "https://oauth2.googleapis.com/token";
const GOOGLE_USERINFO_ENDPOINT =
  "https://www.googleapis.com/oauth2/v3/userinfo";
const GOOGLE_REVOKE_ENDPOINT = "https://oauth2.googleapis.com/revoke";
const OAUTH_HTTP_TIMEOUT_MS = 15_000;

interface GoogleTokenResponse {
  access_token?: string;
  expires_in?: number;
  refresh_token?: string;
  id_token?: string;
  error?: string;
}

interface GoogleUserInfoResponse {
  email?: string;
  name?: string;
  picture?: string;
}

export interface ExistingDriveAccountState {
  googleDriveEmail: string | null;
  googleDriveName: string | null;
  googleDriveAvatarUrl: string | null;
  googleDriveRefreshTokenEnc: string | null;
}

export interface VerifiedGoogleProfile {
  email?: string;
  name?: string;
  picture?: string;
}

export function isRevokedDriveRefreshError(errorCode?: string): boolean {
  return errorCode === "invalid_grant" || errorCode === "invalid_token";
}

export function resolveDriveCallbackAccountState(
  existing: ExistingDriveAccountState | null,
  verifiedProfile: VerifiedGoogleProfile,
  newRefreshToken?: string,
): {
  isSameAccount: boolean;
  reuseExistingRefreshToken: boolean;
  shouldRevokePreviousToken: boolean;
  email: string | null;
  name: string | null;
  avatarUrl: string | null;
} {
  const prevEmail = existing?.googleDriveEmail?.trim().toLowerCase() || null;
  const nextEmail = verifiedProfile.email?.trim().toLowerCase() || null;
  const isSameAccount = Boolean(prevEmail && nextEmail && prevEmail === nextEmail);
  const reuseExistingRefreshToken = Boolean(
    !newRefreshToken && existing?.googleDriveRefreshTokenEnc && isSameAccount,
  );
  // Revoking a Google refresh token revokes the entire grant for (client_id, Google user),
  // so only revoke the prior token when switching to a confirmed different Google account.
  const shouldRevokePreviousToken = Boolean(
    existing?.googleDriveRefreshTokenEnc &&
      newRefreshToken &&
      prevEmail &&
      nextEmail &&
      !isSameAccount,
  );

  const verifiedEmail = verifiedProfile.email?.trim() || null;
  const verifiedName = verifiedProfile.name?.trim() || null;
  const verifiedPicture = verifiedProfile.picture?.trim() || null;

  return {
    isSameAccount,
    reuseExistingRefreshToken,
    shouldRevokePreviousToken,
    email: isSameAccount
      ? (verifiedEmail ?? existing?.googleDriveEmail ?? null)
      : verifiedEmail,
    name: isSameAccount
      ? (verifiedName ?? existing?.googleDriveName ?? null)
      : verifiedName,
    avatarUrl: isSameAccount
      ? (verifiedPicture ?? existing?.googleDriveAvatarUrl ?? null)
      : verifiedPicture,
  };
}

async function fetchWithTimeout(
  url: string,
  init: RequestInit = {},
  timeoutMs: number = OAUTH_HTTP_TIMEOUT_MS,
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

export function resolveGoogleDriveRedirectUri(): string {
  const explicit = envConfig.GOOGLE_DRIVE_REDIRECT_URI.trim().replace(
    /\/+$/,
    "",
  );
  if (explicit) return explicit;
  return `${envConfig.BETTER_AUTH_URL.replace(/\/+$/, "")}/api/google-drive/callback`;
}

function requireGoogleOAuthConfig(): {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
} {
  const clientId = envConfig.GOOGLE_CLIENT_ID.trim();
  const clientSecret = envConfig.GOOGLE_CLIENT_SECRET.trim();
  if (!clientId || !clientSecret) {
    console.error("[GoogleDrive] OAuth credentials are not configured.");
    throw new AppError("Google Drive integration is currently unavailable.", 503);
  }
  return {
    clientId,
    clientSecret,
    redirectUri: resolveGoogleDriveRedirectUri(),
  };
}

export async function createDriveAuthUrlService(
  userId: string,
  returnUrl: string,
): Promise<{ authUrl: string; redirectUri: string }> {
  const { clientId, redirectUri } = requireGoogleOAuthConfig();
  const allowDevUrls =
    envConfig.NODE_ENV !== "production" ||
    envConfig.ALLOW_DEV_DRIVE_REDIRECTS === "true";

  if (
    !isAllowedDriveReturnUrl(returnUrl, {
      frontendUrl: envConfig.FRONTEND_URL,
      trustedOrigins: envConfig.TRUSTED_ORIGINS,
      allowDevUrls,
    })
  ) {
    throw new AppError("Invalid Google Drive return URL.", 400);
  }

  const { codeVerifier, codeChallenge } = createPkcePair();
  const state = signDriveOAuthState(
    {
      userId,
      returnUrl: returnUrl.trim(),
      nonce: crypto.randomBytes(16).toString("hex"),
      exp: Date.now() + OAUTH_STATE_TTL_MS,
      codeVerifierEnc: encryptDriveToken(
        codeVerifier,
        envConfig.BETTER_AUTH_SECRET,
      ),
    },
    envConfig.BETTER_AUTH_SECRET,
  );

  const authParams = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    response_type: "code",
    access_type: "offline",
    prompt: "select_account consent",
    include_granted_scopes: "true",
    code_challenge: codeChallenge,
    code_challenge_method: "S256",
    scope: GOOGLE_OAUTH_SCOPE,
    state,
  });

  return {
    authUrl: `https://accounts.google.com/o/oauth2/v2/auth?${authParams.toString()}`,
    redirectUri,
  };
}

async function fetchGoogleUserInfoBestEffort(
  accessToken: string,
): Promise<GoogleUserInfoResponse> {
  try {
    const res = await fetchWithTimeout(
      GOOGLE_USERINFO_ENDPOINT,
      {
        headers: { Authorization: `Bearer ${accessToken}` },
      },
      10_000,
    );
    if (!res.ok) return {};
    return (await res.json()) as GoogleUserInfoResponse;
  } catch {
    return {};
  }
}

export async function handleDriveOAuthCallbackService(params: {
  code?: string;
  state?: string;
  error?: string;
  errorDescription?: string;
}): Promise<{ redirectUrl: string | null; errorMessage?: string }> {
  const statePayload = params.state
    ? verifyDriveOAuthState(params.state, envConfig.BETTER_AUTH_SECRET)
    : null;

  if (!statePayload) {
    return {
      redirectUrl: null,
      errorMessage:
        "Google Drive authorization session expired. Please return to the app and try again.",
    };
  }

  const allowDevUrls =
    envConfig.NODE_ENV !== "production" ||
    envConfig.ALLOW_DEV_DRIVE_REDIRECTS === "true";

  if (
    !isAllowedDriveReturnUrl(statePayload.returnUrl, {
      frontendUrl: envConfig.FRONTEND_URL,
      trustedOrigins: envConfig.TRUSTED_ORIGINS,
      allowDevUrls,
    })
  ) {
    return {
      redirectUrl: null,
      errorMessage: "Invalid Google Drive callback destination.",
    };
  }

  const nonceKey = `gdrive:oauth:nonce:${statePayload.nonce}`;
  if (appCache.get<boolean>(nonceKey)) {
    return {
      redirectUrl: null,
      errorMessage:
        "This Google Drive authorization link has already been used. Please return to the app and try again.",
    };
  }
  const nonceAccepted = await driveRepo.consumeDriveOAuthNonce(
    nonceKey,
    new Date(Math.max(statePayload.exp, Date.now() + 60_000)),
  );
  if (!nonceAccepted) {
    return {
      redirectUrl: null,
      errorMessage:
        "This Google Drive authorization link has already been used. Please return to the app and try again.",
    };
  }
  const ttlSeconds = Math.max(
    60,
    Math.ceil((statePayload.exp - Date.now()) / 1000),
  );
  appCache.set(nonceKey, true, ttlSeconds);

  if (params.error || !params.code) {
    const isCancelled = params.error === "access_denied" || !params.code;
    return {
      redirectUrl: appendHashParams(statePayload.returnUrl, {
        drive_error: isCancelled
          ? "Google Drive authorization was cancelled."
          : "Google Drive authorization could not be completed.",
      }),
    };
  }

  const existing = await driveRepo.getUserDriveCredentials(statePayload.userId);
  if (!existing || existing.isRestricted || !existing.emailVerified) {
    return {
      redirectUrl: appendHashParams(statePayload.returnUrl, {
        drive_error:
          "Your UniCompanion account is not eligible to connect Google Drive.",
      }),
    };
  }

  let codeVerifier: string;
  try {
    codeVerifier = decryptDriveToken(
      statePayload.codeVerifierEnc,
      envConfig.BETTER_AUTH_SECRET,
    );
  } catch {
    return {
      redirectUrl: null,
      errorMessage:
        "Google Drive authorization state is invalid. Please try connecting again.",
    };
  }

  let config: ReturnType<typeof requireGoogleOAuthConfig>;
  try {
    config = requireGoogleOAuthConfig();
  } catch {
    return {
      redirectUrl: appendHashParams(statePayload.returnUrl, {
        drive_error: "Google Drive integration is temporarily unavailable.",
      }),
    };
  }

  let tokenData: GoogleTokenResponse;
  try {
    const tokenRes = await fetchWithTimeout(GOOGLE_TOKEN_ENDPOINT, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        code: params.code,
        client_id: config.clientId,
        client_secret: config.clientSecret,
        redirect_uri: config.redirectUri,
        grant_type: "authorization_code",
        code_verifier: codeVerifier,
      }).toString(),
    });
    tokenData = (await tokenRes.json()) as GoogleTokenResponse;
    if (!tokenRes.ok || !tokenData.access_token) {
      console.error("[GoogleDrive] Token exchange failed", {
        status: tokenRes.status,
        errorCode: tokenData.error ?? "unknown",
      });
      return {
        redirectUrl: appendHashParams(statePayload.returnUrl, {
          drive_error:
            "Could not complete Google Drive authorization. Please try again.",
        }),
      };
    }
  } catch {
    return {
      redirectUrl: appendHashParams(statePayload.returnUrl, {
        drive_error: "Timed out connecting to Google. Please try again.",
      }),
    };
  }

  const idTokenClaims = parseGoogleIdTokenClaims(
    tokenData.id_token,
    config.clientId,
  );
  const userInfo = await fetchGoogleUserInfoBestEffort(tokenData.access_token);
  const verifiedProfile: VerifiedGoogleProfile = {
    email: userInfo.email?.trim() || idTokenClaims.email,
    name: userInfo.name?.trim() || idTokenClaims.name,
    picture: userInfo.picture?.trim() || idTokenClaims.picture,
  };

  const accountState = resolveDriveCallbackAccountState(
    existing,
    verifiedProfile,
    tokenData.refresh_token,
  );

  let encryptedRefreshToken: string | null = null;
  if (tokenData.refresh_token) {
    encryptedRefreshToken = encryptDriveToken(
      tokenData.refresh_token,
      envConfig.BETTER_AUTH_SECRET,
    );
  } else if (
    accountState.reuseExistingRefreshToken &&
    existing?.googleDriveRefreshTokenEnc
  ) {
    encryptedRefreshToken = existing.googleDriveRefreshTokenEnc;
  }

  if (!encryptedRefreshToken) {
    return {
      redirectUrl: appendHashParams(statePayload.returnUrl, {
        drive_error:
          "Google did not issue a refresh token. Please remove UniCompanion access in your Google Account security settings and reconnect.",
      }),
    };
  }

  const previousEncryptedRefreshToken =
    existing?.googleDriveRefreshTokenEnc ?? null;

  await driveRepo.saveUserDriveConnection(statePayload.userId, {
    email: accountState.email,
    name: accountState.name,
    avatarUrl: accountState.avatarUrl,
    encryptedRefreshToken,
  });
  appCache.delPattern(/^hub:/);

  if (accountState.shouldRevokePreviousToken && previousEncryptedRefreshToken) {
    void revokeEncryptedDriveTokenBestEffort(previousEncryptedRefreshToken);
  }

  return {
    redirectUrl: appendHashParams(statePayload.returnUrl, {
      drive_connected: "1",
      ...(accountState.email ? { email: accountState.email } : {}),
    }),
  };
}

export async function getDriveConnectionStatusService(userId: string) {
  const row = await driveRepo.getUserDriveCredentials(userId);
  const isConnected = Boolean(
    row?.googleDriveConnected && row?.googleDriveRefreshTokenEnc,
  );
  return {
    isConnected,
    email: isConnected ? (row?.googleDriveEmail ?? null) : null,
    name: isConnected ? (row?.googleDriveName ?? null) : null,
    avatarUrl: isConnected ? (row?.googleDriveAvatarUrl ?? null) : null,
  };
}

export async function mintFreshDriveAccessTokenService(userId: string) {
  const row = await driveRepo.getUserDriveCredentials(userId);
  if (!row?.googleDriveRefreshTokenEnc) {
    if (row?.googleDriveConnected) {
      await driveRepo.clearUserDriveConnection(userId);
      appCache.delPattern(/^hub:/);
    }
    return { connected: false as const, revoked: false };
  }

  const { clientId, clientSecret } = requireGoogleOAuthConfig();

  let refreshToken: string;
  try {
    refreshToken = decryptDriveToken(
      row.googleDriveRefreshTokenEnc,
      envConfig.BETTER_AUTH_SECRET,
    );
  } catch {
    await driveRepo.clearUserDriveConnection(userId);
    appCache.delPattern(/^hub:/);
    return { connected: false as const, revoked: true };
  }

  let res: Response;
  try {
    res = await fetchWithTimeout(GOOGLE_TOKEN_ENDPOINT, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: clientId,
        client_secret: clientSecret,
        grant_type: "refresh_token",
        refresh_token: refreshToken,
      }).toString(),
    });
  } catch (err) {
    console.error("[GoogleDrive] Token refresh request failed", {
      userId,
      errorName: err instanceof Error ? err.name : "unknown",
    });
    throw new AppError("Could not reach Google Drive. Please try again.", 502);
  }

  const data = (await res.json().catch(() => ({}))) as GoogleTokenResponse;

  if (!res.ok || !data.access_token) {
    if (isRevokedDriveRefreshError(data.error)) {
      await driveRepo.clearUserDriveConnection(userId);
      appCache.delPattern(/^hub:/);
      return { connected: false as const, revoked: true };
    }
    console.error("[GoogleDrive] Token refresh failed", {
      userId,
      status: res.status,
      errorCode: data.error ?? "unknown",
    });
    throw new AppError(
      "Could not refresh Google Drive access token. Please try again.",
      502,
    );
  }

  if (data.refresh_token && data.refresh_token !== refreshToken) {
    await driveRepo.saveUserDriveConnection(userId, {
      email: row.googleDriveEmail ?? null,
      name: row.googleDriveName ?? null,
      avatarUrl: row.googleDriveAvatarUrl ?? null,
      encryptedRefreshToken: encryptDriveToken(
        data.refresh_token,
        envConfig.BETTER_AUTH_SECRET,
      ),
    });
  }

  return {
    connected: true as const,
    accessToken: data.access_token,
    expiresAt: Date.now() + (Number(data.expires_in) || 3600) * 1000,
    email: row.googleDriveEmail ?? null,
    name: row.googleDriveName ?? null,
    avatarUrl: row.googleDriveAvatarUrl ?? null,
  };
}

export async function revokeEncryptedDriveTokenBestEffort(
  encryptedRefreshToken?: string | null,
): Promise<void> {
  if (!encryptedRefreshToken) return;
  try {
    const refreshToken = decryptDriveToken(
      encryptedRefreshToken,
      envConfig.BETTER_AUTH_SECRET,
    );
    await fetchWithTimeout(
      GOOGLE_REVOKE_ENDPOINT,
      {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ token: refreshToken }).toString(),
      },
      5_000,
    );
  } catch {
    // Best-effort revocation; local connection or account cleanup must still succeed.
  }
}

export async function disconnectDriveService(userId: string) {
  const row = await driveRepo.getUserDriveCredentials(userId);
  await revokeEncryptedDriveTokenBestEffort(row?.googleDriveRefreshTokenEnc);

  await driveRepo.clearUserDriveConnection(userId);
  appCache.delPattern(/^hub:/);
  return { disconnected: true };
}
