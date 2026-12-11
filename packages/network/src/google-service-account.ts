// Google Cloud access tokens from a service account key, for Google APIs that
// take no long-lived key (Vertex AI's OpenAI-compatible endpoint). The key
// signs a short assertion that Google's token endpoint exchanges for a
// one-hour access token.

import { createHash, createPrivateKey, createSign, type KeyObject } from "node:crypto";

/** The scope Vertex AI and the other Google Cloud APIs accept. */
export const GOOGLE_CLOUD_PLATFORM_SCOPE = "https://www.googleapis.com/auth/cloud-platform";
/**
 * Google's token endpoint. A key file names its own `token_uri`; it is not
 * used, so a crafted key file can't send a signed assertion anywhere else.
 */
export const GOOGLE_OAUTH_TOKEN_URL = "https://oauth2.googleapis.com/token";

export type GoogleServiceAccountCredentialConfig = {
  /** The service account's email address (`client_email` in its key file). */
  clientEmail: string;
  /** The PEM private key (`private_key` in its key file). */
  privateKey: string;
  /** The key's ID (`private_key_id`), sent as the assertion's `kid` when known. */
  privateKeyId?: string | null | undefined;
};

export type GoogleServiceAccountTokenErrorReason =
  | "invalid_key"
  | "network"
  | "rejected"
  | "unavailable";

/**
 * A token request that failed. The message names only Google's error code,
 * never its description or any part of the key.
 */
export class GoogleServiceAccountTokenError extends Error {
  readonly reason: GoogleServiceAccountTokenErrorReason;
  readonly retryable: boolean;
  /** Google's `error` code, such as `invalid_grant`, when it sent one. */
  readonly code: string | null;

  constructor(
    message: string,
    options: {
      reason: GoogleServiceAccountTokenErrorReason;
      retryable: boolean;
      code?: string | null;
    },
  ) {
    super(message);
    this.name = "GoogleServiceAccountTokenError";
    this.reason = options.reason;
    this.retryable = options.retryable;
    this.code = options.code ?? null;
  }
}

/**
 * A cached access token. Calling it returns a token that stays valid for at
 * least the refresh margin; `discard` drops a token Google refused, so the
 * next call signs in again (a token other than the cached one is ignored, so
 * concurrent refusals of an old token cannot evict a new one).
 */
export type GoogleAccessTokenSource = {
  (): Promise<string>;
  discard(token: string): void;
};

export type GoogleAccessTokenSourceOptions = {
  fetch?: (input: string, init: RequestInit) => Promise<Response>;
  now?: () => number;
  scope?: string;
  requestTimeoutMilliseconds?: number;
};

/** Refresh this long before expiry, or at half the lifetime of a shorter-lived token. */
const REFRESH_MARGIN_MILLISECONDS = 5 * 60_000;
/** A cached token is still sent this close to expiry while a refresh is failing. */
const EXPIRY_SKEW_MILLISECONDS = 60_000;
/** While a still-valid token is cached, a failed refresh is retried after this long. */
const FAILED_REFRESH_BACKOFF_MILLISECONDS = 30_000;
const DEFAULT_REQUEST_TIMEOUT_MILLISECONDS = 30_000;
/** How long the signed assertion itself is valid; Google allows at most an hour. */
const ASSERTION_LIFETIME_SECONDS = 3_600;

const base64Url = (value: string | Buffer) => Buffer.from(value).toString("base64url");

/**
 * Access tokens from one service account key, cached until shortly before
 * they expire. Concurrent callers share one token request.
 */
