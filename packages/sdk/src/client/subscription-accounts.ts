import type {
  ClaudeSubscriptionAccount,
  ClaudeSubscriptionAccountsResponse,
  ClaudeSubscriptionOAuthStartRequest,
  ClaudeSubscriptionSetupTokenRequest,
  CursorAccountsResponse,
  SubscriptionAccountSummary,
  SubscriptionPoolSettings,
  SubscriptionUsagePoolsResponse,
} from "@opengeni/contracts";
import type {
  ClaimClaudeLimitResetRequest,
  ClaimClaudeLimitResetResponse,
  ClaudeSubscriptionOAuthCompleteRequest,
  ClaudeSubscriptionOAuthCompleteResponse,
  ClaudeSubscriptionOAuthStartResponse,
  ClaudeSubscriptionUsage,
  CodexAccount,
  CodexAccountsResponse,
  CodexAllocatorUpdate,
  CodexAppsUpdate,
  CodexConnectPoll,
  CodexConnectStart,
  CodexConnectionStatus,
  CodexOverviewResponse,
  CodexRotationSettings,
  CodexUsage,
  CodexUsageMap,
  SessionCodexAccountsResponse,
  SuperGrokAccount,
  SuperGrokAccountScope,
  SuperGrokAccountsResponse,
  SuperGrokAllocatorUpdate,
  SuperGrokConnectPoll,
  SuperGrokConnectStart,
  SuperGrokConnectionStatus,
  SuperGrokRotationSettings,
} from "../types";
import { sessionPath } from "./requests";
import { SlackApi } from "./slack";

/** Claude, Codex, SuperGrok and Antigravity subscription accounts. @internal */
export class SubscriptionAccountsApi extends SlackApi {
  /** Read metadata for one organization-owned model-provider connection. */
  async getWorkspaceClaudeSubscriptionUsage(workspaceId: string): Promise<ClaudeSubscriptionUsage> {
    return this.requestJson(
      "GET",
      `/v1/workspaces/${workspaceId}/model-providers/claude_subscription/usage`,
    );
  }

  /** Pooled account limits and forecasts; does not contact providers. */
  async getWorkspaceSubscriptionUsagePools(
    workspaceId: string,
  ): Promise<SubscriptionUsagePoolsResponse> {
    return this.requestJson("GET", `/v1/workspaces/${workspaceId}/subscription-usage-pools`);
  }

  /** Organization subscription limits; uses the account-list administrator boundary. */
  async getOrganizationSubscriptionUsagePools(
    organizationId: string,
  ): Promise<SubscriptionUsagePoolsResponse> {
    return this.requestJson("GET", `/v1/organizations/${organizationId}/subscription-usage-pools`);
  }

  /**
   * The signed-in person's accounts only. No shared or organization scope.
   * Newer servers add each account's last Gemini usage reading and models
   * (`AntigravityAccountsResponse`).
   */
  async listAntigravityAccounts(workspaceId: string): Promise<{
    accounts: SubscriptionAccountSummary[];
    activeAccountId: string | null;
    source: "user";
    organizationId: string;
    settings: SubscriptionPoolSettings;
  }> {
    return this.requestJson("GET", `/v1/workspaces/${workspaceId}/antigravity/accounts`);
  }

  /** Rename one of your Google Antigravity accounts; null goes back to its email. */
  async renameAntigravityAccount(
    workspaceId: string,
    accountId: string,
    label: string | null,
  ): Promise<{ updated: true }> {
    return this.requestJson(
      "PATCH",
      `/v1/workspaces/${workspaceId}/antigravity/accounts/${encodeURIComponent(accountId)}`,
      { label },
    );
  }

