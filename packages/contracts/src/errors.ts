import { z } from "zod";
import * as primitives from "./primitives";
import { defineSchema } from "./define-schema";

export const ErrorCode = /* @__PURE__ */ defineSchema(() =>
  z.enum([
    "allowance_exhausted",
    /** The task's root usage limit is reached; details carry SessionUsageLimitReachedRefusal fields. */
    "session_usage_limit_reached",
    /** Organization seats are full; details.action points to the plan upgrade flow. */
    "seat_limit_reached",
    "unauthenticated",
    "forbidden",
    "not_found",
    "validation_failed",
    "conflict",
    "idempotency_conflict",
    "payment_required",
    "limit_exceeded",
    "nested_agent_depth_exceeded",
    "nested_agent_depth_override_forbidden",
    "codex_compaction_v2_provider_locked",
    "provider_verification_failed",
    "upstream_unavailable",
    /** A browser or computer action request outlived the deadline derived from its declared waits; it may still be running. */
    "action_timeout",
    "tab_not_responding",
    "tab_crashed",
    /** A person's own Chrome can't be reached now (HTTP 409): the profile is disconnected or its computer is offline. The person reconnects it; agents show them the Chrome setup card. */
    "attached_browser_unavailable",
    /** EU-only refusal (HTTP 422): content from an EU-only workspace may only reach other EU-only workspaces, and EU-only inference refuses a model-backed feature with no EU route (details.code "region_restricted"). */
    "region_restricted",
    /** The resource or route no longer exists (HTTP 410). */
    "gone",
    "internal_error",
  ]),
);

export type ErrorCode = z.infer<typeof ErrorCode>;

export const ErrorEnvelope = /* @__PURE__ */ defineSchema(() =>
  z.object({
    error: z.object({
      status: z.number().int().min(400).max(599),
      code: ErrorCode,
      message: primitives.string,
      retryable: primitives.boolean,
      outcomeUnknown: primitives.optionalBoolean,
      requestId: z.string().optional(),
      details: z.record(primitives.string, z.unknown()).optional(),
    }),
  }),
);

export type ErrorEnvelope = z.infer<typeof ErrorEnvelope>;

/**
 * `details.code` when a native app's push registration can never be
 * delivered on this deployment: it doesn't list the app's bundle identifier
 * or package name, or it has no push credentials for the platform. Retrying
 * won't help; the deployment's push setup has to change.
 */
export const NATIVE_PUSH_UNAVAILABLE_DETAIL_CODE = "native_push_unavailable";

/**
 * Why a request was refused as `unauthenticated` (HTTP 401) for want of a
 * sign-in, carried as the error envelope's `details.code`:
 *
 * - `session_missing`: the request carried no sign-in cookie, app credential
 *   or other credential.
 * - `session_expired`: it carried a sign-in cookie or app credential that no
 *   longer signs anyone in (expired, signed out or revoked).
 * - `credential_invalid`: it carried another credential, such as an API key
 *   or a delegated token, that was not accepted.
 *
 * The first two mean the caller's own sign-in is gone: a signed-in client
 * should stop its background work and sign in again.
 */
export const AUTHENTICATION_REQUIRED_REASONS = [
  "session_missing",
  "session_expired",
  "credential_invalid",
] as const;

export type AuthenticationRequiredReason = (typeof AUTHENTICATION_REQUIRED_REASONS)[number];

/** Does this error envelope say the caller's own sign-in is gone? */
export function isSignInLostRejection(envelope: unknown): boolean {
  const error =
    envelope && typeof envelope === "object" ? (envelope as { error?: unknown }).error : undefined;
  if (!error || typeof error !== "object") return false;
  const { code, details } = error as { code?: unknown; details?: unknown };
  const reason =
    details && typeof details === "object" ? (details as { code?: unknown }).code : undefined;
  return (
    code === "unauthenticated" && (reason === "session_missing" || reason === "session_expired")
  );
}
