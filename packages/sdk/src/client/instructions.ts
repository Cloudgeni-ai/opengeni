import type {
  AgentInstructionReceipt,
  AgentInstructionReviewListResponse,
  AgentInstructionReviewRequest,
  AgentLearningContext,
  AgentLearningOverrideRecord,
  AgentLearningSettingsRecord,
  SaveAgentLearningSettingsRequest,
} from "../knowledge";
import type {
  OrganizationInstructionPolicy,
  OrganizationInstructionPolicyRevision,
  PersonalInstructionChange,
  PersonalInstructionHistory,
  PersonalInstructions,
  RollbackOrganizationInstructionPolicyRequest,
  SaveOrganizationInstructionPolicyRequest,
} from "../types";
import type {
  ActivateWorkspaceInstructionPolicyRequest,
  CreateWorkspaceInstructionPolicyDraftRequest,
  CreateWorkspaceInstructionPolicyOnboardingProposalRequest,
  ImportLegacyWorkspaceInstructionPolicyDraftRequest,
  RollbackWorkspaceInstructionPolicyRequest,
  WorkspaceInstructionPolicyActivationResponse,
  WorkspaceInstructionPolicyDiffRequest,
  WorkspaceInstructionPolicyDiffResponse,
  WorkspaceInstructionPolicyListOptions,
  WorkspaceInstructionPolicyListResponse,
  WorkspaceInstructionPolicyOnboardingProposal,
  WorkspaceInstructionPolicyOnboardingProposalListOptions,
  WorkspaceInstructionPolicyOnboardingProposalListResponse,
  WorkspaceInstructionPolicyRevision,
} from "../workspace-instruction-policies";
import type {
  GovernedLearningActivationUndoReceipt,
  WorkspaceLearningHistoryOptions,
  WorkspaceLearningHistoryResponse,
} from "../workspace-learning";
import { InsightsApi } from "./insights";
import type { OpenGeniRequestOptions } from "./options";

/** Workspace, organization and personal instructions, and agent learning settings. @internal */
export class InstructionsApi extends InsightsApi {
  /** The organization instructions every agent in the organization follows (owners and admins). */
  async getOrganizationInstructionPolicy(
    organizationId: string,
  ): Promise<OrganizationInstructionPolicy> {
    return await this.requestJson<OrganizationInstructionPolicy>(
      "GET",
      `/v1/organizations/${organizationId}/instruction-policy`,
    );
  }

  /** One organization instruction revision with its full text (owners and admins). */
  async getOrganizationInstructionPolicyRevision(
    organizationId: string,
    revisionId: string,
  ): Promise<OrganizationInstructionPolicyRevision> {
    return await this.requestJson<OrganizationInstructionPolicyRevision>(
      "GET",
      `/v1/organizations/${organizationId}/instruction-policy/revisions/${encodeURIComponent(revisionId)}`,
    );
  }

  /**
   * Save and activate the organization instructions (owners and admins, never
   * an agent). Blank text clears them; a stale `expectedActivationVersion` is 409.
   */
  async saveOrganizationInstructionPolicy(
    organizationId: string,
    request: SaveOrganizationInstructionPolicyRequest,
  ): Promise<OrganizationInstructionPolicy> {
    return await this.requestJson<OrganizationInstructionPolicy>(
      "PUT",
      `/v1/organizations/${organizationId}/instruction-policy`,
      request,
    );
  }

  /** Make an earlier organization instruction revision active again (owners and admins). */
  async rollbackOrganizationInstructionPolicy(
    organizationId: string,
    request: RollbackOrganizationInstructionPolicyRequest,
  ): Promise<OrganizationInstructionPolicy> {
    return await this.requestJson<OrganizationInstructionPolicy>(
      "POST",
      `/v1/organizations/${organizationId}/instruction-policy/rollback`,
      request,
    );
  }

  /** Inspect immutable instruction-policy history, active heads, and activation audit evidence. */
  async listWorkspaceInstructionPolicies(
    workspaceId: string,
    options: WorkspaceInstructionPolicyListOptions = {},
  ): Promise<WorkspaceInstructionPolicyListResponse> {
    const params = new URLSearchParams();
    if (options.kind !== undefined) params.set("kind", options.kind);
    if (options.scope !== undefined) params.set("scope", options.scope);
    if (options.roleKey !== undefined) params.set("roleKey", options.roleKey);
    if (options.afterRevision !== undefined) {
      params.set("afterRevision", String(options.afterRevision));
    }
    if (options.limit !== undefined) params.set("limit", String(options.limit));
    const query = params.toString();
    return await this.requestJson<WorkspaceInstructionPolicyListResponse>(
      "GET",
      `/v1/workspaces/${workspaceId}/instruction-policies${query ? `?${query}` : ""}`,
    );
  }

