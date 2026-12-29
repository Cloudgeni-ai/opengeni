import type {
  ChangeMachineAudienceRequest,
  ChangeMachineAudienceResponse,
  DeviceEnrollmentApproveRequest,
  DeviceEnrollmentApproveResponse,
  DeviceEnrollmentDenyResponse,
  DeviceEnrollmentLookupResponse,
  EnableMachineScreenControlResponse,
  ListOrganizationMachinesResponse,
  MachineAudiencePreview,
  MachineAudiencePreviewRequest,
  MachineMetricsSeriesResponse,
  MachineOperationPolicy,
  MachinesResponse,
  MetricSample,
  MintEnrollTokenRequest,
  MintEnrollTokenResponse,
  OpenMachinePrivacySettingsRequest,
  OpenMachinePrivacySettingsResponse,
  OrganizationComputeReachResponse,
  RemoveEnrollmentRequest,
  RemoveEnrollmentResponse,
  SwapActiveSandboxRequest,
  SwapActiveSandboxResponse,
  UpdateMachineAgentResponse,
  UpdateMachineOperationPolicyRequest,
  UpdateOrganizationComputeReachRequest,
} from "../types";
import { KnowledgeApi } from "./knowledge";
import { sessionPath } from "./requests";

/** Connected machines: enrollment, metrics, audience and updates. @internal */
export class MachinesApi extends KnowledgeApi {
  /**
   * List the workspace's machines (the Machines dashboard). Each enrolled
   * selfhosted machine carries its derived state + latest metrics +
   * sharedSessionCount. Pass `sessionId` for an in-session view, which adds the
   * session's synthetic Modal group box + the active-sandbox pointer.
   */
  async listMachines(
    workspaceId: string,
    options: { sessionId?: string; signal?: AbortSignal } = {},
  ): Promise<MachinesResponse> {
    return await this.requestJson<MachinesResponse>(
      "GET",
      `/v1/workspaces/${workspaceId}/machines`,
      undefined,
      {
        ...(options.sessionId !== undefined ? { sessionId: options.sessionId } : {}),
      },
      { signal: options.signal },
    );
  }

  /** Ask one authoritative Connected Machine runner to drain accepted work and
   * install the exact signed version promoted for its channel. Progress is read
   * from `listMachines`; completion requires the successor build identity. */
  async updateMachineAgent(
    workspaceId: string,
    enrollmentId: string,
  ): Promise<UpdateMachineAgentResponse> {
    return await this.requestJson<UpdateMachineAgentResponse>(
      "POST",
      `/v1/workspaces/${workspaceId}/machines/${enrollmentId}/update`,
    );
  }

  /** Turn screen control on for one connected machine, in place: the consent is
   * recorded and the live agent refreshes its own credentials. Safe to repeat. */
  async enableMachineScreenControl(
    workspaceId: string,
    enrollmentId: string,
  ): Promise<EnableMachineScreenControlResponse> {
    return await this.requestJson<EnableMachineScreenControlResponse>(
      "POST",
      `/v1/workspaces/${workspaceId}/machines/${enrollmentId}/screen-control`,
      {},
    );
  }

  /** Open one macOS Privacy & Security pane on a connected Mac, so the person
   * only has to flip the permission for Opengeni. */
  async openMachinePrivacySettings(
    workspaceId: string,
    enrollmentId: string,
    input: OpenMachinePrivacySettingsRequest,
  ): Promise<OpenMachinePrivacySettingsResponse> {
    return await this.requestJson<OpenMachinePrivacySettingsResponse>(
      "POST",
      `/v1/workspaces/${workspaceId}/machines/${enrollmentId}/privacy-settings`,
      input,
    );
  }

  /** List what changing who can use a Connected Machine (Workspace or Only me)
   * would affect, with the given chat choices applied. Reads only. */
  async previewMachineAudience(
    workspaceId: string,
    enrollmentId: string,
    input: MachineAudiencePreviewRequest,
  ): Promise<MachineAudiencePreview> {
    return await this.requestJson<MachineAudiencePreview>(
      "POST",
      `/v1/workspaces/${workspaceId}/machines/${enrollmentId}/audience/preview`,
      input,
    );
  }