  /** Turn one of your Google Antigravity accounts on or off for new work. */
  async setAntigravityAccountAllocator(
    workspaceId: string,
    accountId: string,
    input: { enabled: boolean; expectedVersion: number },
  ): Promise<{
    allocatorEnabled: boolean;
    allocatorVersion: number;
    allocatorUpdatedAt: string | null;
    changed: boolean;
  }> {
    return this.requestJson(
      "PATCH",
      `/v1/workspaces/${workspaceId}/antigravity/accounts/${encodeURIComponent(accountId)}/allocator`,
      input,
    );
  }

  /**
   * Open Google's sign-in page in the browser. It shows a code; finish with
   * antigravityConnectComplete. Reconnecting binds sign-in to the existing account.
   */
  async antigravityConnectStart(
    workspaceId: string,
    accountId?: string,
  ): Promise<{ authorizationUrl: string; connectToken: string }> {
    return this.requestJson("POST", `/v1/workspaces/${workspaceId}/antigravity/connect/start`, {
      scope: "user",
      accountId,
    });
  }

  /** Finish the sign-in with the code (or callback address) Google showed. */
  async antigravityConnectComplete(
    workspaceId: string,
    input: { connectToken: string; code: string },
  ): Promise<{ outcome: "connected" }> {
    return this.requestJson(
      "POST",
      `/v1/workspaces/${workspaceId}/antigravity/connect/complete`,
      input,
    );
  }

  async disconnectAntigravityAccount(
    workspaceId: string,
    accountId: string,
  ): Promise<{ ok: true }> {
    return this.requestJson(
      "DELETE",
      `/v1/workspaces/${workspaceId}/antigravity/accounts/${encodeURIComponent(accountId)}`,
      {},
    );
  }

  /** The signed-in person's own Cursor accounts. No shared or organization scope. */
  async listCursorAccounts(workspaceId: string): Promise<CursorAccountsResponse> {
    return this.requestJson("GET", `/v1/workspaces/${workspaceId}/cursor/accounts`);
  }

  /** Rename one of your Cursor accounts; null goes back to its email. */
  async renameCursorAccount(
    workspaceId: string,
    accountId: string,
    label: string | null,
  ): Promise<{ updated: true }> {
    return this.requestJson(
      "PATCH",
      `/v1/workspaces/${workspaceId}/cursor/accounts/${encodeURIComponent(accountId)}`,
      { label },
    );
  }

  /** Turn one of your Cursor accounts on or off for new work. */
  async setCursorAccountAllocator(
    workspaceId: string,
    accountId: string,
    input: { enabled: boolean; expectedVersion: number },
  ): Promise<{
    allocatorEnabled: boolean;
    allocatorVersion: number;
    allocatorUpdatedAt: string | null;
    changed: boolean;
  }> {
    return this.requestJson(
      "PATCH",
      `/v1/workspaces/${workspaceId}/cursor/accounts/${encodeURIComponent(accountId)}/allocator`,
      input,
    );
  }

  /** Open Cursor's sign-in page, then call cursorConnectPoll until it finishes. */
  async cursorConnectStart(
    workspaceId: string,
    accountId?: string,
  ): Promise<{ authorizationUrl: string; connectToken: string }> {
    return this.requestJson("POST", `/v1/workspaces/${workspaceId}/cursor/connect/start`, {
      scope: "user",
      accountId,
    });
  }

  /** Whether the person has approved the sign-in yet. */
  async cursorConnectPoll(
    workspaceId: string,
    connectToken: string,
  ): Promise<
    | { outcome: "connected"; accountId: string }
    | { outcome: "pending" | "failed" | "other_account" | "no_models" }
  > {
    return this.requestJson("POST", `/v1/workspaces/${workspaceId}/cursor/connect/poll`, {
      connectToken,
    });
  }

  async disconnectCursorAccount(workspaceId: string, accountId: string): Promise<{ ok: true }> {
    return this.requestJson(
      "DELETE",
      `/v1/workspaces/${workspaceId}/cursor/accounts/${encodeURIComponent(accountId)}`,
      {},
    );
  }