  /** Inspect the bounded, permission-filtered governed-learning timeline. */
  async getWorkspaceLearningHistory(
    workspaceId: string,
    options: WorkspaceLearningHistoryOptions = {},
  ): Promise<WorkspaceLearningHistoryResponse> {
    const params = new URLSearchParams();
    if (options.limit !== undefined) params.set("limit", String(options.limit));
    const query = params.toString();
    return await this.requestJson<WorkspaceLearningHistoryResponse>(
      "GET",
      `/v1/workspaces/${workspaceId}/learning${query ? `?${query}` : ""}`,
    );
  }

  async undoGovernedLearningActivation(
    workspaceId: string,
    activationReceiptId: string,
    request: { operationId?: string } = {},
  ): Promise<GovernedLearningActivationUndoReceipt> {
    return await this.requestJson<GovernedLearningActivationUndoReceipt>(
      "POST",
      `/v1/workspaces/${workspaceId}/learning/activations/${encodeURIComponent(activationReceiptId)}/undo`,
      request,
    );
  }

  async getWorkspaceInstructionPolicyRevision(
    workspaceId: string,
    revisionId: string,
  ): Promise<WorkspaceInstructionPolicyRevision> {
    return await this.requestJson<WorkspaceInstructionPolicyRevision>(
      "GET",
      `/v1/workspaces/${workspaceId}/instruction-policies/${encodeURIComponent(revisionId)}`,
    );
  }

  /**
   * Creates an inactive draft revision. Empty (or blank) content is stored as
   * "" and, once activated, clears the target: prompts get no policy for it,
   * history keeps the earlier versions, and rollback can restore one.
   */
  async createWorkspaceInstructionPolicyDraft(
    workspaceId: string,
    request: CreateWorkspaceInstructionPolicyDraftRequest,
    options: OpenGeniRequestOptions = {},
  ): Promise<WorkspaceInstructionPolicyRevision> {
    return await this.requestSessionCommand<WorkspaceInstructionPolicyRevision>(
      "POST",
      `/v1/workspaces/${workspaceId}/instruction-policies/drafts`,
      request,
      options,
    );
  }

  /** List the newest immutable onboarding proposals and their inactive policy drafts. */
  async listWorkspaceInstructionPolicyOnboardingProposals(
    workspaceId: string,
    options: WorkspaceInstructionPolicyOnboardingProposalListOptions = {},
  ): Promise<WorkspaceInstructionPolicyOnboardingProposalListResponse> {
    const params = new URLSearchParams();
    if (options.limit !== undefined) params.set("limit", String(options.limit));
    const query = params.toString();
    return await this.requestJson<WorkspaceInstructionPolicyOnboardingProposalListResponse>(
      "GET",
      `/v1/workspaces/${workspaceId}/instruction-policies/onboarding-proposals${query ? `?${query}` : ""}`,
    );
  }

  /** Create one draft-only proposal against an exact active-policy baseline. */
  async createWorkspaceInstructionPolicyOnboardingProposal(
    workspaceId: string,
    request: CreateWorkspaceInstructionPolicyOnboardingProposalRequest,
  ): Promise<WorkspaceInstructionPolicyOnboardingProposal> {
    return await this.requestJson<WorkspaceInstructionPolicyOnboardingProposal>(
      "POST",
      `/v1/workspaces/${workspaceId}/instruction-policies/onboarding-proposals`,
      request,
    );
  }

  /** Import the stored legacy workspace override as an inactive charter draft. */
  async importLegacyWorkspaceInstructionPolicyDraft(
    workspaceId: string,
    request: ImportLegacyWorkspaceInstructionPolicyDraftRequest = {},
  ): Promise<WorkspaceInstructionPolicyRevision> {
    return await this.requestJson<WorkspaceInstructionPolicyRevision>(
      "POST",
      `/v1/workspaces/${workspaceId}/instruction-policies/import-legacy`,
      request,
    );
  }

  async diffWorkspaceInstructionPolicyRevisions(
    workspaceId: string,
    request: WorkspaceInstructionPolicyDiffRequest,
  ): Promise<WorkspaceInstructionPolicyDiffResponse> {
    const params = new URLSearchParams({
      fromRevisionId: request.fromRevisionId,
      toRevisionId: request.toRevisionId,
    });
    return await this.requestJson<WorkspaceInstructionPolicyDiffResponse>(
      "GET",
      `/v1/workspaces/${workspaceId}/instruction-policies/diff?${params}`,
    );
  }

