import { z } from "zod";
import * as primitives from "../primitives";
import { SessionTenancyVisibility, SessionVisibility } from "../access/user-resources";
import { defineSchema } from "../define-schema";

/** Secret-safe generic session tenancy metadata for an authorized viewer. */
export const SessionTenancyProjection = /* @__PURE__ */ defineSchema(() =>
  z.object({
    visibility: SessionTenancyVisibility,
    authorityEpoch: primitives.positiveInteger,
    ownedByCurrentUser: primitives.boolean,
    fork: z
      .object({
        sourceVisibility: SessionTenancyVisibility,
        sourceAuthorityEpoch: primitives.positiveInteger,
        forkedAt: primitives.string.datetime({ offset: true }),
      })
      .nullable(),
  }),
);

export type SessionTenancyProjection = z.infer<typeof SessionTenancyProjection>;

/** Secret-safe public projection used by activated session APIs. */
export const SessionTenancyPublicProjection = /* @__PURE__ */ defineSchema(() =>
  z.object({
    visibility: SessionVisibility,
    authorityEpoch: primitives.positiveInteger,
    ownedByCurrentUser: primitives.boolean,
    fork: z
      .object({
        sourceVisibility: SessionVisibility,
        sourceAuthorityEpoch: primitives.positiveInteger,
        forkedAt: primitives.string.datetime({ offset: true }),
      })
      .nullable(),
  }),
);

export type SessionTenancyPublicProjection = z.infer<typeof SessionTenancyPublicProjection>;

export const SessionTenancyBlocker = /* @__PURE__ */ defineSchema(() =>
  z.enum([
    "nonterminal_turn",
    "nonterminal_attempt",
    "unsettled_interruption",
    "pending_system_update",
    "pending_human_input",
    "pending_tool_receipt",
    "run_state",
    "active_goal",
    "capacity_waiter",
    "active_realtime",
    "active_scheduled_task",
    "workspace_mutation_admission",
    "retained_process",
    "active_sandbox_access",
    "shared_sandbox_group",
  ]),
);

export type SessionTenancyBlocker = z.infer<typeof SessionTenancyBlocker>;

export const SESSION_OPERATION_KEY_MAX_CHARS = 256;

const SessionTenancyIdempotencyKey = /* @__PURE__ */ defineSchema(() =>
  primitives.string.trim().min(1).max(SESSION_OPERATION_KEY_MAX_CHARS),
);

export const UpdateSessionVisibilityRequest = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      visibility: SessionVisibility,
      expectedAuthorityEpoch: primitives.positiveInteger.max(Number.MAX_SAFE_INTEGER),
      idempotencyKey: SessionTenancyIdempotencyKey,
      /**
       * "Make private anyway": stop the chat's visible work (the running or
       * parked response, queued messages, an active goal, a live voice session)
       * and drop what carries another person's access (their pending updates and
       * account choices) as part of the change. Without it, any of that answers
       * `active_work` with the same summary. Leftover records are settled either
       * way, and nothing else refuses the change.
       */
      stopActiveWork: primitives.optionalBoolean,
    })
    .strict(),
);

export type UpdateSessionVisibilityRequest = z.infer<typeof UpdateSessionVisibilityRequest>;

/** What a confirmed change to Only me stops or removes. */
export const SessionVisibilityWork = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      runningTurnCount: primitives.nonnegativeInteger,
      queuedTurnCount: primitives.nonnegativeInteger,
      activeGoal: primitives.boolean,
      liveVoice: primitives.boolean,
      otherPeoplePendingUpdateCount: primitives.nonnegativeInteger,
      otherPeopleAccountChoiceCount: primitives.nonnegativeInteger,
    })
    .strict(),
);

export type SessionVisibilityWork = z.infer<typeof SessionVisibilityWork>;

/** Owner-only answer to "what happens if this chat changes audience?". */
export const SessionVisibilityChangePreview = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      visibility: SessionVisibility,
      targetVisibility: SessionVisibility,
      authorityEpoch: primitives.positiveInteger,
      /**
       * What the change stops or removes when `stopActiveWork` is sent; empty
       * for workspace. Nothing else refuses a change to Only me.
       */
      work: SessionVisibilityWork,
      /** @deprecated Always `null`: nothing refuses a change to Only me any more. */
      blocker: SessionTenancyBlocker.nullable(),
    })
    .strict(),
);

export type SessionVisibilityChangePreview = z.infer<typeof SessionVisibilityChangePreview>;

export const UpdateSessionVisibilityResponse = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      operationId: primitives.uuid,
      eventId: primitives.nullableUuid,
      eventSequence: z.number().int().positive().nullable(),
      visibility: SessionVisibility,
      authorityEpoch: primitives.positiveInteger,
      changed: primitives.boolean,
      replay: primitives.boolean,
      revokedGrantCount: primitives.nonnegativeInteger,
    })
    .strict()
    .superRefine((value, context) => {
      if (value.changed !== (value.eventId !== null && value.eventSequence !== null)) {
        context.addIssue({
          code: "custom",
          path: ["changed"],
          message: "changed must match the presence of the durable event receipt",
        });
      }
      if ((value.eventId === null) !== (value.eventSequence === null)) {
        context.addIssue({
          code: "custom",
          path: ["eventId"],
          message: "eventId and eventSequence must be present or absent together",
        });
      }
    }),
);

export type UpdateSessionVisibilityResponse = z.infer<typeof UpdateSessionVisibilityResponse>;

export const ForkSessionRequest = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      sourceEventId: primitives.optionalUuid,
      idempotencyKey: SessionTenancyIdempotencyKey,
      visibility: SessionVisibility,
      workspaceSharedAcknowledged: primitives.boolean,
      // Optional fresh-session runtime setup. Omission preserves the historical
      // content-only fork; explicit null creates a rigless restart.
      rigId: z.string().uuid().nullable().optional(),
    })
    .strict()
    .superRefine((value, context) => {
      if (value.sourceEventId && value.rigId !== undefined) {
        context.addIssue({
          code: "custom",
          path: ["sourceEventId"],
          message: "Message forks cannot replace runtime setup",
        });
      }
      if (value.visibility === "private" && value.workspaceSharedAcknowledged) {
        context.addIssue({
          code: "custom",
          path: ["workspaceSharedAcknowledged"],
          message: "workspaceSharedAcknowledged must be false for a private destination",
        });
      }
    }),
);

export type ForkSessionRequest = z.infer<typeof ForkSessionRequest>;

export const ForkSessionResponse = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      operationId: primitives.uuid,
      eventId: primitives.uuid,
      eventSequence: primitives.positiveInteger,
      sessionId: primitives.uuid,
      workspaceId: primitives.uuid,
      visibility: SessionVisibility,
      authorityEpoch: z.literal(1),
      copiedHistoryItemCount: primitives.nonnegativeInteger,
      replay: primitives.boolean,
    })
    .strict(),
);

export type ForkSessionResponse = z.infer<typeof ForkSessionResponse>;