  async listClaudeSubscriptionAccounts(
    workspaceId: string,
  ): Promise<ClaudeSubscriptionAccountsResponse> {
    return this.requestJson("GET", `/v1/workspaces/${workspaceId}/claude/accounts`);
  }
  async activateClaudeSubscriptionAccount(
    workspaceId: string,
    accountId: string,
  ): Promise<{ activated: boolean; accountId: string }> {
    return this.requestJson(
      "POST",
      `/v1/workspaces/${workspaceId}/claude/accounts/${encodeURIComponent(accountId)}/activate`,
      {},
    );
  }
  async setClaudeSubscriptionRotationSettings(
    workspaceId: string,
    request: { rotationEnabled: boolean },
  ): Promise<SubscriptionPoolSettings> {
    return this.requestJson("PATCH", `/v1/workspaces/${workspaceId}/claude/settings`, request);
  }
  async setClaudeSubscriptionAccountAllocator(
    workspaceId: string,
    accountId: string,
    request: { enabled: boolean; expectedVersion: number },
  ): Promise<unknown> {
    return this.requestJson(
      "PATCH",
      `/v1/workspaces/${workspaceId}/claude/accounts/${encodeURIComponent(accountId)}/allocator`,
      request,
    );
  }
  async renameClaudeSubscriptionAccount(
    workspaceId: string,
    accountId: string,
    label: string | null,
  ): Promise<ClaudeSubscriptionAccount> {
    return this.requestJson(
      "PATCH",
      `/v1/workspaces/${workspaceId}/claude/accounts/${encodeURIComponent(accountId)}`,
      { label },
    );
  }
  async disconnectClaudeSubscriptionAccount(
    workspaceId: string,
    accountId: string,
  ): Promise<unknown> {
    return this.requestJson(
      "DELETE",
      `/v1/workspaces/${workspaceId}/claude/accounts/${encodeURIComponent(accountId)}`,
      {},
    );
  }
  async getClaudeSubscriptionAccountUsage(
    workspaceId: string,
    accountId: string,
  ): Promise<ClaudeSubscriptionUsage> {
    return this.requestJson(
      "GET",
      `/v1/workspaces/${workspaceId}/claude/accounts/${encodeURIComponent(accountId)}/usage`,
    );
  }
  async refreshClaudeSubscriptionAccountUsage(
    workspaceId: string,
    accountId: string,
  ): Promise<ClaudeSubscriptionUsage> {
    return this.requestJson(
      "POST",
      `/v1/workspaces/${workspaceId}/claude/accounts/${encodeURIComponent(accountId)}/usage/refresh`,
      {},
    );
  }

  /**
   * Use one limit reset grant of a Claude account. Reuse `requestId` when
   * the answer is `retryable`: Claude settles each request id once.
   */
  async claimClaudeSubscriptionAccountLimitReset(
    workspaceId: string,
    accountId: string,
    request: ClaimClaudeLimitResetRequest,
  ): Promise<ClaimClaudeLimitResetResponse> {
    return this.requestJson(
      "POST",
      `/v1/workspaces/${workspaceId}/claude/accounts/${encodeURIComponent(accountId)}/limit-resets/claim`,
      request,
    );
  }