  async activateWorkspaceInstructionPolicyRevision(
    workspaceId: string,
    revisionId: string,
    request: ActivateWorkspaceInstructionPolicyRequest,
    options: OpenGeniRequestOptions = {},
  ): Promise<WorkspaceInstructionPolicyActivationResponse> {
    return await this.requestSessionCommand<WorkspaceInstructionPolicyActivationResponse>(
      "POST",
      `/v1/workspaces/${workspaceId}/instruction-policies/${encodeURIComponent(revisionId)}/activate`,
      request,
      options,
    );
  }

  async rollbackWorkspaceInstructionPolicyRevision(
    workspaceId: string,
    request: RollbackWorkspaceInstructionPolicyRequest,
  ): Promise<WorkspaceInstructionPolicyActivationResponse> {
    return await this.requestJson<WorkspaceInstructionPolicyActivationResponse>(
      "POST",
      `/v1/workspaces/${workspaceId}/instruction-policies/rollback`,
      request,
    );
  }

  async getAgentLearningSettings(
    workspaceId: string,
    scope: "workspace" | "personal" | "context",
    source?: AgentLearningContext,
  ): Promise<AgentLearningSettingsRecord> {
    return this.requestJson("POST", `/v1/workspaces/${workspaceId}/agent-learning/read`, {
      scope,
      source,
    });
  }

  async saveAgentLearningSettings(
    workspaceId: string,
    request: SaveAgentLearningSettingsRequest,
  ): Promise<AgentLearningSettingsRecord> {
    return this.requestJson("POST", `/v1/workspaces/${workspaceId}/agent-learning`, request);
  }

  async listAgentLearningOverrides(
    workspaceId: string,
    scope: "workspace" | "personal",
  ): Promise<AgentLearningOverrideRecord[]> {
    return this.requestJson(
      "GET",
      `/v1/workspaces/${workspaceId}/agent-learning/overrides?scope=${scope}`,
    );
  }

  async reviewAgentInstruction(
    workspaceId: string,
    request: AgentInstructionReviewRequest,
  ): Promise<AgentInstructionReceipt> {
    return this.requestJson(
      "POST",
      `/v1/workspaces/${workspaceId}/agent-learning/instructions/review`,
      request,
    );
  }

  async listAgentInstructionReviews(
    workspaceId: string,
    cursor?: string,
  ): Promise<AgentInstructionReviewListResponse> {
    return this.requestJson(
      "GET",
      `/v1/workspaces/${workspaceId}/agent-learning/instructions/reviews${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ""}`,
    );
  }

  /** The caller's own personal instructions in the workspace. */
  async getPersonalInstructions(workspaceId: string): Promise<PersonalInstructions> {
    return await this.requestJson<PersonalInstructions>(
      "GET",
      `/v1/workspaces/${workspaceId}/personal-instructions`,
    );
  }

  /** Saves the caller's personal instructions; 409 when they changed since `expectedVersion`. */
  async savePersonalInstructions(
    workspaceId: string,
    request: { content: string; expectedVersion: number },
  ): Promise<PersonalInstructions> {
    return await this.requestJson<PersonalInstructions>(
      "PUT",
      `/v1/workspaces/${workspaceId}/personal-instructions`,
      request,
    );
  }

  async listPersonalInstructionHistory(workspaceId: string): Promise<PersonalInstructionHistory> {
    return await this.requestJson<PersonalInstructionHistory>(
      "GET",
      `/v1/workspaces/${workspaceId}/personal-instructions/history`,
    );
  }

  async getPersonalInstructionChange(
    workspaceId: string,
    revisionId: string,
  ): Promise<PersonalInstructionChange> {
    return await this.requestJson<PersonalInstructionChange>(
      "GET",
      `/v1/workspaces/${workspaceId}/personal-instructions/changes/${encodeURIComponent(revisionId)}`,
    );
  }

  /** Undo an applied change while it is current, or apply or dismiss an agent suggestion. */
  async decidePersonalInstructionChange(
    workspaceId: string,
    revisionId: string,
    action: "undo" | "apply" | "dismiss",
  ): Promise<PersonalInstructionChange> {
    return await this.requestJson<PersonalInstructionChange>(
      "POST",
      `/v1/workspaces/${workspaceId}/personal-instructions/changes/${encodeURIComponent(revisionId)}/${action}`,
    );
  }
}
