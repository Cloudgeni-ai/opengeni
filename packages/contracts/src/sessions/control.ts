import { z } from "zod";
import * as primitives from "../primitives";
import { defineSchema } from "../define-schema";
import { SessionControlState } from "./lifecycle";
import { SESSION_OPERATION_KEY_MAX_CHARS } from "./tenancy";

export const EffectiveControlBlocker = /* @__PURE__ */ defineSchema(() =>
  z.object({
    kind: z.enum(["session", "workspace"]),
    sessionId: primitives.optionalUuid,
    displayName: primitives.nonEmptyString,
    actor: primitives.nullableString,
    reason: primitives.nullableString,
    changedAt: primitives.nullableString,
    revision: primitives.nonnegativeInteger,
  }),
);

export type EffectiveControlBlocker = z.infer<typeof EffectiveControlBlocker>;

export const EffectiveControlResumeOption = /* @__PURE__ */ defineSchema(() =>
  z.object({
    scope: z.enum(["selected", "session", "workspace"]),
    targetId: primitives.optionalUuid,
    selectedStateAfter: SessionControlState,
    remainingPrimaryBlocker: EffectiveControlBlocker.optional(),
    impactCopy: primitives.nonEmptyString,
  }),
);

export type EffectiveControlResumeOption = z.infer<typeof EffectiveControlResumeOption>;

export const EffectiveSessionControl = /* @__PURE__ */ defineSchema(() =>
  z.object({
    state: SessionControlState,
    controlVersion: primitives.nonnegativeInteger,
    controlEtag: primitives.nonEmptyString,
    directState: SessionControlState,
    primaryBlocker: EffectiveControlBlocker.nullable(),
    additionalBlockerCount: primitives.nonnegativeInteger,
    blockers: z.array(EffectiveControlBlocker),
    resumeOptions: z.array(EffectiveControlResumeOption),
    override: z
      .object({
        rootSessionId: primitives.uuid,
        revision: primitives.nonnegativeInteger,
      })
      .nullable(),
    settlement: z
      .object({
        state: z.literal("stopping"),
        attemptCount: primitives.positiveInteger,
        interruptionPendingCount: primitives.nonnegativeInteger,
        quiescencePendingCount: primitives.nonnegativeInteger,
      })
      .nullable(),
    /** Independent command-cancellation settlement. Session pause/turn state is
     *  intentionally not overloaded with process lifecycle. */
    backgroundCommandSettlement: z
      .object({
        state: z.literal("stopping"),
        commandCount: primitives.positiveInteger,
      })
      .nullable()
      .optional(),
  }),
);

export type EffectiveSessionControl = z.infer<typeof EffectiveSessionControl>;

export const SessionOperationKey = /* @__PURE__ */ defineSchema(() =>
  primitives.nonEmptyString.max(SESSION_OPERATION_KEY_MAX_CHARS),
);

export const SessionCommandReceipt = /* @__PURE__ */ defineSchema(() =>
  z.object({
    id: primitives.uuid,
    action: primitives.nonEmptyString,
    operationKey: primitives.nonEmptyString.max(SESSION_OPERATION_KEY_MAX_CHARS),
    targetSessionId: primitives.nullableUuid,
    targetTurnId: primitives.nullableUuid,
    appliedControlRevision: z.number().int().nonnegative().nullable(),
    appliedQueueVersion: z.number().int().nonnegative().nullable(),
    appliedTurnVersion: z.number().int().positive().nullable(),
    appliedDraftRevision: z.number().int().positive().nullable(),
    createdAt: primitives.string,
  }),
);

export type SessionCommandReceipt = z.infer<typeof SessionCommandReceipt>;