  async listOrganizationClaudeSubscriptionAccounts(
    organizationId: string,
  ): Promise<ClaudeSubscriptionAccountsResponse> {
    return this.requestJson("GET", `/v1/organizations/${organizationId}/claude/accounts`);
  }
  async activateOrganizationClaudeSubscriptionAccount(
    organizationId: string,
    accountId: string,
  ): Promise<{ updated: boolean }> {
    return this.requestJson(
      "POST",
      `/v1/organizations/${organizationId}/claude/accounts/${encodeURIComponent(accountId)}/activate`,
      {},
    );
  }
  async setOrganizationClaudeSubscriptionRotationSettings(
    organizationId: string,
    request: { rotationEnabled: boolean },
  ): Promise<SubscriptionPoolSettings> {
    return this.requestJson(
      "PATCH",
      `/v1/organizations/${organizationId}/claude/settings`,
      request,
    );
  }
  async setOrganizationClaudeSubscriptionAccountAllocator(
    organizationId: string,
    accountId: string,
    request: { enabled: boolean; expectedVersion: number },
  ): Promise<unknown> {
    return this.requestJson(
      "PATCH",
      `/v1/organizations/${organizationId}/claude/accounts/${encodeURIComponent(accountId)}/allocator`,
      request,
    );
  }
  async renameOrganizationClaudeSubscriptionAccount(
    organizationId: string,
    accountId: string,
    label: string | null,
  ): Promise<{ updated: boolean }> {
    return this.requestJson(
      "PATCH",
      `/v1/organizations/${organizationId}/claude/accounts/${encodeURIComponent(accountId)}`,
      { label },
    );
  }
  async disconnectOrganizationClaudeSubscriptionAccount(
    organizationId: string,
    accountId: string,
  ): Promise<unknown> {
    return this.requestJson(
      "DELETE",
      `/v1/organizations/${organizationId}/claude/accounts/${encodeURIComponent(accountId)}`,
      {},
    );
  }
  async getOrganizationClaudeSubscriptionAccountUsage(
    organizationId: string,
    accountId: string,
  ): Promise<ClaudeSubscriptionUsage> {
    return this.requestJson(
      "GET",
      `/v1/organizations/${organizationId}/claude/accounts/${encodeURIComponent(accountId)}/usage`,
    );
  }
  async refreshOrganizationClaudeSubscriptionAccountUsage(
    organizationId: string,
    accountId: string,
  ): Promise<ClaudeSubscriptionUsage> {
    return this.requestJson(
      "POST",
      `/v1/organizations/${organizationId}/claude/accounts/${encodeURIComponent(accountId)}/usage/refresh`,
      {},
    );
  }

  /** Use one limit reset grant of an organization Claude account (see the workspace variant). */
  async claimOrganizationClaudeSubscriptionAccountLimitReset(
    organizationId: string,
    accountId: string,
    request: ClaimClaudeLimitResetRequest,
  ): Promise<ClaimClaudeLimitResetResponse> {
    return this.requestJson(
      "POST",
      `/v1/organizations/${organizationId}/claude/accounts/${encodeURIComponent(accountId)}/limit-resets/claim`,
      request,
    );
  }

  async connectClaudeSubscriptionSetupToken(
    workspaceId: string,
    request: Omit<ClaudeSubscriptionSetupTokenRequest, "scope"> & {
      scope?: "workspace" | "user";
    },
  ): Promise<ClaudeSubscriptionOAuthCompleteResponse> {
    return this.requestJson(
      "POST",
      `/v1/workspaces/${workspaceId}/claude/accounts/setup-token`,
      request,
    );
  }
  async connectOrganizationClaudeSubscriptionSetupToken(
    organizationId: string,
    request: Omit<ClaudeSubscriptionSetupTokenRequest, "scope">,
  ): Promise<ClaudeSubscriptionOAuthCompleteResponse> {
    return this.requestJson(
      "POST",
      `/v1/organizations/${organizationId}/claude/accounts/setup-token`,
      request,
    );
  }
  /** Sign in with model and profile access; no inference request is made. */
  async startWorkspaceClaudeSubscriptionOAuth(
    workspaceId: string,
    request: Partial<ClaudeSubscriptionOAuthStartRequest> = {},
  ): Promise<ClaudeSubscriptionOAuthStartResponse> {
    return this.requestJson(
      "POST",
      `/v1/workspaces/${workspaceId}/model-providers/claude_subscription/oauth/start`,
      request,
    );
  }

  async completeWorkspaceClaudeSubscriptionOAuth(
    workspaceId: string,
    request: ClaudeSubscriptionOAuthCompleteRequest,
  ): Promise<ClaudeSubscriptionOAuthCompleteResponse> {
    return this.requestJson(
      "POST",
      `/v1/workspaces/${workspaceId}/model-providers/claude_subscription/oauth/complete`,
      request,
    );
  }

