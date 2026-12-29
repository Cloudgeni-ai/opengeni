import { z } from "zod";
import * as primitives from "../primitives";
import { defineSchema } from "../define-schema";
import { ComposerDraft } from "./composer";
import { EffectiveSessionControl, SessionCommandReceipt } from "./control";
import { SessionQueueSnapshot } from "./system-updates";

export const SessionQueueMutationResponse = /* @__PURE__ */ defineSchema(() =>
  z.object({
    receipt: SessionCommandReceipt,
    snapshot: SessionQueueSnapshot,
    draft: ComposerDraft.optional(),
  }),
);

export type SessionQueueMutationResponse = z.infer<typeof SessionQueueMutationResponse>;

export const SessionControlResponse = /* @__PURE__ */ defineSchema(() =>
  z.object({
    receipt: SessionCommandReceipt,
    effectiveControl: EffectiveSessionControl,
    interruptionCount: primitives.nonnegativeInteger,
    wakeCount: primitives.nonnegativeInteger,
    cancelledSessionCount: primitives.nonnegativeInteger,
    cancelledTurnCount: primitives.nonnegativeInteger,
  }),
);

export type SessionControlResponse = z.infer<typeof SessionControlResponse>;

export const SESSION_INSTRUCTIONS_MAX_CHARACTERS = 65_536;
