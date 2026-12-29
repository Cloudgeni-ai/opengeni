import * as primitives from "./primitives";
import { defineSchema } from "./define-schema";
import { z } from "zod";
import {
  AGENT_AUTHORED_INSTRUCTION_POLICY_CONTENT_MAX_CHARS,
  AGENT_AUTHORED_INSTRUCTION_POLICY_CONTENT_TOO_LONG_MESSAGE,
  AGENT_AUTHORED_PREFERENCE_CONTENT_MAX_CHARS,
  AGENT_AUTHORED_PREFERENCE_CONTENT_TOO_LONG_MESSAGE,
} from "./agent-authored-durable-text";
import {
  PREFERENCE_REGISTRY_DESCRIPTOR_DESCRIPTION_MAX_CHARS,
  PREFERENCE_REGISTRY_TITLE_MAX_CHARS,
  PreferenceRegistryStableKey,
} from "./preference-registry";
import { WorkspaceInstructionPolicyTarget } from "./workspace-instruction-policies";

export const RememberScope = /* @__PURE__ */ defineSchema(() => z.enum(["workspace"]));
export type RememberScope = z.infer<typeof RememberScope>;

/**
 * Ceiling for the Knowledge lane, which is retrieval evidence rather than
 * always-composed prompt text. Other lanes have their own destination bounds:
 * see `AGENT_AUTHORED_INSTRUCTION_POLICY_CONTENT_MAX_CHARS` and
 * `AGENT_AUTHORED_PREFERENCE_CONTENT_MAX_CHARS`.
 */
export const REMEMBER_CONTENT_MAX_CHARS = 4_000;

const rememberBase = {
  operationId: primitives.uuid,
  scope: RememberScope.default("workspace"),
  /** The exact user-directed content to remember, in the user's words. */
  content: primitives.string.trim().min(1).max(REMEMBER_CONTENT_MAX_CHARS),
  /** Why the agent believes the user asked for this to be remembered. */
  reason: primitives.string.trim().min(1).max(4_096),
};

export const RememberRequest = /* @__PURE__ */ defineSchema(() =>
  z.discriminatedUnion("lane", [
    z
      .object({
        ...rememberBase,
        lane: z.literal("preference"),
        // Only the short title/description descriptors are prompt-composed; the
        // content is retrieved on demand, so this length is retrieval cost rather
        // than standing prompt cost.
        content: primitives.string
          .trim()
          .min(1)
          .max(
            AGENT_AUTHORED_PREFERENCE_CONTENT_MAX_CHARS,
            AGENT_AUTHORED_PREFERENCE_CONTENT_TOO_LONG_MESSAGE,
          ),
        stableKey: PreferenceRegistryStableKey,
        title: primitives.string.trim().min(1).max(PREFERENCE_REGISTRY_TITLE_MAX_CHARS),
        description: primitives.string
          .trim()
          .min(1)
          .max(PREFERENCE_REGISTRY_DESCRIPTOR_DESCRIPTION_MAX_CHARS),
      })
      .strict(),
    z
      .object({
        ...rememberBase,
        lane: z.literal("instruction_policy"),
        // A mandatory rule is composed verbatim into the prompt of every session
        // it applies to, for as long as it stays active. Its storage bound is
        // shared with the human workspace-instruction editor.
        content: primitives.string
          .trim()
          .min(1)
          .max(
            AGENT_AUTHORED_INSTRUCTION_POLICY_CONTENT_MAX_CHARS,
            AGENT_AUTHORED_INSTRUCTION_POLICY_CONTENT_TOO_LONG_MESSAGE,
          ),
        target: WorkspaceInstructionPolicyTarget.default({
          kind: "policy",
          scope: "global",
          roleKey: null,
        }),
      })
      .strict(),
    z
      .object({
        ...rememberBase,
        lane: z.literal("knowledge"),
        /** Short entity label the fact is about (company, product, person, team, ...). */
        subject: primitives.string.trim().min(1).max(512),
      })
      .strict(),
  ]),
);
export type RememberRequest = z.infer<typeof RememberRequest>;
