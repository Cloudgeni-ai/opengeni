import { AsyncLocalStorage } from "node:async_hooks";
import type { Settings } from "@opengeni/config";
import { ApiHttpError } from "../http/api-error";
import { APIError } from "better-auth/api";

const admission = new AsyncLocalStorage<boolean>();
export const SIGNUP_CHALLENGE_ACTION = "signup";
export function runWithSignupChallenge<T>(verified: boolean, operation: () => T): T {
  return admission.run(verified, operation);
}
/** Whether the current attempt proved the challenge, or undefined outside one. */
export function currentSignupChallengeVerified(): boolean | undefined {
  return admission.getStore();
}
export function requireSignupChallenge(settings: Settings): void {
  if (settings.signupChallengeEnabled && admission.getStore() !== true) {
    throw new APIError("FORBIDDEN", {
      code: "SIGNUP_CHALLENGE_REQUIRED",
      message: "signup_challenge_required",
    });
  }
}

function challengeError(status: 403 | 503, code: string, message: string): ApiHttpError {
  return new ApiHttpError(status, {
    code: status === 503 ? "upstream_unavailable" : "forbidden",
    message,
    retryable: status === 503,
    details: { managedAuthCode: code },
  });
}

export function oauthSignupChallengeVerified(
  value: string,
  provider: string,
  now = Date.now(),
): boolean {
  try {
    const proof = JSON.parse(value)?.opengeniSignupChallenge;
    return (
      proof?.provider === provider &&
      typeof proof.expiresAt === "number" &&
      proof.expiresAt > now &&
      proof.expiresAt <= now + 600_000
    );
  } catch {
    return false;
  }
}

/** Cloudflare consumes tokens globally, so concurrent replicas cannot reuse a pass. */
export async function verifySignupChallenge(
  settings: Settings,
  token: unknown,
  fetcher: typeof fetch = fetch,
  options: { requiredMessage?: string } = {},
): Promise<void> {
  if (!settings.signupChallengeEnabled) return;
  if (typeof token !== "string" || !token.trim() || token.length > 2048) {
    throw challengeError(
      403,
      "SIGNUP_CHALLENGE_REQUIRED",
      options.requiredMessage ?? "Complete the signup verification.",
    );
  }
  let value: unknown;
  try {
    const response = await fetcher("https://challenges.cloudflare.com/turnstile/v0/siteverify", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ secret: settings.signupChallengeSecretKey, response: token }),
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) throw new Error("verification unavailable");
    value = await response.json();
  } catch {
    throw challengeError(
      503,
      "SIGNUP_CHALLENGE_UNAVAILABLE",
      "Verification is unavailable. Please try again.",
    );
  }
  const result =
    value && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null;
  // Siteverify can report a provider failure with HTTP 200. Keep this
  // retryable, distinct from a token the human needs to solve again.
  const errorCodes = result?.["error-codes"];
  if (
    typeof result?.success !== "boolean" ||
    (Array.isArray(errorCodes) &&
      errorCodes.some((code) =>
        ["internal-error", "missing-input-secret", "invalid-input-secret"].includes(code),
      ))
  ) {
    throw challengeError(
      503,
      "SIGNUP_CHALLENGE_UNAVAILABLE",
      "Verification is unavailable. Please try again.",
    );
  }
  const timestamp =
    typeof result?.challenge_ts === "string" ? Date.parse(result.challenge_ts) : NaN;
  if (
    result?.success !== true ||
    result.action !== SIGNUP_CHALLENGE_ACTION ||
    typeof result.hostname !== "string" ||
    !settings.signupChallengeHostnames
      .split(",")
      .map((v) => v.trim())
      .includes(result.hostname) ||
    !Number.isFinite(timestamp) ||
    timestamp > Date.now() + 30_000 ||
    Date.now() - timestamp > 300_000
  ) {
    throw challengeError(
      403,
      "SIGNUP_CHALLENGE_FAILED",
      "Verification expired or failed. Please try again.",
    );
  }
}

/** Email sign-in needs the challenge only when both settings are on. */
export function emailSignInChallengeRequired(settings: Settings): boolean {
  return settings.signupChallengeEnabled && settings.signInChallengeEnabled === true;
}

/**
 * Email sign-in carries the same challenge as email sign-up, from the same
 * widget and with the same error shape, so password guessing from scripts
 * needs a solved challenge per attempt. Passkeys, Google, GitHub and the
 * session-set login window are separate routes and are unaffected.
 */
export async function verifyEmailSignInChallenge(
  settings: Settings,
  token: unknown,
  fetcher: typeof fetch = fetch,
): Promise<void> {
  if (!emailSignInChallengeRequired(settings)) return;
  await verifySignupChallenge(settings, token, fetcher, {
    requiredMessage: "Complete the verification to sign in.",
  });
}

/**
 * A Google or GitHub start may turn out to be a sign-in, which needs no
 * challenge, so a token that can't be verified must not refuse it. The start
 * then carries no proof, and the user-create hook still refuses a new account.
 * `onUnverified` receives the refusal's code (`SIGNUP_CHALLENGE_FAILED`,
 * `SIGNUP_CHALLENGE_UNAVAILABLE` or `SIGNUP_CHALLENGE_REQUIRED`) so a broken
 * configuration or provider outage stays visible to operators.
 */
export async function verifySocialSignupChallenge(
  settings: Settings,
  token: unknown,
  options: { fetcher?: typeof fetch; onUnverified?: (code: string) => void } = {},
): Promise<boolean> {
  if (!settings.signupChallengeEnabled || token === undefined || token === null || token === "") {
    return false;
  }
  try {
    await verifySignupChallenge(settings, token, options.fetcher);
    return true;
  } catch (error) {
    const code =
      error instanceof ApiHttpError && typeof error.details?.managedAuthCode === "string"
        ? error.details.managedAuthCode
        : "SIGNUP_CHALLENGE_UNAVAILABLE";
    try {
      options.onUnverified?.(code);
    } catch {
      // Reporting never changes the start.
    }
    return false;
  }
}
