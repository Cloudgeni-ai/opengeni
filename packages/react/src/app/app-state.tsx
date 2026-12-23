// The session UI's app state: client configuration, the signed-in principal
// and its workspace access, and the cross-route console state (model choice,
// repository and tool selection, the open session and its event feed, session
// creation). Every host renders the session UI on top of this one state
// machine: the web app with its own sign-in (`authority: "app"`), embeds with a
// client the embedding page already authenticated (`authority: "host"`).
import { useCallback, useMemo, useRef } from "react";
import { type AppContextValue, useLatestCallback } from "./app-context";
import { useAppAuth } from "./app-state/auth";
import { useAppBootstrap } from "./app-state/bootstrap";
import { useAppStateFields } from "./app-state/fields";
import { useGitHubAccount } from "./app-state/github-account";
import { useRepositoryActions } from "./app-state/repository-actions";
import { useSessionStart } from "./app-state/session-start";
import { useSignInActions } from "./app-state/sign-in";
import type { AppStateHost, AppStateOptions } from "./app-state/types";
import { useWorkspaceActions } from "./app-state/workspace-actions";
import { useWorkspaceReset } from "./app-state/workspace-reset";
import { useWorkspaceTools } from "./app-state/workspace-tools";
import { useEmbedded, useHostMessageContext, useHostMessageContextTools } from "./lib/app-host";
import type { PageHost } from "./lib/navigation";
import { withWorkspaceClientConfig } from "./lib/workspace-client-config";

export { PRINCIPAL_RECHECK_INTERVAL_MS } from "./app-state/auth";
export {
  GITHUB_STATUS_TOAST_ID,
  PERSONAL_GITHUB_STATUS_TOAST_ID,
  PERSONAL_GITHUB_RECONNECT_TOAST_ID,
  showPersonalGitHubReconnectToast,
} from "./app-state/personal-github-toast";
export * from "./app-state/slack-link";
export type { AppStateHost, AppStateOptions, AppState } from "./app-state/types";