  /** Change who can use a Connected Machine in place, at the previewed
   * generation. The machine keeps its sandbox ID, credentials and connection.
   * A 409 means something changed or still needs a decision: preview again. */
  async changeMachineAudience(
    workspaceId: string,
    enrollmentId: string,
    input: ChangeMachineAudienceRequest,
  ): Promise<ChangeMachineAudienceResponse> {
    return await this.requestJson<ChangeMachineAudienceResponse>(
      "PUT",
      `/v1/workspaces/${workspaceId}/machines/${enrollmentId}/audience`,
      input,
    );
  }

  /** Change where an organization Connected Machine works: every shared
   * workspace (`allowedWorkspaceIds: null`) or chosen ones, plus members'
   * Personal workspaces when switched on. The workspace it was connected from
   * always has it. Organization owners and admins only. */
  async updateMachineReach(
    workspaceId: string,
    enrollmentId: string,
    request: UpdateOrganizationComputeReachRequest,
  ): Promise<OrganizationComputeReachResponse> {
    return await this.requestJson<OrganizationComputeReachResponse>(
      "PUT",
      `/v1/workspaces/${workspaceId}/machines/${enrollmentId}/reach`,
      request,
    );
  }

  /** Every organization Connected Machine, wherever it works, with where each
   * works. Organization owners only; a workspace's machine list holds only
   * the ones that work there. `complete` is false while the server can only
   * list the ones that work in this workspace. */
  async listOrganizationMachines(workspaceId: string): Promise<ListOrganizationMachinesResponse> {
    return await this.requestJson<ListOrganizationMachinesResponse>(
      "GET",
      `/v1/workspaces/${workspaceId}/organization-machines`,
    );
  }

  /** Revision-fenced update of a Connected Machine's optional command memory
   * policy. Null byte limits preserve unrestricted machine access. */
  async updateMachineOperationPolicy(
    workspaceId: string,
    enrollmentId: string,
    request: UpdateMachineOperationPolicyRequest,
  ): Promise<MachineOperationPolicy> {
    return await this.requestJson<MachineOperationPolicy>(
      "PATCH",
      `/v1/workspaces/${workspaceId}/machines/${enrollmentId}/operation-policy`,
      request,
    );
  }

  /**
   * Read the downsampled (~1/min) metrics series for ONE machine over a time
   * window (default 1h). The samples are oldest-first (a left-to-right chart).
   */
  async machineMetricsSeries(
    workspaceId: string,
    enrollmentId: string,
    options: { window?: "15m" | "1h" | "6h" | "24h" } = {},
  ): Promise<MetricSample[]> {
    const response = await this.requestJson<MachineMetricsSeriesResponse>(
      "GET",
      `/v1/workspaces/${workspaceId}/machines/${enrollmentId}/metrics/series`,
      undefined,
      { ...(options.window !== undefined ? { window: options.window } : {}) },
    );
    return response.samples;
  }

  /**
   * Remove one connected self-hosted machine enrollment. The control-plane
   * operation works while the agent is offline, revokes future reconnects,
   * retains history, and atomically detaches the sessions that point at it,
   * including ones with a queued, paused or recovering turn (a machine-home
   * session becomes `backend:none`). Only a live machine lease or pending lease
   * recovery remains a typed blocker. `idempotencyKey` is replay-safe.
   */
  async removeEnrollment(
    workspaceId: string,
    enrollmentId: string,
    request: RemoveEnrollmentRequest = {},
  ): Promise<RemoveEnrollmentResponse> {
    return await this.requestJson<RemoveEnrollmentResponse>(
      "POST",
      `/v1/workspaces/${workspaceId}/enrollments/${enrollmentId}/revoke`,
      request,
    );
  }