  async startOrganizationClaudeSubscriptionOAuth(
    organizationId: string,
    request: Pick<ClaudeSubscriptionOAuthStartRequest, "reconnectAccountId"> = {},
  ): Promise<ClaudeSubscriptionOAuthStartResponse> {
    return this.requestJson(
      "POST",
      `/v1/organizations/${organizationId}/model-providers/claude_subscription/oauth/start`,
      request,
    );
  }

  async completeOrganizationClaudeSubscriptionOAuth(
    organizationId: string,
    request: ClaudeSubscriptionOAuthCompleteRequest,
  ): Promise<ClaudeSubscriptionOAuthCompleteResponse> {
    return this.requestJson(
      "POST",
      `/v1/organizations/${organizationId}/model-providers/claude_subscription/oauth/complete`,
      request,
    );
  }

  async refreshWorkspaceClaudeSubscriptionUsage(
    workspaceId: string,
  ): Promise<ClaudeSubscriptionUsage> {
    return this.requestJson(
      "POST",
      `/v1/workspaces/${workspaceId}/model-providers/claude_subscription/usage/refresh`,
      {},
    );
  }

  async getOrganizationClaudeSubscriptionUsage(
    organizationId: string,
  ): Promise<ClaudeSubscriptionUsage> {
    return this.requestJson(
      "GET",
      `/v1/organizations/${organizationId}/model-providers/claude_subscription/usage`,
    );
  }

  async refreshOrganizationClaudeSubscriptionUsage(
    organizationId: string,
  ): Promise<ClaudeSubscriptionUsage> {
    return this.requestJson(
      "POST",
      `/v1/organizations/${organizationId}/model-providers/claude_subscription/usage/refresh`,
      {},
    );
  }

  /** Connection state + the codex models the workspace may select (empty until connected). */
  async codexStatus(workspaceId: string): Promise<CodexConnectionStatus> {
    return await this.requestJson<CodexConnectionStatus>(
      "GET",
      `/v1/workspaces/${workspaceId}/codex/status`,
    );
  }

  /**
   * Begin device-code login: show `userCode` at `verificationUri`, then poll
   * with `state`. `scope: "user"` connects the person's own subscription from
   * this workspace; it is kept in their own Personal workspace.
   */
  async codexConnectStart(
    workspaceId: string,
    options: { scope?: "user" } = {},
  ): Promise<CodexConnectStart> {
    // Always a JSON body: signed-in browsers are admitted to subscription
    // mutations only as same-origin JSON requests.
    return await this.requestJson<CodexConnectStart>(
      "POST",
      `/v1/workspaces/${workspaceId}/codex/connect/start`,
      options.scope ? { scope: options.scope } : {},
    );
  }

  /** Poll device-code authorization with the `state` from {@link codexConnectStart}. */
  async codexConnectPoll(workspaceId: string, state: string): Promise<CodexConnectPoll> {
    return await this.requestJson<CodexConnectPoll>(
      "POST",
      `/v1/workspaces/${workspaceId}/codex/connect/poll`,
      { state },
    );
  }

  /** Remaining usage / limits for the connected (ACTIVE) subscription. Back-compat. */
  async codexUsage(workspaceId: string): Promise<CodexUsage> {
    return await this.requestJson<CodexUsage>("GET", `/v1/workspaces/${workspaceId}/codex/usage`);
  }

  /** Live per-account usage read (refreshes THIS account's bearer; writes the cache). */
  async codexAccountUsage(workspaceId: string, accountId: string): Promise<CodexUsage> {
    return await this.requestJson<CodexUsage>(
      "GET",
      `/v1/workspaces/${workspaceId}/codex/accounts/${accountId}/usage`,
    );
  }

