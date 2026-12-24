import type {
  CreateRigRequest,
  ListOrganizationRigsResponse,
  OrganizationComputeReachResponse,
  ProposeRigChangeRequest,
  Rig,
  RigChange,
  RigVersion,
  SetWorkspaceDefaultRigRequest,
  UpdateOrganizationComputeReachRequest,
  UpdateRigRequest,
  Workspace,
} from "../types";
import type { WorkspaceSandboxImages } from "../workspace-integrations";
import { RealtimeApi } from "./realtime";

/** Rigs: sandbox machine definitions, their versions and changes. @internal */
export class RigsApi extends RealtimeApi {
  /** Images this deployment lets a workspace choose as its default sandbox image. */
  async listWorkspaceSandboxImages(workspaceId: string): Promise<WorkspaceSandboxImages> {
    return this.requestJson("GET", `/v1/workspaces/${workspaceId}/sandbox-images`);
  }

  // Workspace-scoped, versioned sandbox machine definitions. rigs:use gates read
  // + proposeRigChange; rigs:manage gates create / update / delete / activate.

  async listRigs(workspaceId: string): Promise<Rig[]> {
    return await this.requestJson<Rig[]>("GET", `/v1/workspaces/${workspaceId}/rigs`);
  }

  async createRig(workspaceId: string, request: CreateRigRequest): Promise<Rig> {
    return await this.requestJson<Rig>("POST", `/v1/workspaces/${workspaceId}/rigs`, request);
  }

  async getRig(workspaceId: string, rigId: string): Promise<Rig> {
    return await this.requestJson<Rig>("GET", `/v1/workspaces/${workspaceId}/rigs/${rigId}`);
  }

  async updateRig(workspaceId: string, rigId: string, request: UpdateRigRequest): Promise<Rig> {
    return await this.requestJson<Rig>(
      "PATCH",
      `/v1/workspaces/${workspaceId}/rigs/${rigId}`,
      request,
    );
  }

  /** Change where an organization Sandbox Environment works: every shared
   * workspace (`allowedWorkspaceIds: null`) or chosen ones, plus members'
   * Personal workspaces when switched on. Organization owners and admins only. */
  async updateRigReach(
    workspaceId: string,
    rigId: string,
    request: UpdateOrganizationComputeReachRequest,
  ): Promise<OrganizationComputeReachResponse> {
    return await this.requestJson<OrganizationComputeReachResponse>(
      "PUT",
      `/v1/workspaces/${workspaceId}/rigs/${rigId}/reach`,
      request,
    );
  }

  /** Every organization Sandbox Environment, wherever it works, with where
   * each works. Organization owners only. `complete` as for machines. */
  async listOrganizationRigs(workspaceId: string): Promise<ListOrganizationRigsResponse> {
    return await this.requestJson<ListOrganizationRigsResponse>(
      "GET",
      `/v1/workspaces/${workspaceId}/organization-rigs`,
    );
  }

  async deleteRig(workspaceId: string, rigId: string): Promise<void> {
    await this.requestJson<unknown>("DELETE", `/v1/workspaces/${workspaceId}/rigs/${rigId}`);
  }

  async listRigVersions(workspaceId: string, rigId: string): Promise<RigVersion[]> {
    return await this.requestJson<RigVersion[]>(
      "GET",
      `/v1/workspaces/${workspaceId}/rigs/${rigId}/versions`,
    );
  }

  /** Roll the active version to an existing one (rollback / promote-activate). */
  async activateRigVersion(
    workspaceId: string,
    rigId: string,
    versionId: string,
  ): Promise<RigVersion> {
    return await this.requestJson<RigVersion>(
      "POST",
      `/v1/workspaces/${workspaceId}/rigs/${rigId}/versions/${versionId}/activate`,
    );
  }

  async listRigChanges(workspaceId: string, rigId: string): Promise<RigChange[]> {
    return await this.requestJson<RigChange[]>(
      "GET",
      `/v1/workspaces/${workspaceId}/rigs/${rigId}/changes`,
    );
  }

  /** Propose a change against the rig's active version (rigs:use). */
  async proposeRigChange(
    workspaceId: string,
    rigId: string,
    request: ProposeRigChangeRequest,
  ): Promise<RigChange> {
    return await this.requestJson<RigChange>(
      "POST",
      `/v1/workspaces/${workspaceId}/rigs/${rigId}/changes`,
      request,
    );
  }

  async getRigChange(workspaceId: string, rigId: string, changeId: string): Promise<RigChange> {
    return await this.requestJson<RigChange>(
      "GET",
      `/v1/workspaces/${workspaceId}/rigs/${rigId}/changes/${changeId}`,
    );
  }

  /**
   * Re-run verification for a change (rigs:use). Verification is asynchronous:
   * this returns the change immediately with status `verifying`; poll
   * `getRigChange`/`listRigChanges` for the terminal outcome + logs.
   */
  async verifyRigChange(workspaceId: string, rigId: string, changeId: string): Promise<RigChange> {
    return await this.requestJson<RigChange>(
      "POST",
      `/v1/workspaces/${workspaceId}/rigs/${rigId}/changes/${changeId}/verify`,
    );
  }

  /**
   * Promote a verified `definition_edit` change into a new active rig version
   * (rigs:manage). Only valid once the change's verification passed; returns the
   * newly minted version.
   */
  async promoteRigChange(
    workspaceId: string,
    rigId: string,
    changeId: string,
  ): Promise<RigVersion> {
    return await this.requestJson<RigVersion>(
      "POST",
      `/v1/workspaces/${workspaceId}/rigs/${rigId}/changes/${changeId}/promote`,
    );
  }

  /**
   * Re-run the active version's checks in a clean throwaway sandbox (rigs:use).
   * Asynchronous — returns the version id being verified; the outcome lands on
   * the version's audit trail.
   */
  async verifyRig(workspaceId: string, rigId: string): Promise<{ ok: boolean; versionId: string }> {
    return await this.requestJson<{ ok: boolean; versionId: string }>(
      "POST",
      `/v1/workspaces/${workspaceId}/rigs/${rigId}/verify`,
    );
  }

  async setWorkspaceDefaultRig(
    workspaceId: string,
    request: SetWorkspaceDefaultRigRequest,
  ): Promise<Workspace> {
    return await this.requestJson<Workspace>(
      "PUT",
      `/v1/workspaces/${workspaceId}/default-rig`,
      request,
    );
  }
}
