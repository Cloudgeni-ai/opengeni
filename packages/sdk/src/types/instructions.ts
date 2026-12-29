/**
 * Organization instructions: one text every agent in every workspace of the
 * organization follows, composed after the platform CORE and before each
 * workspace's own instructions
 * (`GET/PUT /v1/organizations/:id/instruction-policy`, owners and admins;
 * agents cannot change it). Changes reach turns accepted afterwards.
 */
export type OrganizationInstructionPolicyRevisionSummary = {
  id: string;
  revision: number;
  contentHash: string;
  contentUtf8Bytes: number;
  createdBySubjectId: string;
  reason: string | null;
  createdAt: string;
};

export type OrganizationInstructionPolicyRevision = OrganizationInstructionPolicyRevisionSummary & {
  content: string;
};

export type OrganizationInstructionPolicyActivationEvent = {
  id: string;
  type: "activate" | "rollback";
  revisionId: string;
  revision: number;
  previousRevisionId: string | null;
  activationVersion: number;
  actorSubjectId: string;
  reason: string | null;
  createdAt: string;
};

export type OrganizationInstructionPolicy = {
  /** The active text; empty when none is set or it was cleared. */
  content: string;
  revisionId: string | null;
  /** Pass as `expectedActivationVersion` on the next save or rollback. */
  activationVersion: number;
  activatedAt: string | null;
  activatedBySubjectId: string | null;
  maxContentUtf8Bytes: number;
  /** Newest first (bounded). */
  revisions: OrganizationInstructionPolicyRevisionSummary[];
  /** Newest first (bounded). */
  activationEvents: OrganizationInstructionPolicyActivationEvent[];
  /**
   * False while the deployment does not accept changes yet (saves and
   * rollbacks answer 409 ORGANIZATION_INSTRUCTIONS_NOT_ENABLED).
   */
  changesEnabled?: boolean;
};

/** Save and activate new text; blank text clears the instructions. 409 when stale. */
export type SaveOrganizationInstructionPolicyRequest = {
  content: string;
  expectedActivationVersion: number;
  reason?: string | undefined;
};

/** Make an earlier revision active again. 409 when stale. */
export type RollbackOrganizationInstructionPolicyRequest = {
  revisionId: string;
  expectedActivationVersion: number;
  reason?: string | undefined;
};

/**
 * `/v1/workspaces/:id/personal-instructions`: the caller's own standing
 * instruction text in the workspace (Knowledge > Instructions > Personal).
 * Only they can read or change it.
 */
export type PersonalInstructionRevision = {
  id: string;
  content: string;
  source: "human" | "agent" | "undo";
  status: "applied" | "pending" | "dismissed";
  baseRevisionId: string | null;
  sessionId: string | null;
  reason: string | null;
  createdAt: string;
  decidedAt: string | null;
  /** An Undo an agent made for the person, not the person themselves. */
  undoneByAgent?: boolean | undefined;
};

export type PersonalInstructions = {
  content: string;
  revisionId: string | null;
  /** Compare-and-set version for the next save. */
  version: number;
  changedAt: string | null;
  /** Agent suggestions waiting for Apply or Dismiss, newest first. */
  pending: PersonalInstructionRevision[];
};

export type PersonalInstructionHistory = {
  currentRevisionId: string | null;
  revisions: PersonalInstructionRevision[];
};

export type PersonalInstructionChange = {
  revision: PersonalInstructionRevision;
  state: "applied" | "pending" | "dismissed" | "undone" | "superseded";
  /** The text this change replaced (or would replace, while pending). */
  previousContent: string;
};
