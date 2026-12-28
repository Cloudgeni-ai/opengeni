import { z } from "zod";
import * as primitives from "../primitives";
import { defineSchema } from "../define-schema";
import { RIG_SETUP_SCRIPT_MAX_CHARS } from "./rig-changes";
import { RigCheck } from "./rigs";

// setup_append: the exact command that already worked (+ an optional note).
export const RigSetupAppendPayload = /* @__PURE__ */ defineSchema(() =>
  z.object({
    command: z.string().min(1).max(8192),
    note: z.string().max(2000).optional(),
  }),
);

export type RigSetupAppendPayload = z.infer<typeof RigSetupAppendPayload>;

// definition_edit: the full next-version content (all fields optional; unset
// fields inherit from the base version at promote time).
export const RigDefinitionEditPayload = /* @__PURE__ */ defineSchema(() =>
  z.object({
    // See CreateRigRequest.image. Historical RigVersion.image values remain on
    // the read model for compatibility, but no new definition may set or clear
    // one through the public write contract.
    image: z.never().optional(),
    setupScript: primitives.string.max(RIG_SETUP_SCRIPT_MAX_CHARS).nullish(),
    checks: z.array(RigCheck).max(100).optional(),
    credentialHooks: z.array(z.string().min(1).max(200)).max(50).optional(),
    changelog: z.string().max(4096).nullish(),
  }),
);

export type RigDefinitionEditPayload = z.infer<typeof RigDefinitionEditPayload>;

export const ProposeRigChangeRequest = /* @__PURE__ */ defineSchema(() =>
  z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("setup_append"), payload: RigSetupAppendPayload }),
    z.object({
      kind: z.literal("definition_edit"),
      payload: RigDefinitionEditPayload,
    }),
  ]),
);

export type ProposeRigChangeRequest = z.infer<typeof ProposeRigChangeRequest>;