  /** Inspect an organization account even when it is paused or assigned nowhere. */
  async organizationCodexAccountUsage(
    organizationId: string,
    accountId: string,
  ): Promise<CodexUsage> {
    return await this.requestJson<CodexUsage>(
      "GET",
      `/v1/organizations/${organizationId}/codex/accounts/${encodeURIComponent(accountId)}/usage`,
    );
  }

  /** Batched live refresh across every connected account, keyed by credential id. */
  async refreshCodexUsage(workspaceId: string): Promise<{ usage: CodexUsageMap }> {
    return await this.requestJson<{ usage: CodexUsageMap }>(
      "POST",
      `/v1/workspaces/${workspaceId}/codex/usage/refresh`,
    );
  }

  /**
   * Independently-settled quota + reset-credit overview for every account.
   * By default it reads the provider live. `source: "stored"` answers at once
   * from each account's last saved usage reading and reset count, with no
   * provider call (reset details are then `count_only`, or `unknown` with no
   * saved count, and nothing is actionable): show it first, then replace it
   * with the live overview.
   */
  async codexOverview(
    workspaceId: string,
    options: { source?: "stored" | "live" } = {},
  ): Promise<CodexOverviewResponse> {
    return await this.requestJson<CodexOverviewResponse>(
      "GET",
      `/v1/workspaces/${workspaceId}/codex/overview${options.source === "stored" ? "?source=stored" : ""}`,
    );
  }

  /** Disconnect ALL accounts (legacy workspace-wide). Prefer `disconnectCodexAccount`. */
  async codexDisconnect(workspaceId: string): Promise<{ disconnected: boolean }> {
    return await this.requestJson<{ disconnected: boolean }>(
      "DELETE",
      `/v1/workspaces/${workspaceId}/codex`,
    );
  }

  /** List every connected Codex account + the workspace active pointer + settings. */
  async listCodexAccounts(workspaceId: string): Promise<CodexAccountsResponse> {
    return await this.requestJson<CodexAccountsResponse>(
      "GET",
      `/v1/workspaces/${workspaceId}/codex/accounts`,
    );
  }

  /**
   * Session-authorized Codex choices plus the current accepted account.
   * @deprecated Use getSessionModelAccount for provider-neutral choices.
   */
  async listSessionCodexAccounts(
    workspaceId: string,
    sessionId: string,
  ): Promise<SessionCodexAccountsResponse> {
    return await this.requestJson<SessionCodexAccountsResponse>(
      "GET",
      `${sessionPath(workspaceId, sessionId)}/codex-accounts`,
    );
  }

  /** Switch the workspace ACTIVE Codex account (the one unpinned sessions use). */
  async activateCodexAccount(
    workspaceId: string,
    accountId: string,
  ): Promise<{ activated: boolean; accountId: string }> {
    return await this.requestJson<{ activated: boolean; accountId: string }>(
      "POST",
      `/v1/workspaces/${workspaceId}/codex/accounts/${accountId}/activate`,
    );
  }

  /** Designate one owner-connected subscription for Apps only. */
  async designateCodexAppsAccount(
    workspaceId: string,
    accountId: string,
    expectedVersion: number,
  ): Promise<CodexAppsUpdate> {
    return await this.requestJson<CodexAppsUpdate>(
      "POST",
      `/v1/workspaces/${workspaceId}/codex/apps`,
      { accountId, expectedVersion },
    );
  }

  /** Clear the Apps credential without changing any inference selection. */
  async clearCodexAppsAccount(
    workspaceId: string,
    expectedVersion: number,
  ): Promise<CodexAppsUpdate> {
    return await this.requestJson<CodexAppsUpdate>(
      "DELETE",
      `/v1/workspaces/${workspaceId}/codex/apps`,
      { expectedVersion },
    );
  }

