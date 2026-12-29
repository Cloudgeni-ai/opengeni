import { useCallback, useEffect } from "react";
import { startWorkspaceClientConfigRefresh } from "../lib/workspace-client-config";
import {
  type WorkspaceTransitionIdentity,
  beginWorkspaceTransition,
  invalidatePrincipalTransition,
  invalidateWorkspaceTransition,
  ownsWorkspaceTransition,
} from "../lib/workspace-transition";
import type { ClientConfig, SlackUserLinkAccessRequest } from "../types";
import type { AppAuth } from "./auth";
import type { AppStateFields } from "./fields";
import type { SlackLinkPreparePhase } from "./slack-link";

/** Clearing what belongs to the previous workspace or person. */
export function useWorkspaceReset({
  fields,
  auth,
  fetchClientConfig,
  slackLink,
}: {
  fields: AppStateFields;
  auth: AppAuth;
  fetchClientConfig: (
    signal?: AbortSignal | undefined,
    workspaceId?: string | undefined,
  ) => Promise<ClientConfig>;
  slackLink: {
    workspaceId: () => string | null;
    phase: () => SlackLinkPreparePhase;
    prepare: (
      requestedWorkspaceId: string,
      exchange: (token: string) => Promise<SlackUserLinkAccessRequest>,
    ) => Promise<SlackUserLinkAccessRequest | null>;
    clear: () => void;
  };
}) {
  const {
    sessionChannelProjectionAuthority,
    setSessionCreationHandoff,
    clientConfig,
    setWorkspaceConfig,
    workspaceConfigVersion,
    setWorkspaceConfigVersion,
    accessContext,
    setManagedSelfContext,
    setSlackLinkContinuationWorkspaceId,
    setSlackLinkLinkedWorkspaceId,
    setInspectorOpen,
    setConnectionState,
    sessionEventFeedStore,
    setManualRepos,
    setManualReposOpen,
    setNextRepoId,
    setSelectedRepoIds,
    setSelectedRepoRefs,
    setGithubRepos,
    setGithubStatus,
    setGithubStatusFailed,
    setGithubCatalogReady,
    setPersonalGitHubStatus,
    setPersonalGitHubRepositories,
    setPersonalGitHubSelection,
    setPersonalGitHubCatalogReady,
    setPersonalGitHubBusy,
    setSelectedPersonalGitHubRepoIds,
    setSelectedPersonalGitHubRepoRefs,
    setPersonalGitHubAuthorityCache,
    setGithubOrg,
    setWorkspaceMcpServers,
    setWorkspaceCapabilityCatalog,
    setWorkspaceMemberIntegrationSetup,
    setWorkspaceMcpCatalogReady,
    setWorkspaceMcpCatalogLoadedSuccessfully,
    setSelectedCapabilityToolIds,
    workspaceStateOwnerId,
    setWorkspaceStateOwnerId,
    workspaceTransitionIdentity,
    principalTransitionIdentity,
    activeCreateOperation,
    activeGitHubManifestOperation,
    activeGitHubDisconnectOperation,
    authPrincipalIdRef,
    accessPrincipalIdRef,
    managedSelfContextIdentityRef,
    seenCapabilityToolIds,
    githubRefreshId,
    personalGitHubRefreshId,
    mcpRefreshId,
    pendingCreateAttempt,
    appliedWorkspaceToolDefaultsKey,
    setBusy,
    setRepoBusy,
    setGithubAppBusy,
    accessKeyVersion,
  } = fields;
  const { authReady, setSession } = auth;

  const resetSessionView = useCallback(() => {
    setSession(null);
    setSessionCreationHandoff(null);
    setConnectionState("idle");
    sessionEventFeedStore.set(null);
  }, [sessionEventFeedStore, setSession, setSessionCreationHandoff, setConnectionState]);

  const resetWorkspaceIntegrations = useCallback(() => {
    setGithubStatus(null);
    setGithubStatusFailed(false);
    setGithubRepos([]);
    setGithubCatalogReady(false);
    setPersonalGitHubStatus(null);
    setPersonalGitHubRepositories([]);
    setPersonalGitHubSelection(null);
    setPersonalGitHubCatalogReady(false);
    setPersonalGitHubAuthorityCache(null);
    setWorkspaceMcpServers([]);
    setWorkspaceCapabilityCatalog([]);
    setWorkspaceMemberIntegrationSetup(undefined);
    setWorkspaceMcpCatalogReady(false);
    setWorkspaceMcpCatalogLoadedSuccessfully(false);
  }, [
    setGithubStatus,
    setGithubStatusFailed,
    setGithubRepos,
    setGithubCatalogReady,
    setPersonalGitHubStatus,
    setPersonalGitHubRepositories,
    setPersonalGitHubSelection,
    setPersonalGitHubCatalogReady,
    setPersonalGitHubAuthorityCache,
    setWorkspaceMcpServers,
    setWorkspaceCapabilityCatalog,
    setWorkspaceMemberIntegrationSetup,
    setWorkspaceMcpCatalogReady,
    setWorkspaceMcpCatalogLoadedSuccessfully,
  ]);

  const resetWorkspaceState = useCallback(
    (workspaceId: string | null, force: boolean) => {
      const previousWorkspaceId = workspaceTransitionIdentity.current.workspaceId;
      const transition =
        workspaceId === null
          ? {
              identity: invalidateWorkspaceTransition(workspaceTransitionIdentity.current),
              changed: true,
            }
          : beginWorkspaceTransition(workspaceTransitionIdentity.current, workspaceId);
      if (!force && !transition.changed) {
        return;
      }
      workspaceTransitionIdentity.current = transition.identity;
      if (previousWorkspaceId && (force || previousWorkspaceId !== workspaceId)) {
        sessionChannelProjectionAuthority.clearWorkspace(previousWorkspaceId);
      }
      activeCreateOperation.current = null;
      activeGitHubManifestOperation.current = null;
      activeGitHubDisconnectOperation.current = null;
      // Fence late non-abortable catalog/status responses before clearing the
      // projections they would otherwise be able to repopulate.
      githubRefreshId.current += 1;
      personalGitHubRefreshId.current += 1;
      mcpRefreshId.current += 1;
      pendingCreateAttempt.current = null;
      resetSessionView();
      setInspectorOpen(false);
      setManualRepos([]);
      setManualReposOpen(false);
      setNextRepoId(1);
      setSelectedRepoIds(new Set());
      setSelectedRepoRefs({});
      setSelectedPersonalGitHubRepoIds(new Set());
      setSelectedPersonalGitHubRepoRefs({});
      setSelectedCapabilityToolIds(new Set());
      seenCapabilityToolIds.current = new Set();
      appliedWorkspaceToolDefaultsKey.current = null;
      setGithubOrg("");
      setBusy(false);
      setRepoBusy(false);
      setGithubAppBusy(false);
      setPersonalGitHubBusy(false);
      resetWorkspaceIntegrations();
      setWorkspaceConfig(undefined);
      setWorkspaceStateOwnerId(workspaceId);
    },
    [
      resetSessionView,
      resetWorkspaceIntegrations,
      sessionChannelProjectionAuthority,
      workspaceTransitionIdentity,
      activeCreateOperation,
      activeGitHubManifestOperation,
      activeGitHubDisconnectOperation,
      githubRefreshId,
      personalGitHubRefreshId,
      mcpRefreshId,
      pendingCreateAttempt,
      setInspectorOpen,
      setManualRepos,
      setManualReposOpen,
      setNextRepoId,
      setSelectedRepoIds,
      setSelectedRepoRefs,
      setSelectedPersonalGitHubRepoIds,
      setSelectedPersonalGitHubRepoRefs,
      setSelectedCapabilityToolIds,
      seenCapabilityToolIds,
      appliedWorkspaceToolDefaultsKey,
      setGithubOrg,
      setBusy,
      setRepoBusy,
      setGithubAppBusy,
      setPersonalGitHubBusy,
      setWorkspaceConfig,
      setWorkspaceStateOwnerId,
    ],
  );

  const prepareWorkspaceTransition = useCallback(
    (workspaceId: string) => resetWorkspaceState(workspaceId, false),
    [resetWorkspaceState],
  );

  const captureWorkspaceInvocation = useCallback(
    (workspaceId: string): WorkspaceTransitionIdentity | null => {
      const accepted = workspaceTransitionIdentity.current;
      return ownsWorkspaceTransition(accepted, accepted, workspaceId) ? accepted : null;
    },
    [workspaceTransitionIdentity],
  );

  const ownsWorkspaceInvocation = useCallback(
    (workspaceId: string, accepted: WorkspaceTransitionIdentity): boolean =>
      ownsWorkspaceTransition(workspaceTransitionIdentity.current, accepted, workspaceId),
    [workspaceTransitionIdentity],
  );

  const clientConfigurationReady = clientConfig !== null;
  useEffect(() => {
    if (!clientConfigurationReady || !authReady || !workspaceStateOwnerId) return;
    const workspaceId = workspaceStateOwnerId;
    const accepted = captureWorkspaceInvocation(workspaceId);
    if (!accepted) return;
    return startWorkspaceClientConfigRefresh({
      read: (signal) => fetchClientConfig(signal, workspaceId),
      ownsWorkspace: () => ownsWorkspaceInvocation(workspaceId, accepted),
      apply: setWorkspaceConfig,
      subscribeFocus: (refresh) => {
        window.addEventListener("focus", refresh);
        return () => window.removeEventListener("focus", refresh);
      },
    });
  }, [
    fetchClientConfig,
    clientConfigurationReady,
    authReady,
    workspaceStateOwnerId,
    workspaceConfigVersion,
    accessContext?.subjectId,
    accessKeyVersion,
    captureWorkspaceInvocation,
    ownsWorkspaceInvocation,
    setWorkspaceConfig,
  ]);
  const refreshWorkspaceConfig = useCallback(
    () => setWorkspaceConfigVersion((version) => version + 1),
    [setWorkspaceConfigVersion],
  );

  const invalidatePrincipalWorkspaceState = useCallback(
    (options?: { preservePendingSlackLink?: boolean }) => {
      principalTransitionIdentity.current = invalidatePrincipalTransition(
        principalTransitionIdentity.current,
      );
      authPrincipalIdRef.current = null;
      accessPrincipalIdRef.current = null;
      managedSelfContextIdentityRef.current = null;
      setManagedSelfContext(null);
      if (options?.preservePendingSlackLink !== true) {
        slackLink.clear();
        setSlackLinkContinuationWorkspaceId(null);
        setSlackLinkLinkedWorkspaceId(null);
      }
      resetWorkspaceState(null, true);
    },
    [
      resetWorkspaceState,
      slackLink,
      principalTransitionIdentity,
      authPrincipalIdRef,
      accessPrincipalIdRef,
      managedSelfContextIdentityRef,
      setManagedSelfContext,
      setSlackLinkContinuationWorkspaceId,
      setSlackLinkLinkedWorkspaceId,
    ],
  );

  return {
    resetSessionView,
    resetWorkspaceIntegrations,
    prepareWorkspaceTransition,
    captureWorkspaceInvocation,
    ownsWorkspaceInvocation,
    refreshWorkspaceConfig,
    invalidatePrincipalWorkspaceState,
  };
}

export type WorkspaceReset = ReturnType<typeof useWorkspaceReset>;
