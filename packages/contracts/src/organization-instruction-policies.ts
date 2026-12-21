import * as primitives from "./primitives";
import { defineSchema } from "./define-schema";
import { z } from "zod";

/**
 * Organization instructions: one standing instruction text per organization
 * that every agent in every workspace of the organization follows. It is
 * composed into each turn's governance after the non-bypassable CORE and
 * before the workspace's own instructions. Only an organization owner or admin
 * acting as themselves (or an account:admin credential) changes it; agents
 * never do. See docs/workspace-instruction-policies.md.
 */
/**
 * Stored text bound in UTF-8 bytes: a quarter of the composed governance
 * budget (WORKSPACE_INSTRUCTION_POLICY_PROMPT_MAX_UTF8_BYTES), so the
 * organization layer alone can never use up a workspace's room.
 */
export const ORGANIZATION_INSTRUCTION_POLICY_CONTENT_MAX_UTF8_BYTES = 32_768;
export const ORGANIZATION_INSTRUCTION_POLICY_REASON_MAX_CHARS = 1_024;
export const ORGANIZATION_INSTRUCTION_POLICY_HISTORY_LIMIT = 50;

export function organizationInstructionPolicyContentUtf8Bytes(content: string): number {
  return new TextEncoder().encode(content).byteLength;
}

export const OrganizationInstructionPolicyActivationType = /* @__PURE__ */ defineSchema(() =>
  z.enum(["activate", "rollback"]),
);
export type OrganizationInstructionPolicyActivationType = z.infer<
  typeof OrganizationInstructionPolicyActivationType
>;

/** Revision metadata (history lists carry no text; get a revision for it). */
export const OrganizationInstructionPolicyRevisionSummary = /* @__PURE__ */ defineSchema(() =>
  z.object({
    id: primitives.uuid,
    revision: primitives.positiveInteger,
    contentHash: primitives.string,
    contentUtf8Bytes: primitives.nonnegativeInteger,
    createdBySubjectId: primitives.string,
    reason: primitives.string.nullable(),
    createdAt: primitives.string,
  }),
);
export type OrganizationInstructionPolicyRevisionSummary = z.infer<
  typeof OrganizationInstructionPolicyRevisionSummary
>;

export const OrganizationInstructionPolicyRevision = /* @__PURE__ */ defineSchema(() =>
  OrganizationInstructionPolicyRevisionSummary.extend({ content: primitives.string }),
);
export type OrganizationInstructionPolicyRevision = z.infer<
  typeof OrganizationInstructionPolicyRevision
>;

export const OrganizationInstructionPolicyActivationEvent = /* @__PURE__ */ defineSchema(() =>
  z.object({
    id: primitives.uuid,
    type: OrganizationInstructionPolicyActivationType,
    revisionId: primitives.uuid,
    revision: primitives.positiveInteger,
    previousRevisionId: primitives.uuid.nullable(),
    activationVersion: primitives.positiveInteger,
    actorSubjectId: primitives.string,
    reason: primitives.string.nullable(),
    createdAt: primitives.string,
  }),
);
export type OrganizationInstructionPolicyActivationEvent = z.infer<
  typeof OrganizationInstructionPolicyActivationEvent
>;

/** The organization's instructions as an owner or admin sees and edits them. */
export const OrganizationInstructionPolicy = /* @__PURE__ */ defineSchema(() =>
  z.object({
    /** The active text; empty when none is set (or it was cleared). */
    content: primitives.string,
    /** Active revision; null before the first save. */
    revisionId: primitives.uuid.nullable(),
    /** Compare-and-set version for the next save or rollback (0 before the first). */
    activationVersion: primitives.nonnegativeInteger,
    activatedAt: primitives.string.nullable(),
    activatedBySubjectId: primitives.string.nullable(),
    maxContentUtf8Bytes: primitives.positiveInteger,
    /** Newest first, at most ORGANIZATION_INSTRUCTION_POLICY_HISTORY_LIMIT. */
    revisions: z.array(OrganizationInstructionPolicyRevisionSummary),
    /** Newest first, at most ORGANIZATION_INSTRUCTION_POLICY_HISTORY_LIMIT. */
    activationEvents: z.array(OrganizationInstructionPolicyActivationEvent),
    /**
     * False while this deployment does not accept changes yet: saves and
     * rollbacks wait until every turn worker composes organization
     * instructions (OPENGENI_ORGANIZATION_INSTRUCTIONS_ENABLED).
     */
    changesEnabled: z.boolean().optional(),
  }),
);
export type OrganizationInstructionPolicy = z.infer<typeof OrganizationInstructionPolicy>;

/** Save new text and make it active (blank text clears the instructions). */
export const SaveOrganizationInstructionPolicyRequest = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      content: primitives.string.refine(
        (content) =>
          organizationInstructionPolicyContentUtf8Bytes(content) <=
          ORGANIZATION_INSTRUCTION_POLICY_CONTENT_MAX_UTF8_BYTES,
        {
          message: `Organization instructions are limited to ${ORGANIZATION_INSTRUCTION_POLICY_CONTENT_MAX_UTF8_BYTES} UTF-8 bytes`,
        },
      ),
      expectedActivationVersion: primitives.nonnegativeInteger,
      reason: primitives.string.max(ORGANIZATION_INSTRUCTION_POLICY_REASON_MAX_CHARS).optional(),
    })
    .strict(),
);
export type SaveOrganizationInstructionPolicyRequest = z.infer<
  typeof SaveOrganizationInstructionPolicyRequest
>;

/** Make an earlier revision active again, as a new activation. */
export const RollbackOrganizationInstructionPolicyRequest = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      revisionId: primitives.uuid,
      expectedActivationVersion: primitives.nonnegativeInteger,
      reason: primitives.string.max(ORGANIZATION_INSTRUCTION_POLICY_REASON_MAX_CHARS).optional(),
    })
    .strict(),
);
export type RollbackOrganizationInstructionPolicyRequest = z.infer<
  typeof RollbackOrganizationInstructionPolicyRequest
>;

/**
 * The organization instructions one exact turn attempt composes, frozen when
 * the turn first ran. Null entry: the organization had none for that turn.
 */
export const ResolvedOrganizationInstructionPolicySnapshot = /* @__PURE__ */ defineSchema(() =>
  z.object({
    id: primitives.uuid,
    attemptId: primitives.uuid,
    resolvedAt: primitives.string,
    entry: z
      .object({
        revisionId: primitives.uuid,
        revision: primitives.positiveInteger,
        contentHash: primitives.string,
        activationVersion: primitives.positiveInteger,
        activatedAt: primitives.string,
        content: primitives.string,
      })
      .nullable(),
  }),
);
export type ResolvedOrganizationInstructionPolicySnapshot = z.infer<
  typeof ResolvedOrganizationInstructionPolicySnapshot
>;
