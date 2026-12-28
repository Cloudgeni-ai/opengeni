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
  PREFERENCE_REGISTRY_STABLE_KEY_MAX_CHARS,
  PREFERENCE_REGISTRY_TITLE_MAX_CHARS,
  PreferenceRegistryConflictStrategy,
  PreferenceRegistryStableKey,
} from "./preference-registry";
import { WorkspaceInstructionPolicyTarget } from "./workspace-instruction-policies";

const boundedReason = /* @__PURE__ */ defineSchema(() =>
  primitives.string.trim().min(1).max(4_096),
);
const operationId = /* @__PURE__ */ defineSchema(() => primitives.uuid);
const exactEvidence = {
  claimId: primitives.uuid,
  evidenceId: primitives.uuid,
};

export const ProposeWorkspaceInstructionPolicyRequest = /* @__PURE__ */ defineSchema(() =>
  z
    .strictObject({
      kind: z.literal("propose_instruction_policy"),
      operationId,
      ...exactEvidence,
      target: WorkspaceInstructionPolicyTarget,
      // Instruction drafts use the same storage bound as the human editor.
      // Prompt composition retains its separate byte limit after activation.
      content: primitives.nonEmptyString
        .max(
          AGENT_AUTHORED_INSTRUCTION_POLICY_CONTENT_MAX_CHARS,
          AGENT_AUTHORED_INSTRUCTION_POLICY_CONTENT_TOO_LONG_MESSAGE,
        )
        .refine((value) => value.trim().length > 0, "instruction proposal must not be blank"),
      expectedCurrentRevisionId: primitives.nullableUuid,
      expectedActivationVersion: primitives.nonnegativeInteger,
      reason: boundedReason,
    })
    .superRefine((value, context) => {
      const target = WorkspaceInstructionPolicyTarget.safeParse(value.target);
      if (!target.success) {
        for (const issue of target.error.issues) {
          context.addIssue({ ...issue, path: ["target", ...issue.path] });
        }
      }
    }),
);
export type ProposeWorkspaceInstructionPolicyRequest = z.infer<
  typeof ProposeWorkspaceInstructionPolicyRequest
>;

export const ProposeWorkspacePreferenceRequest = /* @__PURE__ */ defineSchema(() =>
  z.strictObject({
    kind: z.literal("propose_preference"),
    operationId,
    ...exactEvidence,
    stableKey: PreferenceRegistryStableKey.max(PREFERENCE_REGISTRY_STABLE_KEY_MAX_CHARS),
    title: primitives.string.trim().min(1).max(PREFERENCE_REGISTRY_TITLE_MAX_CHARS),
    description: primitives.string
      .trim()
      .min(1)
      .max(PREFERENCE_REGISTRY_DESCRIPTOR_DESCRIPTION_MAX_CHARS),
    // Agent-authored: the descriptor pair is prompt-composed in every session and
    // the content is retrieved on demand, so it stays short.
    content: primitives.nonEmptyString
      .max(
        AGENT_AUTHORED_PREFERENCE_CONTENT_MAX_CHARS,
        AGENT_AUTHORED_PREFERENCE_CONTENT_TOO_LONG_MESSAGE,
      )
      .refine((value) => value.trim().length > 0, "preference proposal must not be blank"),
    precedenceRank: z.number().int().min(-1_000).max(1_000).default(0),
    conflictStrategy: PreferenceRegistryConflictStrategy.default("override"),
    conflictsWith: z.array(PreferenceRegistryStableKey).max(32).default([]),
    expiresAt: primitives.string.datetime({ offset: true }).nullable().default(null),
    reason: boundedReason,
  }),
);
export type ProposeWorkspacePreferenceRequest = z.infer<typeof ProposeWorkspacePreferenceRequest>;
