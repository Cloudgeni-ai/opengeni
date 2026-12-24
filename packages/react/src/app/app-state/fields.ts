import type { ChatClient } from "@opengeni/sdk";
import { useCallback, useEffect, useInsertionEffect, useMemo, useRef, useState } from "react";
import type { SessionEventsConnectionState } from "../../hooks/use-session-events/types";
import {
  type AppContextValue,
  type SessionCreationHandoff,
  createSessionEventFeedStore,
} from "../app-context";
import type { CreditRequired } from "../components/credit-required-gate";
import type { AnalyticsEventName, AnalyticsProperties } from "../lib/analytics-types";
import type { BootstrapErrorPresentation } from "../lib/bootstrap-error";
import { useForgetListSearchesOnSubjectChange } from "../lib/list-search";
import type { ManagedSelfContext, ManagedSelfContextIdentity } from "../lib/managed-self-context";
import { createNewestWins } from "../lib/newest-wins";
import type { PersonalGitHubAuthorityCache } from "../lib/personal-github-authority";
import { createQuietRetry } from "../lib/quiet-retry";
import type { PendingCreateAttempt } from "../lib/session-create";
import { creationHandoffReconciled } from "../lib/session-creation-handoff";
import { SessionChannelProjectionAuthority } from "../lib/session-pins";
import type { IntelligenceEffort, McpServerOption, RepoDraft } from "../lib/session-tools";
import { useSimplifiedInterface } from "../lib/simplified-interface";
import { simplifiedInterfaceModelPolicy } from "../lib/simplified-interface-model";
import type { WorkspaceClientConfig } from "../lib/workspace-client-config";
import type {
  PrincipalTransitionIdentity,
  WorkspaceOperationIdentity,
  WorkspaceTransitionIdentity,
} from "../lib/workspace-transition";
import { type WorkspaceListChange, createWorkspaceChangeLog } from "../lib/workspaces";
import type {
  AccessContext,
  AuthSession,
  CapabilityCatalogItem,
  CapabilityCatalogResponse,
  ClientConfig,
  GitHubAppInfo,
  GitHubRepository,
  LatencyMode,
  PersonalGitHubConnectionStatusResponse,
  PersonalGitHubRepositoryCatalogItem,
  PersonalGitHubRepositorySelectionState,
  Session,
  SlackUserLinkAccessRequest,
  Workspace,
} from "../types";
import type { PersonalGitHubReconnectToast } from "./personal-github-toast";
import type { SlackLinkPreparePhase } from "./slack-link";