export function createGoogleServiceAccountAccessTokenSource(
  config: GoogleServiceAccountCredentialConfig,
  options: GoogleAccessTokenSourceOptions = {},
): GoogleAccessTokenSource {
  const request =
    options.fetch ?? ((input: string, init: RequestInit) => globalThis.fetch(input, init));
  const now = options.now ?? (() => Date.now());
  const scope = options.scope ?? GOOGLE_CLOUD_PLATFORM_SCOPE;
  const timeout = options.requestTimeoutMilliseconds ?? DEFAULT_REQUEST_TIMEOUT_MILLISECONDS;
  let cached: { token: string; refreshAt: number; expiresAt: number } | null = null;
  let retryAfter = 0;
  let pending: Promise<string> | null = null;
  let signingKey: KeyObject | null = null;

  function assertion(issuedAtSeconds: number): string {
    try {
      signingKey ??= createPrivateKey(config.privateKey);
      const header = {
        alg: "RS256",
        typ: "JWT",
        ...(config.privateKeyId ? { kid: config.privateKeyId } : {}),
      };
      const claims = {
        iss: config.clientEmail,
        scope,
        aud: GOOGLE_OAUTH_TOKEN_URL,
        iat: issuedAtSeconds,
        exp: issuedAtSeconds + ASSERTION_LIFETIME_SECONDS,
      };
      const unsigned = `${base64Url(JSON.stringify(header))}.${base64Url(JSON.stringify(claims))}`;
      return `${unsigned}.${createSign("RSA-SHA256").update(unsigned).sign(signingKey).toString("base64url")}`;
    } catch {
      throw new GoogleServiceAccountTokenError("The service account key could not be read", {
        reason: "invalid_key",
        retryable: false,
      });
    }
  }

  async function requestToken(): Promise<string> {
    const requestedAt = now();
    const body = new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion: assertion(Math.floor(requestedAt / 1_000)),
    });
    let response: Response;
    try {
      response = await request(GOOGLE_OAUTH_TOKEN_URL, {
        method: "POST",
        redirect: "error",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: body.toString(),
        signal: AbortSignal.timeout(timeout),
      });
    } catch {
      throw new GoogleServiceAccountTokenError("Could not reach Google's sign-in service", {
        reason: "network",
        retryable: true,
      });
    }
    const json = (await response.json().catch(() => null)) as {
      access_token?: unknown;
      expires_in?: unknown;
      error?: unknown;
    } | null;
    if (!response.ok || typeof json?.access_token !== "string" || !json.access_token) {
      const code =
        typeof json?.error === "string" && /^[a-z_]{1,64}$/u.test(json.error) ? json.error : null;
      const unavailable = response.ok || response.status >= 500 || response.status === 429;
      throw new GoogleServiceAccountTokenError(
        `Google refused a token (${code ?? `HTTP ${response.status}`})`,
        {
          reason: unavailable ? "unavailable" : "rejected",
          retryable: unavailable,
          code,
        },
      );
    }
    const seconds = typeof json.expires_in === "number" ? json.expires_in : Number(json.expires_in);
    const lifetime = Number.isFinite(seconds) && seconds > 0 ? seconds * 1_000 : 0;
    cached = {
      token: json.access_token,
      expiresAt: requestedAt + lifetime,
      refreshAt: requestedAt + lifetime - Math.min(REFRESH_MARGIN_MILLISECONDS, lifetime / 2),
    };
    retryAfter = 0;
    return json.access_token;
  }

  function shared(): Promise<string> {
    pending ??= requestToken().finally(() => {
      pending = null;
    });
    return pending;
  }

  const source = (async () => {
    const current = cached;
    const at = now();
    if (current && at < current.refreshAt) return current.token;
    const usable = current && at < current.expiresAt - EXPIRY_SKEW_MILLISECONDS;
    // A refresh that just failed is not retried on every call while the
    // cached token still works.
    if (usable && at < retryAfter) return current.token;
    try {
      return await shared();
    } catch (error) {
      if (!usable) throw error;
      retryAfter = now() + FAILED_REFRESH_BACKOFF_MILLISECONDS;
      return current.token;
    }
  }) as GoogleAccessTokenSource;
  source.discard = (token: string) => {
    if (cached?.token !== token) return;
    cached = null;
    retryAfter = 0;
  };
  return source;
}

const SHARED_SOURCE_LIMIT = 256;
const sharedSources = new Map<string, GoogleAccessTokenSource>();

/**
 * One process-wide token source per exact key, so concurrent turns and model
 * calls with the same service account share its token. The cache key is a
 * digest of the whole credential (the private key included), so a caller gets
 * a cached token only by presenting the same key, and a replaced key starts a
 * new source.
 */
export function sharedGoogleServiceAccountAccessTokenSource(
  config: GoogleServiceAccountCredentialConfig,
  options: { scope?: string } = {},
): GoogleAccessTokenSource {
  const key = createHash("sha256")
    .update(
      JSON.stringify([
        config.clientEmail,
        config.privateKeyId ?? null,
        config.privateKey,
        options.scope ?? GOOGLE_CLOUD_PLATFORM_SCOPE,
      ]),
      "utf8",
    )
    .digest("hex");
  const existing = sharedSources.get(key);
  if (existing) {
    sharedSources.delete(key);
    sharedSources.set(key, existing);
    return existing;
  }
  const source = createGoogleServiceAccountAccessTokenSource(config, options);
  sharedSources.set(key, source);
  while (sharedSources.size > SHARED_SOURCE_LIMIT) {
    const oldest = sharedSources.keys().next().value;
    if (oldest === undefined) break;
    sharedSources.delete(oldest);
  }
  return source;
}

/** Test seam: forget every shared token source. */
export function resetSharedGoogleServiceAccountAccessTokenSources(): void {
  sharedSources.clear();
}

/**
 * Sign each request with a current access token instead of whatever
 * Authorization it carried (a service account key is never sent). Tokens are
 * renewed before they expire; a token Google still refuses (401) is discarded
 * so the next request signs in again, and that refusal is returned as is (a
 * model request body can be a stream, so the request itself is not resent).
 * A key Google refuses answers as `refused()` when given, so the caller's
 * client neither retries it nor reports a connection failure; a transient
 * token failure still surfaces as an error and is retried like any network
 * error.
 */
export function googleAccessTokenBearerFetch(
  inner: typeof fetch,
  tokenSource: GoogleAccessTokenSource,
  refused?: (error: GoogleServiceAccountTokenError) => Response,
): typeof fetch {
  return (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    let token: string;
    try {
      token = await tokenSource();
    } catch (error) {
      if (refused && error instanceof GoogleServiceAccountTokenError && !error.retryable)
        return refused(error);
      throw error;
    }
    const headers = new Headers(input instanceof Request ? input.headers : undefined);
    new Headers(init?.headers).forEach((value, name) => headers.set(name, value));
    headers.delete("x-goog-api-key");
    headers.set("authorization", `Bearer ${token}`);
    const response = await inner(input, { ...init, headers });
    if (response.status === 401) tokenSource.discard(token);
    return response;
  }) as typeof fetch;
}
