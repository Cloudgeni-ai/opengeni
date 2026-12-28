import { z } from "zod";
import * as primitives from "../primitives";
import { defineSchema } from "../define-schema";

/** Secret-safe projection of a connected-machine control failure carried in a
 * standard API error envelope. The outer envelope owns HTTP status, retryability,
 * and public request correlation; this preserves the exact failing control class
 * and optional inner request id without exposing subjects, local paths, or tokens. */
export const InteractionControlFailureCode = /* @__PURE__ */ defineSchema(() =>
  z.enum([
    "unknown",
    "unsupported",
    "os",
    "not_found",
    "consent_required",
    "timeout",
    "draining",
    "protocol",
    "stream",
    "agent_offline",
    "fenced",
    "payload_too_large",
  ]),
);

export type InteractionControlFailureCode = z.infer<typeof InteractionControlFailureCode>;

export const InteractionControlFailureDetails = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      interactionLayer: z.literal("connected_machine"),
      interactionSurface: z.enum(["browser", "computer"]),
      controlFailureCode: InteractionControlFailureCode,
      controlRequestId: z
        .string()
        .min(1)
        .max(128)
        .regex(/^[A-Za-z0-9._:-]+$/u)
        .optional(),
    })
    .strict(),
);

export type InteractionControlFailureDetails = z.infer<typeof InteractionControlFailureDetails>;

export const InteractionError = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      code: z.enum([
        "resource_not_found",
        "resource_unavailable",
        "controller_stale",
        "target_not_found",
        "target_stale",
        "observation_stale",
        "document_stale",
        "frame_stale",
        "locator_not_found",
        "locator_ambiguous",
        "unsupported",
        "permission_denied",
        "machine_locked",
        "capacity_exhausted",
        "attempt_stale",
        "operation_conflict",
        "outcome_unknown",
        "invalid_action",
        "timeout",
        "tab_not_responding",
        "tab_crashed",
        "controller_lost",
        "driver_failed",
      ]),
      message: z.string().min(1).max(8_192),
      retryable: primitives.boolean,
      details: z.record(z.string().max(256), z.json()).optional(),
    })
    .strict(),
);

export type InteractionError = z.infer<typeof InteractionError>;

/**
 * Why a website the browser was asked to load failed, when the failure is on
 * the website's side rather than the browser's or its controller's: its server
 * did not answer, its name did not resolve, the connection to it failed, its
 * TLS certificate or handshake failed, or it answered with a response the
 * browser could not use.
 */
export const INTERACTION_DESTINATION_FAILURE_REASONS = [
  "destination_not_answered",
  "destination_name_not_resolved",
  "destination_connection_failed",
  "destination_tls_failed",
  "destination_response_invalid",
] as const;

export type InteractionDestinationFailureReason =
  (typeof INTERACTION_DESTINATION_FAILURE_REASONS)[number];

/**
 * Operator-only classification of why an interaction failed or ended with an
 * unknown outcome, for metrics and logs. A controller sends it beside, never
 * inside, the interaction error, so callers and models are shown the same
 * error with or without it. This can identify an unmet visibility condition,
 * a destination-side reason, or the specific error behind `outcome_unknown` (an action that
 * failed with `timeout` after it had already sent input, say).
 */
export type InteractionFailureReason =
  | InteractionError["code"]
  | "locator_condition_unmet"
  | InteractionDestinationFailureReason;

const INTERACTION_FAILURE_REASONS: ReadonlySet<string> = new Set<string>([
  ...InteractionError.shape.code.options,
  "locator_condition_unmet",
  ...INTERACTION_DESTINATION_FAILURE_REASONS,
]);

/** Validates a failure reason received from another process. */
export function parseInteractionFailureReason(value: unknown): InteractionFailureReason | null {
  return typeof value === "string" && INTERACTION_FAILURE_REASONS.has(value)
    ? (value as InteractionFailureReason)
    : null;
}