/** What the app remembers between renders: the person, workspaces, repositories, tools and requests in flight. */
export function useAppStateFields({
  host,
  getStoredAccessKey,
  slackLink,
}: {
  host: Readonly<{
    authority: "app" | "host";
    createOpenGeniClient: (beginSharedRead?: (() => number) | undefined) => ChatClient;
    fetchClientConfig: (
      signal?: AbortSignal | undefined,
      workspaceId?: string | undefined,
    ) => Promise<ClientConfig>;
    captureProductEvent: (
      name: AnalyticsEventName,
      properties?: AnalyticsProperties | undefined,
    ) => void;
    checkDeploymentRevision?: ((signal: AbortSignal) => Promise<void>) | undefined;
    fetchAuthSession: () => Promise<AuthSession | null>;
    signInEmail: (input: {
      email: string;
      password: string;
      rememberMe?: boolean;
      signupChallengeToken?: string;
    }) => Promise<unknown>;
    signUpEmail: (input: {
      name: string;
      email: string;
      password: string;
      signupChallengeToken?: string;
      setupCode?: string;
    }) => Promise<unknown>;
    signOutManaged: () => Promise<unknown>;
    startManagedSocialSignIn: (
      provider: "apple" | "github" | "google" | "microsoft",
      signupChallengeToken?: string | undefined,
    ) => Promise<void>;
    signInPasskey?: () => Promise<unknown>;
    signUpPasskey?: (input: { name: string; signupChallengeToken?: string }) => Promise<unknown>;
    subscribeSignInLost?:
      | ((listener: (reason?: "forbidden" | "signed_out" | undefined) => void) => () => void)
      | undefined;
    configureManagedActorEpoch: (epoch: string | null) => void;
    getStoredAccessKey: () => string | null;
    setStoredAccessKey: (value: string) => void;
    clearStoredAccessKey: () => void;
    slackLink: {
      workspaceId: () => string | null;
      phase: () => SlackLinkPreparePhase;
      prepare: (
        requestedWorkspaceId: string,
        exchange: (token: string) => Promise<SlackUserLinkAccessRequest>,
      ) => Promise<SlackUserLinkAccessRequest | null>;
      clear: () => void;
    };
    initialInvalidSlackLinkQueryWorkspaceId: string | null;
  }>;
  getStoredAccessKey: () => string | null;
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
  const [session, setSessionState] = useState<Session | null>(null);
  const [sessionChannelProjectionAuthority] = useState(
    () => new SessionChannelProjectionAuthority(),
  );
  const [sessionCreationHandoff, setSessionCreationHandoff] =
    useState<SessionCreationHandoff | null>(null);
  const [clientConfig, setClientConfig] = useState<ClientConfig | null>(null);
  // When the bootstrap's read of `clientConfig` started and settled (epoch ms).
  const clientConfigRead = useRef({ startedAt: 0, readAt: 0 });
  const [workspaceConfig, setWorkspaceConfig] = useState<WorkspaceClientConfig | undefined>(
    undefined,
  );
  const [workspaceConfigVersion, setWorkspaceConfigVersion] = useState(0);
  const [configError, setConfigError] = useState<BootstrapErrorPresentation | null>(null);
  const [configRequestVersion, setConfigRequestVersion] = useState(0);
  const [authSession, setAuthSession] = useState<AuthSession | null | undefined>(undefined);
  const [managedAuthBootstrapComplete, setManagedAuthBootstrapComplete] = useState(false);
  const [accessContext, setAccessContext] = useState<AccessContext | null>(null);
  useForgetListSearchesOnSubjectChange(accessContext?.subjectId ?? null);
  const accessContextRef = useRef(accessContext);
  useInsertionEffect(() => {
    accessContextRef.current = accessContext;
  }, [accessContext]);
  const [workspaces, setWorkspaces] = useState<Workspace[]>([]);
  // Local changes to the list are logged, so a principal-access refresh whose
  // list was read before them replays them instead of undoing them.
  const [workspaceChanges] = useState(() => createWorkspaceChangeLog());
  const changeWorkspaces = useCallback(
    (change: WorkspaceListChange) => {
      workspaceChanges.record(change);
      setWorkspaces(change.apply);
    },
    [workspaceChanges],
  );
  const [managedSelfContext, setManagedSelfContext] = useState<ManagedSelfContext | null>(null);
  const [slackLinkContinuationWorkspaceId, setSlackLinkContinuationWorkspaceId] = useState<
    string | null
  >(slackLink.workspaceId);
  // The workspace whose Slack link just completed. It outlives the access
  // revalidation and route remounts that follow, so the person keeps seeing
  // that it worked.
  const [slackLinkLinkedWorkspaceId, setSlackLinkLinkedWorkspaceId] = useState<string | null>(null);
  const [invalidSlackLinkQueryWorkspaceId, setInvalidSlackLinkQueryWorkspaceId] = useState<
    string | null
  >(host.initialInvalidSlackLinkQueryWorkspaceId);
  const [accessLoading, setAccessLoading] = useState(false);
  const [accessError, setAccessError] = useState<BootstrapErrorPresentation | null>(null);
  const [creditRequired, setCreditRequired] = useState<CreditRequired | null>(null);
  const [chosenModel, setModel] = useState("gpt-6.3-astra");
  const [chosenReasoningEffort, setReasoningEffort] = useState<IntelligenceEffort>("low");
  const [chosenLatencyMode, setLatencyMode] = useState<LatencyMode>("standard");
  // The simplified interface has no model choice: whatever a default, a
  // restored draft or a fallback sets, new chats carry its one policy.
  const { simplified } = useSimplifiedInterface();
  const simplifiedPolicy = useMemo(
    () => (simplified && clientConfig ? simplifiedInterfaceModelPolicy(clientConfig) : null),
    [clientConfig, simplified],
  );
  const model = simplifiedPolicy?.model ?? chosenModel;
  const reasoningEffort = simplifiedPolicy?.reasoningEffort ?? chosenReasoningEffort;
  const latencyMode = simplifiedPolicy ? "standard" : chosenLatencyMode;
  // Changes/Files dock starts collapsed; user opens via the session-panel toggle.
  // No localStorage — only an in-memory default (toggle still works for the session).
  const [inspectorOpen, setInspectorOpen] = useState(false);
  const [inspectorHint, setInspectorHint] = useState(false);
  const [connectionState, setConnectionState] = useState<SessionEventsConnectionState>("idle");
  const [sessionEventFeedStore] = useState(createSessionEventFeedStore);
  useEffect(() => {
    const retireReconciledCreation = () => {
      const feed = sessionEventFeedStore.getSnapshot();
      if (!feed) return;
      setSessionCreationHandoff((current) =>
        creationHandoffReconciled(current, feed.events) ? null : current,
      );
    };
    retireReconciledCreation();
    return sessionEventFeedStore.subscribe(retireReconciledCreation);
  }, [sessionEventFeedStore]);
  const [manualRepos, setManualRepos] = useState<RepoDraft[]>([]);
  const [manualReposOpen, setManualReposOpen] = useState(false);
  const [nextRepoId, setNextRepoId] = useState(1);
  const [selectedRepoIds, setSelectedRepoIds] = useState<Set<number>>(() => new Set());
  const [selectedRepoRefs, setSelectedRepoRefs] = useState<Record<number, string>>({});
  const [githubRepos, setGithubRepos] = useState<GitHubRepository[]>([]);
  const [githubStatus, setGithubStatus] = useState<GitHubAppInfo | null>(null);
  const [githubStatusFailed, setGithubStatusFailed] = useState(false);
  const [githubCatalogReady, setGithubCatalogReady] = useState(false);
  const [personalGitHubStatus, setPersonalGitHubStatus] =
    useState<PersonalGitHubConnectionStatusResponse | null>(null);
  const [personalGitHubRepositories, setPersonalGitHubRepositories] = useState<
    PersonalGitHubRepositoryCatalogItem[]
  >([]);
  const [personalGitHubSelection, setPersonalGitHubSelection] =
    useState<PersonalGitHubRepositorySelectionState | null>(null);
  const [personalGitHubCatalogReady, setPersonalGitHubCatalogReady] = useState(false);
  const [personalGitHubBusy, setPersonalGitHubBusy] = useState(false);
  const [selectedPersonalGitHubRepoIds, setSelectedPersonalGitHubRepoIds] = useState<Set<string>>(
    () => new Set(),
  );
  const [selectedPersonalGitHubRepoRefs, setSelectedPersonalGitHubRepoRefs] = useState<
    Record<string, string>
  >({});
  const [personalGitHubAuthorityCache, setPersonalGitHubAuthorityCache] =
    useState<PersonalGitHubAuthorityCache | null>(null);
  const personalGitHubAuthority = personalGitHubAuthorityCache?.authority ?? null;
  const [githubOrg, setGithubOrg] = useState("");
  const [workspaceMcpServers, setWorkspaceMcpServers] = useState<McpServerOption[]>([]);
  const [workspaceCapabilityCatalog, setWorkspaceCapabilityCatalog] = useState<
    CapabilityCatalogItem[]
  >([]);
  // Who the organization lets turn integrations on, read with the catalog.
  const [workspaceMemberIntegrationSetup, setWorkspaceMemberIntegrationSetup] = useState<
    "members" | "admins" | undefined
  >(undefined);
  const [workspaceMcpCatalogReady, setWorkspaceMcpCatalogReady] = useState(false);
  const [workspaceMcpCatalogLoadedSuccessfully, setWorkspaceMcpCatalogLoadedSuccessfully] =
    useState(false);
  const [selectedCapabilityToolIds, setSelectedCapabilityToolIds] = useState<Set<string>>(
    () => new Set(),
  );
  const [workspaceStateOwnerId, setWorkspaceStateOwnerId] = useState<string | null>(null);
  const workspaceTransitionIdentity = useRef<WorkspaceTransitionIdentity>({
    workspaceId: null,
    revision: 0,
  });
  const principalTransitionIdentity = useRef<PrincipalTransitionIdentity>({
    revision: 0,
  });
  const workspaceOperationSequence = useRef(0);
  const activeCreateOperation = useRef<WorkspaceOperationIdentity | null>(null);
  const githubManifestOperationSequence = useRef(0);
  const activeGitHubManifestOperation = useRef<WorkspaceOperationIdentity | null>(null);
  const githubDisconnectOperationSequence = useRef(0);
  const activeGitHubDisconnectOperation = useRef<WorkspaceOperationIdentity | null>(null);
  const authPrincipalIdRef = useRef<string | null>(null);
  const accessPrincipalIdRef = useRef<string | null>(null);
  const managedSelfContextIdentityRef = useRef<ManagedSelfContextIdentity | null>(null);
  // Overlapping principal-access refreshes: the newest one wins.
  const [startPrincipalRefresh] = useState(() => createNewestWins<boolean>());
  // Every default-enabled tool is selected when it first appears. Explicit
  // deselections survive subsequent catalog refreshes.
  const seenCapabilityToolIds = useRef<Set<string>>(new Set());
  const githubRefreshId = useRef(0);
  const personalGitHubRefreshId = useRef(0);
  // Background GitHub reads that fail while Opengeni is briefly unreachable
  // (a deploy, a network drop) try again by themselves, quietly.
  const githubQuietRetry = useRef(createQuietRetry());
  const personalGitHubQuietRetry = useRef(createQuietRetry());
  const refreshGitHubRef = useRef<AppContextValue["refreshGitHub"]>(async () => {});
  const refreshPersonalGitHubRef = useRef<AppContextValue["refreshPersonalGitHub"]>(async () => {});
  const personalGitHubReconnectToast = useRef<PersonalGitHubReconnectToast>({ shownFor: null });
  useEffect(
    () => () => {
      githubQuietRetry.current.reset();
      personalGitHubQuietRetry.current.reset();
    },
    [],
  );
  const mcpRefreshId = useRef(0);
  const mcpCatalogRequests = useRef(new Map<string, Promise<CapabilityCatalogResponse>>());
  // Stable CREATE idempotency key for the in-flight session create. Generated
  // lazily and reused across retries (and across a double-click that re-enters
  // startSession before busy flips), so duplicate creates collapse to one
  // session server-side; retained only while the mutation outcome is unknown
  // and cleared on success or a definitive failure so a corrected request gets
  // a fresh key. Distinct from the per-call
  // clientEventId (a fresh UUID every send).
  const pendingCreateAttempt = useRef<PendingCreateAttempt | null>(null);
  const appliedWorkspaceSessionDefaultsKey = useRef<string | null>(null);
  const appliedWorkspaceToolDefaultsKey = useRef<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [repoBusy, setRepoBusy] = useState(false);
  const [githubAppBusy, setGithubAppBusy] = useState(false);
  const [hasAccessKey, setHasAccessKey] = useState(() => getStoredAccessKey() !== null);
  const [accessKeyDraft, setAccessKeyDraft] = useState("");
  const [accessKeyVersion, setAccessKeyVersion] = useState(0);

  return {
    session,
    setSessionState,
    sessionChannelProjectionAuthority,
    sessionCreationHandoff,
    setSessionCreationHandoff,
    clientConfig,
    setClientConfig,
    clientConfigRead,
    workspaceConfig,
    setWorkspaceConfig,
    workspaceConfigVersion,
    setWorkspaceConfigVersion,
    configError,
    setConfigError,
    configRequestVersion,
    setConfigRequestVersion,
    authSession,
    setAuthSession,
    managedAuthBootstrapComplete,
    setManagedAuthBootstrapComplete,
    accessContext,
    setAccessContext,
    accessContextRef,
    workspaces,
    setWorkspaces,
    workspaceChanges,
    changeWorkspaces,
    managedSelfContext,
    setManagedSelfContext,
    slackLinkContinuationWorkspaceId,
    setSlackLinkContinuationWorkspaceId,
    slackLinkLinkedWorkspaceId,
    setSlackLinkLinkedWorkspaceId,
    invalidSlackLinkQueryWorkspaceId,
    setInvalidSlackLinkQueryWorkspaceId,
    accessLoading,
    setAccessLoading,
    accessError,
    setAccessError,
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
    nextRepoId,
    setNextRepoId,
    selectedRepoIds,
    setSelectedRepoIds,
    selectedRepoRefs,
    setSelectedRepoRefs,
    githubRepos,
    setGithubRepos,
    githubStatus,
    setGithubStatus,
    githubStatusFailed,
    setGithubStatusFailed,
    githubCatalogReady,
    setGithubCatalogReady,
    personalGitHubStatus,
    setPersonalGitHubStatus,
    personalGitHubRepositories,
    setPersonalGitHubRepositories,
    personalGitHubSelection,
    setPersonalGitHubSelection,
    personalGitHubCatalogReady,
    setPersonalGitHubCatalogReady,
    personalGitHubBusy,
    setPersonalGitHubBusy,
    selectedPersonalGitHubRepoIds,
    setSelectedPersonalGitHubRepoIds,
    selectedPersonalGitHubRepoRefs,
    setSelectedPersonalGitHubRepoRefs,
    setPersonalGitHubAuthorityCache,
    personalGitHubAuthority,
    githubOrg,
    setGithubOrg,
    workspaceMcpServers,
    setWorkspaceMcpServers,
    workspaceCapabilityCatalog,
    setWorkspaceCapabilityCatalog,
    workspaceMemberIntegrationSetup,
    setWorkspaceMemberIntegrationSetup,
    workspaceMcpCatalogReady,
    setWorkspaceMcpCatalogReady,
    workspaceMcpCatalogLoadedSuccessfully,
    setWorkspaceMcpCatalogLoadedSuccessfully,
    selectedCapabilityToolIds,
    setSelectedCapabilityToolIds,
    workspaceStateOwnerId,
    setWorkspaceStateOwnerId,
    workspaceTransitionIdentity,
    principalTransitionIdentity,
    workspaceOperationSequence,
    activeCreateOperation,
    githubManifestOperationSequence,
    activeGitHubManifestOperation,
    githubDisconnectOperationSequence,
    activeGitHubDisconnectOperation,
    authPrincipalIdRef,
    accessPrincipalIdRef,
    managedSelfContextIdentityRef,
    startPrincipalRefresh,
    seenCapabilityToolIds,
    githubRefreshId,
    personalGitHubRefreshId,
    githubQuietRetry,
    personalGitHubQuietRetry,
    refreshGitHubRef,
    refreshPersonalGitHubRef,
    personalGitHubReconnectToast,
    mcpRefreshId,
    mcpCatalogRequests,
    pendingCreateAttempt,
    appliedWorkspaceSessionDefaultsKey,
    appliedWorkspaceToolDefaultsKey,
    busy,
    setBusy,
    repoBusy,
    setRepoBusy,
    githubAppBusy,
    setGithubAppBusy,
    hasAccessKey,
    setHasAccessKey,
    accessKeyDraft,
    setAccessKeyDraft,
    accessKeyVersion,
    setAccessKeyVersion,
  };
}

export type AppStateFields = ReturnType<typeof useAppStateFields>;