export function useAppState(host: AppStateHost, appStateOptions: AppStateOptions) {
  const messageContext = useHostMessageContext();
  const embedded = useEmbedded();
  const hostMessageContext = useRef(messageContext);
  hostMessageContext.current = messageContext;
  const messageContextTools = useHostMessageContextTools();
  const hostMessageContextTools = useRef(messageContextTools);
  hostMessageContextTools.current = messageContextTools;
  const {
    captureProductEvent,
    checkDeploymentRevision,
    clearStoredAccessKey,
    configureManagedActorEpoch,
    createOpenGeniClient,
    fetchAuthSession,
    fetchClientConfig,
    getStoredAccessKey,
    managedSignInExpected,
    setStoredAccessKey,
    signInEmail,
    signOutManaged,
    signUpEmail,
    startManagedSocialSignIn,
    signInPasskey,
    signUpPasskey,
    slackLink,
    subscribeSignInLost,
  } = host;
  const fields = useAppStateFields({ host, getStoredAccessKey, slackLink });
  const {
    session,
    sessionChannelProjectionAuthority,
    sessionCreationHandoff,
    clientConfig,
    workspaceConfig,
    configError,
    setConfigError,
    setConfigRequestVersion,
    authSession,
    accessContext,
    workspaces,
    managedSelfContext,
    slackLinkContinuationWorkspaceId,
    setSlackLinkContinuationWorkspaceId,
    slackLinkLinkedWorkspaceId,
    setSlackLinkLinkedWorkspaceId,
    invalidSlackLinkQueryWorkspaceId,
    accessLoading,
    accessError,
    creditRequired,
    setCreditRequired,
    setModel,
    setReasoningEffort,
    setLatencyMode,
    model,
    reasoningEffort,
    latencyMode,
    inspectorOpen,
    setInspectorOpen,
    inspectorHint,
    setInspectorHint,
    connectionState,
    setConnectionState,
    sessionEventFeedStore,
    manualRepos,
    setManualRepos,
    manualReposOpen,
    setManualReposOpen,
    selectedRepoIds,
    setSelectedRepoIds,
    selectedRepoRefs,
    setSelectedRepoRefs,
    githubRepos,
    githubStatus,
    githubStatusFailed,
    githubCatalogReady,
    personalGitHubStatus,
    personalGitHubRepositories,
    personalGitHubSelection,
    personalGitHubCatalogReady,
    personalGitHubBusy,
    selectedPersonalGitHubRepoIds,
    setSelectedPersonalGitHubRepoIds,
    selectedPersonalGitHubRepoRefs,
    setSelectedPersonalGitHubRepoRefs,
    personalGitHubAuthority,
    githubOrg,
    setGithubOrg,
    workspaceCapabilityCatalog,
    workspaceMemberIntegrationSetup,
    workspaceMcpCatalogReady,
    workspaceMcpCatalogLoadedSuccessfully,
    selectedCapabilityToolIds,
    setSelectedCapabilityToolIds,
    workspaceStateOwnerId,
    pendingCreateAttempt,
    busy,
    repoBusy,
    githubAppBusy,
    hasAccessKey,
    accessKeyDraft,
    setAccessKeyDraft,
    accessKeyVersion,
    setAccessKeyVersion,
  } = fields;
  const auth = useAppAuth({
    fields,
    host,
    configureManagedActorEpoch,
    createOpenGeniClient,
    signInPasskey,
    signUpPasskey,
  });
  const {
    keyAuthRequired,
    managedAuthRequired,
    browserAccountsConfigured,
    browserAccountsEnabled,
    managedEmailVerificationRequired,
    managedSocialProviders,
    managedPasskeySignIn,
    managedPasskeySignUp,
    managedNewSignupsEnabled,
    defaultWorkspaceId,
    client,
    setSession,
  } = auth;
  const reset = useWorkspaceReset({ fields, auth, fetchClientConfig, slackLink });
  const {
    resetSessionView,
    resetWorkspaceIntegrations,
    prepareWorkspaceTransition,
    captureWorkspaceInvocation,
    ownsWorkspaceInvocation,
    refreshWorkspaceConfig,
  } = reset;
  useAppBootstrap({
    fields,
    auth,
    reset,
    appStateOptions,
    checkDeploymentRevision,
    fetchAuthSession,
    fetchClientConfig,
    managedSignInExpected: host.authority === "app" ? managedSignInExpected : undefined,
    subscribeSignInLost,
  });
  const workspaceTools = useWorkspaceTools({ fields, auth });
  const {
    repositoryGroups,
    toolMcpServers,
    routedWorkspace,
    workspaceDefaultToolIds,
    currentResources,
    repositoryValidationError,
  } = workspaceTools;
  const {
    createWorkspace,
    renameWorkspace,
    setWorkspaceInferenceControl,
    refreshWorkspace,
    updateWorkspaceSettings,
    setWorkspaceDefaultRig,
    updateSessionTitle,
    updateSessionProfile,
    updateSessionPin,
    deleteWorkspace,
  } = useWorkspaceActions({ fields, auth, reset, captureProductEvent });
  const githubAccount = useGitHubAccount({ fields, auth });
  const {
    refreshGitHub,
    refreshPersonalGitHub,
    beginPersonalGitHubOAuth,
    disconnectPersonalGitHub,
    searchPersonalGitHubRepositories,
    savePersonalGitHubRepositories,
    ensurePersonalGitHubAuthority,
    togglePersonalGitHubRepository,
  } = githubAccount;
  const { refreshWorkspaceMcpServers, startSession } = useSessionStart({
    fields,
    auth,
    workspaceTools,
    hostMessageContext,
    hostMessageContextTools,
    captureProductEvent,
  });
  const repositoryActions = useRepositoryActions({ fields, auth, reset, githubAccount, embedded });
  const { startGitHubAppManifestFlow, disconnectGitHubInstallation, toggleGitHubRepository } =
    repositoryActions;
  const {
    saveAccessKey,
    handleManagedAuth,
    handleManagedSessionSetSignup,
    handleManagedSocialAuth,
    handleManagedPasskeyAuth,
    contextAddManualRepository,
    contextForgetAccessKey,
    contextHandleManagedSignOut,
    contextHandleBrowserActorTransition,
    revalidatePrincipalAccess,
    completeOrganizationOnboarding,
    refreshPrincipalAccess,
  } = useSignInActions({
    fields,
    auth,
    reset,
    repositoryActions,
    captureProductEvent,
    clearStoredAccessKey,
    configureManagedActorEpoch,
    fetchAuthSession,
    setStoredAccessKey,
    signInEmail,
    signOutManaged,
    signUpEmail,
    startManagedSocialSignIn,
    signInPasskey,
    signUpPasskey,
    slackLink,
  });
  const contextRefreshPrincipalAccess = useLatestCallback(refreshPrincipalAccess);
  const contextCreateWorkspace = useLatestCallback(createWorkspace);
  const contextRenameWorkspace = useLatestCallback(renameWorkspace);
  const contextSetWorkspaceInferenceControl = useLatestCallback(setWorkspaceInferenceControl);
  const contextUpdateWorkspaceSettings = useLatestCallback(updateWorkspaceSettings);
  const contextSetWorkspaceDefaultRig = useLatestCallback(setWorkspaceDefaultRig);
  const contextUpdateSessionTitle = useLatestCallback(updateSessionTitle);
  const contextUpdateSessionProfile = useLatestCallback(updateSessionProfile);
  const contextUpdateSessionPin = useLatestCallback(updateSessionPin);
  const contextDeleteWorkspace = useLatestCallback(deleteWorkspace);
  const contextStartGitHubAppManifestFlow = useLatestCallback(startGitHubAppManifestFlow);
  const contextDisconnectGitHubInstallation = useLatestCallback(disconnectGitHubInstallation);
  const contextToggleGitHubRepository = useLatestCallback(toggleGitHubRepository);
  const contextConnectPersonalGitHub = useLatestCallback((workspaceId: string, page?: PageHost) =>
    beginPersonalGitHubOAuth(workspaceId, false, undefined, page),
  );
  const contextReconnectPersonalGitHub = useLatestCallback((workspaceId: string, page?: PageHost) =>
    beginPersonalGitHubOAuth(workspaceId, true, undefined, page),
  );
  const contextDisconnectPersonalGitHub = useLatestCallback(disconnectPersonalGitHub);
  const contextSavePersonalGitHubRepositories = useLatestCallback(savePersonalGitHubRepositories);
  const contextSearchPersonalGitHubRepositories = useLatestCallback(
    searchPersonalGitHubRepositories,
  );
  const contextEnsurePersonalGitHubAuthority = useLatestCallback(ensurePersonalGitHubAuthority);
  const contextTogglePersonalGitHubRepository = useLatestCallback(togglePersonalGitHubRepository);
  const contextStartSession = useLatestCallback(startSession);
  const preparePendingSlackLink = useCallback(
    async (workspaceId: string) =>
      await slackLink.prepare(
        workspaceId,
        async (token) =>
          await client.prepareSlackUserLinkAccess(workspaceId, {
            linkToken: token,
          }),
      ),
    [client, slackLink],
  );
  const clearSlackLinkContinuation = useCallback(() => {
    slackLink.clear();
    setSlackLinkContinuationWorkspaceId(null);
    setSlackLinkLinkedWorkspaceId(null);
  }, [slackLink, setSlackLinkContinuationWorkspaceId, setSlackLinkLinkedWorkspaceId]);
  const completeSlackLinkContinuation = useCallback(
    (workspaceId: string) => {
      slackLink.clear();
      setSlackLinkContinuationWorkspaceId(null);
      setSlackLinkLinkedWorkspaceId(workspaceId);
    },
    [slackLink, setSlackLinkContinuationWorkspaceId, setSlackLinkLinkedWorkspaceId],
  );

  // Its own memo: a new session or connection state must not give every reader
  // of the configuration a new object.
  const openWorkspaceClientConfig = useMemo(
    () => (clientConfig ? withWorkspaceClientConfig(clientConfig, workspaceConfig) : null),
    [clientConfig, workspaceConfig],
  );

  const appContext = useMemo<AppContextValue | null>(() => {
    return openWorkspaceClientConfig && accessContext
      ? ({
          client,
          clientConfig: openWorkspaceClientConfig,
          refreshWorkspaceConfig,
          authSession: authSession ?? null,
          accessContext,
          workspaces,
          managedSelfContext,
          slackLinkContinuationWorkspaceId,
          slackLinkLinkedWorkspaceId,
          invalidSlackLinkQueryWorkspaceId,
          preparePendingSlackLink,
          clearSlackLinkContinuation,
          completeSlackLinkContinuation,
          accessKeyVersion,
          keyAuthRequired: keyAuthRequired === true,
          model,
          setModel,
          reasoningEffort,
          setReasoningEffort,
          latencyMode,
          setLatencyMode,
          inspectorOpen,
          setInspectorOpen,
          inspectorHint,
          setInspectorHint,
          session,
          setSession,
          sessionChannelProjectionAuthority,
          sessionCreationHandoff,
          connectionState,
          setConnectionState,
          sessionEventFeedStore,
          manualRepos,
          setManualRepos,
          manualReposOpen,
          setManualReposOpen,
          selectedRepoIds,
          setSelectedRepoIds,
          selectedRepoRefs,
          setSelectedRepoRefs,
          githubRepos,
          githubStatus,
          githubStatusFailed,
          githubCatalogReady,
          personalGitHubStatus,
          personalGitHubRepositories,
          personalGitHubSelection,
          personalGitHubCatalogReady,
          personalGitHubBusy,
          selectedPersonalGitHubRepoIds,
          setSelectedPersonalGitHubRepoIds,
          selectedPersonalGitHubRepoRefs,
          setSelectedPersonalGitHubRepoRefs,
          personalGitHubAuthority,
          githubOrg,
          setGithubOrg,
          selectedCapabilityToolIds,
          setSelectedCapabilityToolIds,
          busy,
          repoBusy,
          githubAppBusy,
          repositoryGroups,
          toolMcpServers,
          workspaceDefaultToolIds,
          workspaceMcpCatalogReady,
          workspaceMcpCatalogLoadedSuccessfully,
          workspaceCapabilityCatalog,
          workspaceMemberIntegrationSetup,
          currentResources,
          repositoryValidationError,
          workspaceStateOwnerId,
          prepareWorkspaceTransition,
          captureWorkspaceInvocation,
          ownsWorkspaceInvocation,
          addManualRepository: contextAddManualRepository,
          forgetAccessKey: contextForgetAccessKey,
          handleManagedSignOut: contextHandleManagedSignOut,
          revalidatePrincipalAccess,
          refreshPrincipalAccess: contextRefreshPrincipalAccess,
          createWorkspace: contextCreateWorkspace,
          renameWorkspace: contextRenameWorkspace,
          setWorkspaceInferenceControl: contextSetWorkspaceInferenceControl,
          refreshWorkspace,
          updateWorkspaceSettings: contextUpdateWorkspaceSettings,
          setWorkspaceDefaultRig: contextSetWorkspaceDefaultRig,
          updateSessionTitle: contextUpdateSessionTitle,
          updateSessionProfile: contextUpdateSessionProfile,
          updateSessionPin: contextUpdateSessionPin,
          deleteWorkspace: contextDeleteWorkspace,
          refreshGitHub,
          refreshPersonalGitHub,
          connectPersonalGitHub: contextConnectPersonalGitHub,
          reconnectPersonalGitHub: contextReconnectPersonalGitHub,
          disconnectPersonalGitHub: contextDisconnectPersonalGitHub,
          savePersonalGitHubRepositories: contextSavePersonalGitHubRepositories,
          searchPersonalGitHubRepositories: contextSearchPersonalGitHubRepositories,
          ensurePersonalGitHubAuthority: contextEnsurePersonalGitHubAuthority,
          togglePersonalGitHubRepository: contextTogglePersonalGitHubRepository,
          refreshWorkspaceMcpServers,
          startGitHubAppManifestFlow: contextStartGitHubAppManifestFlow,
          disconnectGitHubInstallation: contextDisconnectGitHubInstallation,
          toggleGitHubRepository: contextToggleGitHubRepository,
          startSession: contextStartSession,
          resetSessionView,
          resetWorkspaceIntegrations,
        } satisfies AppContextValue)
      : null;
  }, [
    accessContext,
    accessKeyVersion,
    authSession,
    busy,
    captureWorkspaceInvocation,
    clearSlackLinkContinuation,
    completeSlackLinkContinuation,
    client,
    openWorkspaceClientConfig,
    refreshWorkspaceConfig,
    connectionState,
    contextAddManualRepository,
    contextCreateWorkspace,
    contextDeleteWorkspace,
    contextConnectPersonalGitHub,
    contextDisconnectPersonalGitHub,
    contextEnsurePersonalGitHubAuthority,
    contextForgetAccessKey,
    contextHandleManagedSignOut,
    contextRenameWorkspace,
    contextReconnectPersonalGitHub,
    contextSavePersonalGitHubRepositories,
    contextSearchPersonalGitHubRepositories,
    contextSetWorkspaceInferenceControl,
    contextUpdateSessionProfile,
    contextSetWorkspaceDefaultRig,
    contextDisconnectGitHubInstallation,
    contextStartGitHubAppManifestFlow,
    contextStartSession,
    contextToggleGitHubRepository,
    contextTogglePersonalGitHubRepository,
    contextUpdateSessionPin,
    contextUpdateSessionTitle,
    contextUpdateWorkspaceSettings,
    currentResources,
    repositoryValidationError,
    githubAppBusy,
    githubOrg,
    githubRepos,
    githubStatus,
    githubStatusFailed,
    personalGitHubStatus,
    personalGitHubRepositories,
    personalGitHubSelection,
    personalGitHubCatalogReady,
    personalGitHubBusy,
    selectedPersonalGitHubRepoIds,
    selectedPersonalGitHubRepoRefs,
    personalGitHubAuthority,
    githubCatalogReady,
    inspectorOpen,
    inspectorHint,
    invalidSlackLinkQueryWorkspaceId,
    keyAuthRequired,
    manualRepos,
    manualReposOpen,
    managedSelfContext,
    model,
    ownsWorkspaceInvocation,
    preparePendingSlackLink,
    prepareWorkspaceTransition,
    slackLinkContinuationWorkspaceId,
    slackLinkLinkedWorkspaceId,
    latencyMode,
    reasoningEffort,
    revalidatePrincipalAccess,
    contextRefreshPrincipalAccess,
    refreshGitHub,
    refreshPersonalGitHub,
    refreshWorkspace,
    refreshWorkspaceMcpServers,
    repoBusy,
    repositoryGroups,
    resetSessionView,
    resetWorkspaceIntegrations,
    selectedCapabilityToolIds,
    selectedRepoIds,
    selectedRepoRefs,
    session,
    sessionChannelProjectionAuthority,
    sessionCreationHandoff,
    sessionEventFeedStore,
    setSession,
    toolMcpServers,
    workspaceDefaultToolIds,
    workspaceMcpCatalogReady,
    workspaceMcpCatalogLoadedSuccessfully,
    workspaceCapabilityCatalog,
    workspaceMemberIntegrationSetup,
    workspaceStateOwnerId,
    workspaces,
    setModel,
    setReasoningEffort,
    setLatencyMode,
    setInspectorOpen,
    setInspectorHint,
    setConnectionState,
    setManualRepos,
    setManualReposOpen,
    setSelectedRepoIds,
    setSelectedRepoRefs,
    setSelectedPersonalGitHubRepoIds,
    setSelectedPersonalGitHubRepoRefs,
    setGithubOrg,
    setSelectedCapabilityToolIds,
  ]);

  return {
    appContext,
    client,
    clientConfig,
    configError,
    retryClientConfig: () => {
      // A calm waiting state stays up while the retry runs.
      setConfigError((current) => (current?.recovering ? current : null));
      setConfigRequestVersion((version) => version + 1);
    },
    authSession,
    accessContext,
    accessError,
    accessLoading,
    accessKeyVersion,
    retryAccess: () => setAccessKeyVersion((version) => version + 1),
    keyAuthRequired,
    hasAccessKey,
    accessKeyDraft,
    setAccessKeyDraft,
    saveAccessKey,
    managedAuthRequired,
    managedEmailVerificationRequired,
    managedNewSignupsEnabled,
    managedSocialProviders,
    managedPasskeySignIn,
    managedPasskeySignUp,
    browserAccountsConfigured,
    browserAccountsEnabled,
    handleManagedAuth,
    handleManagedSessionSetSignup,
    handleManagedSocialAuth,
    handleManagedPasskeyAuth,
    handleManagedSignOut: contextHandleManagedSignOut,
    handleBrowserActorTransition: contextHandleBrowserActorTransition,
    completeOrganizationOnboarding,
    revalidatePrincipalAccess,
    defaultWorkspaceId,
    slackLinkContinuationWorkspaceId,
    slackLinkLinkedWorkspaceId,
    routedWorkspace,
    creditRequired,
    setCreditRequired,
    mutationBusy: busy || repoBusy || githubAppBusy || pendingCreateAttempt.current !== null,
  };
}