  /** Enable or disable Codex auto-rotation. Returns the effective settings. */
  async setCodexRotationSettings(
    workspaceId: string,
    patch: {
      rotationEnabled?: boolean;
      /** @deprecated Rotation now has one effective sharded strategy. */
      rotationStrategy?: CodexRotationSettings["rotationStrategy"];
    },
  ): Promise<CodexRotationSettings> {
    return await this.requestJson<CodexRotationSettings>(
      "PATCH",
      `/v1/workspaces/${workspaceId}/codex/settings`,
      patch,
    );
  }

  /** Toggle only NEW automatic allocations under independent allocator OCC. */
  async setCodexAccountAllocator(
    workspaceId: string,
    accountId: string,
    input: { enabled: boolean; expectedVersion: number },
  ): Promise<CodexAllocatorUpdate> {
    return await this.requestJson<CodexAllocatorUpdate>(
      "PATCH",
      `/v1/workspaces/${workspaceId}/codex/accounts/${accountId}/allocator`,
      input,
    );
  }

  /** Disconnect ONE Codex account by id (re-picks active when the removed one was active). */
  async disconnectCodexAccount(
    workspaceId: string,
    accountId: string,
  ): Promise<{ disconnected: boolean; newActiveId: string | null }> {
    return await this.requestJson<{
      disconnected: boolean;
      newActiveId: string | null;
    }>("DELETE", `/v1/workspaces/${workspaceId}/codex/accounts/${accountId}`);
  }

  /** Rename a Codex account (label only in P1). */
  async renameCodexAccount(
    workspaceId: string,
    accountId: string,
    label: string | null,
  ): Promise<CodexAccount> {
    return await this.requestJson<CodexAccount>(
      "PATCH",
      `/v1/workspaces/${workspaceId}/codex/accounts/${accountId}`,
      { label },
    );
  }

  /**
   * Pin/unpin a Codex account without changing another provider's binding.
   * @deprecated Use setSessionModelAccount with provider: "codex" and
   * connectionId: null for Automatic, or the selected account id.
   */
  async pinSessionCodexAccount(
    workspaceId: string,
    sessionId: string,
    target: string,
  ): Promise<{ pinned: string; appliedTo?: "waiting_turn" | "next_turn" }> {
    return await this.requestJson<{
      pinned: string;
      appliedTo?: "waiting_turn" | "next_turn";
    }>("POST", `${sessionPath(workspaceId, sessionId)}/codex-account`, {
      target,
    });
  }

  async listOrganizationSuperGrokAccounts(
    organizationId: string,
  ): Promise<SuperGrokAccountsResponse> {
    return await this.requestJson("GET", `/v1/organizations/${organizationId}/supergrok/accounts`);
  }
  async organizationSupergrokConnectStart(organizationId: string): Promise<SuperGrokConnectStart> {
    return await this.requestJson(
      "POST",
      `/v1/organizations/${organizationId}/supergrok/connect/start`,
      {},
    );
  }
  async organizationSupergrokConnectPoll(
    organizationId: string,
    state: string,
  ): Promise<SuperGrokConnectPoll> {
    return await this.requestJson(
      "POST",
      `/v1/organizations/${organizationId}/supergrok/connect/poll`,
      { state },
    );
  }
  async activateOrganizationSuperGrokAccount(
    organizationId: string,
    accountId: string,
  ): Promise<{ updated: boolean }> {
    return await this.requestJson(
      "POST",
      `/v1/organizations/${organizationId}/supergrok/accounts/${accountId}/activate`,
      {},
    );
  }
  async setOrganizationSuperGrokRotationSettings(
    organizationId: string,
    patch: { rotationEnabled: boolean },
  ): Promise<SuperGrokRotationSettings> {
    return await this.requestJson(
      "PATCH",
      `/v1/organizations/${organizationId}/supergrok/settings`,
      patch,
    );
  }
  async setOrganizationSuperGrokAccountAllocator(
    organizationId: string,
    accountId: string,
    input: { enabled: boolean; expectedVersion: number },
  ): Promise<{ updated: boolean }> {
    return await this.requestJson(
      "PATCH",
      `/v1/organizations/${organizationId}/supergrok/accounts/${accountId}/allocator`,
      input,
    );
  }
  async renameOrganizationSuperGrokAccount(
    organizationId: string,
    accountId: string,
    label: string | null,
  ): Promise<{ updated: boolean }> {
    return await this.requestJson(
      "PATCH",
      `/v1/organizations/${organizationId}/supergrok/accounts/${accountId}`,
      { label },
    );
  }
  async disconnectOrganizationSuperGrokAccount(
    organizationId: string,
    accountId: string,
  ): Promise<{ disconnected: boolean }> {
    return await this.requestJson(
      "DELETE",
      `/v1/organizations/${organizationId}/supergrok/accounts/${accountId}`,
      {},
    );
  }