  /**
   * Resolve a pending device-enrollment flow by its user_code for the click-Grant
   * approve page (EnrollmentConsent). NO workspace in the path — the server
   * resolves the workspace from the (globally-unique-among-pending) code, then
   * authorizes the caller against it (enrollments:read). Rejects (404) when the
   * code is unknown/expired OR the caller lacks the grant — the two are
   * indistinguishable by design (no cross-workspace disclosure). Does not consume
   * the request.
   */
  async lookupDeviceEnrollment(userCode: string): Promise<DeviceEnrollmentLookupResponse> {
    return await this.requestJson<DeviceEnrollmentLookupResponse>(
      "POST",
      "/v1/enrollments/device/lookup",
      { userCode },
    );
  }

  /**
   * Approve a pending device-enrollment flow (the LOUD consent step). `allowScreenControl`
   * is the authoritative screen-control consent (whole-machine is mandatory/implicit).
   * Lands an enrollment + a selfhosted sandbox and unblocks the agent's poll.
   */
  async approveDeviceEnrollment(
    workspaceId: string,
    request: DeviceEnrollmentApproveRequest,
  ): Promise<DeviceEnrollmentApproveResponse> {
    return await this.requestJson<DeviceEnrollmentApproveResponse>(
      "POST",
      `/v1/workspaces/${workspaceId}/enrollments/device/approve`,
      {
        userCode: request.userCode,
        allowScreenControl: request.allowScreenControl ?? false,
        ...(request.scope ? { scope: request.scope } : {}),
      },
    );
  }

  /** Deny a pending device-enrollment flow (the explicit "no" at the approve page). */
  async denyDeviceEnrollment(
    workspaceId: string,
    request: { userCode: string },
  ): Promise<DeviceEnrollmentDenyResponse> {
    return await this.requestJson<DeviceEnrollmentDenyResponse>(
      "POST",
      `/v1/workspaces/${workspaceId}/enrollments/device/deny`,
      { userCode: request.userCode },
    );
  }

  /**
   * Mint a short-TTL headless enroll token (the `oget_` token) for the fleet /
   * non-interactive enroll path. The returned `token` is SECRET — surface it once
   * with a copy-now warning; it cannot be re-read. `allowScreenControl` bakes the
   * screen-control consent into the token. `scope: "user"` connects the signed-in
   * person's own machine; `"workspace"` shares it with the workspace. Omitted, a
   * signed-in teammate without `enrollments:manage` gets `"user"` and everyone
   * else `"workspace"`.
   * Check the response's `scope` before showing a command: an older server ignores
   * the request and mints a workspace-shared token.
   */
  async mintEnrollToken(
    workspaceId: string,
    // The published `{ allowScreenControl }` shape stays in the union so the
    // signature only widens; MintEnrollTokenRequest is its superset.
    request: { allowScreenControl?: boolean } | MintEnrollTokenRequest = {},
  ): Promise<MintEnrollTokenResponse> {
    const scope = "scope" in request ? request.scope : undefined;
    return await this.requestJson<MintEnrollTokenResponse>(
      "POST",
      `/v1/workspaces/${workspaceId}/enrollments/token`,
      {
        allowScreenControl: request.allowScreenControl ?? false,
        ...(scope ? { scope } : {}),
      },
    );
  }

  /**
   * Swap a session's active sandbox (the user-authenticated equivalent of the
   * M7 `sandbox_swap` MCP tool). `target` is a `MachineView.sandboxId` from
   * `listMachines`, or "session"/"default" to swap back to the session's own
   * group box. Validation (ownership/liveness/epoch fence) is server-side; the
   * result echoes the resulting pointer (`swapped: false` + `reason` on a
   * rejected target or a lost epoch fence).
   */
  async swapActiveSandbox(
    workspaceId: string,
    sessionId: string,
    request: SwapActiveSandboxRequest,
  ): Promise<SwapActiveSandboxResponse> {
    return await this.requestJson<SwapActiveSandboxResponse>(
      "POST",
      `${sessionPath(workspaceId, sessionId)}/active-sandbox`,
      request,
    );
  }
}
