import { z } from "zod";
import * as primitives from "../primitives";
import { defineSchema } from "../define-schema";
import { LatencyMode } from "../models/latency";
import { ReasoningEffort } from "../reasoning-effort";
import { WORKSPACE_CONTROL_REASON_MAX_BYTES } from "../workspace-control-event";
import { SessionCommandReceipt, SessionOperationKey } from "./control";
import { SessionControlState } from "./lifecycle";
import { utf8ByteLength } from "../values";

const WorkspaceControlReason = /* @__PURE__ */ defineSchema(() =>
  primitives.nonEmptyString
    .refine((value) => !value.includes("\u0000"), "reason must not contain NUL bytes")
    .refine(
      (value) => utf8ByteLength(value) <= WORKSPACE_CONTROL_REASON_MAX_BYTES,
      `reason must not exceed ${WORKSPACE_CONTROL_REASON_MAX_BYTES} UTF-8 bytes`,
    ),
);

export const SessionControlRequest = /* @__PURE__ */ defineSchema(() =>
  z.object({
    action: z
      .enum(["pause", "resume", "cancel", "stop"])
      .describe(
        "stop ends what the session and its sub-sessions are doing now; nothing starts again until a new message. pause stops them until resume. cancel ends them for good and can't be undone; use pause to stop work you may want back.",
      ),
    reason: WorkspaceControlReason.optional(),
    clientEventId: SessionOperationKey,
    expectedControlEtag: z.string().min(1).optional(),
    expectOnlyReply: z
      .boolean()
      .optional()
      .describe(
        "Only with stop, optional. When true and the stop would also end working sub-sessions or running background commands, nothing stops and the request fails with 409 stop_needs_confirmation and their counts in details. Omit it to stop everything.",
      ),
  }),
);

export type SessionControlRequest = z.infer<typeof SessionControlRequest>;

/** Retry an exact failed boundary without admitting another human message. */
export const SessionRetryRequest = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      clientEventId: SessionOperationKey,
      failureEventId: primitives.uuid,
      model: z.string().min(1).optional(),
      reasoningEffort: ReasoningEffort.optional(),
      latencyMode: LatencyMode.optional(),
    })
    .strict(),
);

export type SessionRetryRequest = z.infer<typeof SessionRetryRequest>;

export const SessionRetryResponse = /* @__PURE__ */ defineSchema(() =>
  z.object({
    outcome: z.enum(["accepted", "replayed"]),
    turnId: primitives.uuid,
    failureEventId: primitives.uuid,
  }),
);

export type SessionRetryResponse = z.infer<typeof SessionRetryResponse>;

export const WorkspaceInferenceControlRequest = /* @__PURE__ */ defineSchema(() =>
  z.object({
    action: z.enum(["pause", "resume"]),
    reason: WorkspaceControlReason.optional(),
    clientEventId: SessionOperationKey,
    expectedRevision: z.number().int().nonnegative().optional(),
  }),
);

export type WorkspaceInferenceControlRequest = z.infer<typeof WorkspaceInferenceControlRequest>;

export const WorkspaceInferenceControlResponse = /* @__PURE__ */ defineSchema(() =>
  z.object({
    receipt: SessionCommandReceipt,
    state: SessionControlState,
    revision: primitives.nonnegativeInteger,
    interruptionCount: primitives.nonnegativeInteger,
    wakeCount: primitives.nonnegativeInteger,
  }),
);

export type WorkspaceInferenceControlResponse = z.infer<typeof WorkspaceInferenceControlResponse>;

/**
 * One durable workspace-wide invalidation for one committed control revision.
 * It is not conversation history and never becomes queue work; clients use it
 * only to refetch authoritative workspace/session projections.
 */
export const WorkspaceControlEventTruncation = /* @__PURE__ */ defineSchema(() =>
  z.object({
    truncated: z.literal(true),
    surface: z.enum([
      "durable_control",
      "database_guard",
      "http_projection",
      "nats_legacy_guard",
      "sse_legacy_guard",
    ]),
    deliveredBytes: primitives.nonnegativeInteger,
    fields: z.array(
      z.object({
        field: z.enum(["reason", "actor"]),
        originalBytes: primitives.nonnegativeInteger,
        deliveredBytes: primitives.nonnegativeInteger,
        omittedBytes: primitives.nonnegativeInteger,
      }),
    ),
    fullEvidence: z.object({
      available: z.literal(false),
      reason: z.literal("not_retained"),
    }),
  }),
);

export type WorkspaceControlEventTruncation = z.infer<typeof WorkspaceControlEventTruncation>;

export const WorkspaceControlEvent = /* @__PURE__ */ defineSchema(() =>
  z.object({
    id: primitives.uuid,
    workspaceId: primitives.uuid,
    sequence: primitives.positiveInteger,
    revision: primitives.positiveInteger,
    type: z.literal("workspace.control.changed"),
    scope: z.enum(["workspace", "session"]),
    rootSessionId: primitives.nullableUuid,
    action: z.enum(["pause", "resume", "timer_set", "timer_cancelled"]),
    automatic: primitives.boolean,
    reason: primitives.nullableString,
    actor: primitives.nonEmptyString,
    occurredAt: primitives.string,
    truncation: WorkspaceControlEventTruncation.nullable().optional(),
  }),
);

export type WorkspaceControlEvent = z.infer<typeof WorkspaceControlEvent>;