  async supergrokStatus(workspaceId: string): Promise<SuperGrokConnectionStatus> {
    return await this.requestJson<SuperGrokConnectionStatus>(
      "GET",
      `/v1/workspaces/${workspaceId}/supergrok/status`,
    );
  }

  async supergrokConnectStart(
    workspaceId: string,
    scope: Exclude<SuperGrokAccountScope, "organization"> = "workspace",
  ): Promise<SuperGrokConnectStart> {
    return await this.requestJson<SuperGrokConnectStart>(
      "POST",
      `/v1/workspaces/${workspaceId}/supergrok/connect/start`,
      { scope },
    );
  }

  async supergrokConnectPoll(workspaceId: string, state: string): Promise<SuperGrokConnectPoll> {
    return await this.requestJson<SuperGrokConnectPoll>(
      "POST",
      `/v1/workspaces/${workspaceId}/supergrok/connect/poll`,
      { state },
    );
  }

  async listSuperGrokAccounts(workspaceId: string): Promise<SuperGrokAccountsResponse> {
    return await this.requestJson<SuperGrokAccountsResponse>(
      "GET",
      `/v1/workspaces/${workspaceId}/supergrok/accounts`,
    );
  }

  async activateSuperGrokAccount(
    workspaceId: string,
    accountId: string,
  ): Promise<{ activated: boolean; accountId: string }> {
    return await this.requestJson<{ activated: boolean; accountId: string }>(
      "POST",
      `/v1/workspaces/${workspaceId}/supergrok/accounts/${accountId}/activate`,
      {},
    );
  }

  async setSuperGrokRotationSettings(
    workspaceId: string,
    patch: { rotationEnabled: boolean },
  ): Promise<SuperGrokRotationSettings> {
    return await this.requestJson<SuperGrokRotationSettings>(
      "PATCH",
      `/v1/workspaces/${workspaceId}/supergrok/settings`,
      patch,
    );
  }

  async setSuperGrokAccountAllocator(
    workspaceId: string,
    accountId: string,
    input: { enabled: boolean; expectedVersion: number },
  ): Promise<SuperGrokAllocatorUpdate> {
    return await this.requestJson<SuperGrokAllocatorUpdate>(
      "PATCH",
      `/v1/workspaces/${workspaceId}/supergrok/accounts/${accountId}/allocator`,
      input,
    );
  }

  async renameSuperGrokAccount(
    workspaceId: string,
    accountId: string,
    label: string | null,
  ): Promise<SuperGrokAccount> {
    return await this.requestJson<SuperGrokAccount>(
      "PATCH",
      `/v1/workspaces/${workspaceId}/supergrok/accounts/${accountId}`,
      { label },
    );
  }

  async disconnectSuperGrokAccount(
    workspaceId: string,
    accountId: string,
  ): Promise<{ disconnected: boolean; newActiveId: string | null }> {
    return await this.requestJson<{
      disconnected: boolean;
      newActiveId: string | null;
    }>("DELETE", `/v1/workspaces/${workspaceId}/supergrok/accounts/${accountId}`, {});
  }
}
