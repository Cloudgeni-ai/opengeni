// The session UI's app state: client configuration, the signed-in principal
// and its workspace access, and the cross-route console state (model choice,
// repository and tool selection, the open session and its event feed, session
// creation). Every host renders the session UI on top of this one state
// machine: the web app with its own sign-in (`authority: "app"`), embeds with a
// client the embedding page already authenticated (`authority: "host"`).
import { t } from "./lib/console-text";
import type { ChatClient } from "@opengeni/sdk";
import {
  createSessionEventFeedStore,
  useLatestCallback,
  type AppContextValue,
  type GitHubRefreshOptions,
  type PendingSlackLink,
  type SessionCreationHandoff,
} from "./app-context";
import {
  startWorkspaceClientConfigRefresh,
  withWorkspaceClientConfig,
  type WorkspaceClientConfig,
} from "./lib/workspace-client-config";
import { markIntegrationConnectRedirect } from "./lib/integration-connect-redirect";
import { createNewestWins } from "./lib/newest-wins";
import { userErrorText } from "../ui/api-error";
import {
  hasWorkspacePermission,
  isWorkspacePermissionDenied,
  lacksWorkspacePermission,
} from "./lib/permissions";
import { creationHandoffReconciled } from "./lib/session-creation-handoff";
import { useConsoleSharedQueries } from "./lib/shared-query";
import { loadWorkspaceCapabilities } from "./lib/shared-catalog-reads";
import { useNavigate, usePage, useRouterState, type PageHost } from "./lib/navigation";
import { useEmbedded, useHostMessageContext, useHostMessageContextTools } from "./lib/app-host";
import { createWithOpeningContext } from "./lib/message-context";
import { personalGitHubAllRepositoriesEffectiveAccess } from "@opengeni/contracts/personal-github";
import {
  resolveWorkspaceSessionDefaults,
  resolveWorkspaceSessionToolDefaults,
} from "@opengeni/contracts";
import type {
  McpConnectionAccountSelection,
  PersonalGitHubRepositoryAccess,
  PersonalGitHubRepositorySelectionInput,
  UpdateSessionRequest,
} from "@opengeni/sdk";
import { OpenGeniApiError, type OpenGeniBrowserClient } from "@opengeni/sdk/browser";
import { composerSubmissionErrorMessage } from "../lib/format";
import { noteClientCreated, rememberClientConfigRead } from "../lib/client-config-read";
import { isTransientServiceFailure } from "../lib/transient-retry";
import { createQuietRetry } from "./lib/quiet-retry";
import { claimHumanInputDraftOwner } from "../human-input-draft-store";
import { forgetSignedOutBrowserData } from "../sign-out-browser-data";
import { prepareRecordingsForSignOut, recordingOwnerKey } from "../meetings/sign-out-recordings";
import type { SessionEventsConnectionState } from "../hooks/use-session-events";
import type { BrowserAccountTransition } from "../accounts";
import {
  type Dispatch,
  type SetStateAction,
  useCallback,
  useEffect,
  useInsertionEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { flushSync } from "react-dom";
import { toast } from "./lib/toast";
import type { AnalyticsEventName, AnalyticsProperties } from "./lib/analytics-types";
import {
  bootstrapErrorPresentation,
  bootstrapWaitingPresentation,
  type BootstrapErrorPresentation,
} from "./lib/bootstrap-error";
import { deviceOnline } from "../lib/use-calm-service-failure";
import { readBootstrap } from "./lib/bootstrap-read";
import { startDeploymentRefresh } from "./lib/deployment-refresh";
import {
  ManagedAuthSessionUnavailableError,
  signOutWithAuthoritativeReconciliation,
} from "./lib/managed-auth-transition";
import { unlinkGitHubInstallationWithReconciliation } from "./lib/github-installation-unlink";
import {
  beginSocialLoginAnalytics,
  noteSuccessfulLogin,
  observeSocialLoginResult,
} from "./lib/analytics-login";
import {
  loadCurrentManagedSelfContext,
  managedSelfContextIdentity,
  type ManagedSelfContext,
  type ManagedSelfContextIdentity,
} from "./lib/managed-self-context";
import { sameSessionForContext } from "./lib/session-context";
import { runSingleFlight } from "./lib/single-flight";
import {
  buildCreateSessionRequest,
  classifyCreateSessionFailure,
  prepareCreateSessionAttempt,
  retainCreateSessionAttemptAfterFailure,
  type PendingCreateAttempt,
} from "./lib/session-create";
import { isPaymentRequiredError, paymentRefusalCode } from "./lib/model-access";
import type { CreditRequired } from "./components/credit-required-gate";
import {
  applySessionPinProjection,
  notifySessionPinChanged,
  reconcileFailedSessionPin,
  SessionChannelProjectionAuthority,
} from "./lib/session-pins";
import {
  isAuthorizedWorkspaceId,
  workspaceNavigationPreferenceStorageId,
  writeLastWorkspaceId,
  writeLastWorkspaceIdForOrganization,
  organizationWorkspacePreferenceStorageId,
} from "./lib/workspace-navigation-preference";
import {
  buildResources,
  buildOpenGeniUiTools,
  enabledWorkspaceCapabilityMcpServers,
  groupRepositories,
  initialReasoningEffort,
  installedApiIntegrationMcpServers,
  isAbortError,
  mergeMcpServerOptions,
  selectableMcpServers,
  type IntelligenceEffort,
  type McpServerOption,
  type RepoDraft,
} from "./lib/session-tools";
import { useCapabilityToolDefaults } from "./lib/use-capability-tool-defaults";
import { useSimplifiedInterface } from "./lib/simplified-interface";
import { simplifiedInterfaceModelPolicy } from "./lib/simplified-interface-model";
import { useManualRepositoryCatalogReconciliation } from "./lib/use-manual-repository-catalog-reconciliation";
import {
  createWorkspaceChangeLog,
  workspaceCreated,
  workspaceInferenceChanged,
  workspaceRemoved,
  workspaceUpdated,
  type WorkspaceListChange,
} from "./lib/workspaces";
import { deleteWorkspaceWithReconciliation } from "./lib/workspace-deletion";
import {
  beginWorkspaceOperation,
  beginWorkspaceTransition,
  invalidatePrincipalTransition,
  invalidateWorkspaceTransition,
  ownsPrincipalTransition,
  ownsTransitionInvocation,
  ownsWorkspaceOperation,
  ownsWorkspaceTransition,
  runCurrentWorkspaceOperation,
  runCurrentWorkspaceRequest,
  runCurrentTransitionInvocation,
  settleWorkspaceOperation,
  type PrincipalTransitionIdentity,
  type WorkspaceOperationIdentity,
  type WorkspaceTransitionIdentity,
} from "./lib/workspace-transition";
import {
  reusablePersonalGitHubAuthority,
  type PersonalGitHubAuthorityCache,
} from "./lib/personal-github-authority";
import type {
  AccessContext,
  AuthSession,
  CapabilityCatalogItem,
  CapabilityCatalogResponse,
  ClientConfig,
  CreateWorkspaceRequest,
  GitHubAppInfo,
  GitHubRepository,
  LatencyMode,
  ResourceRef,
  PersonalGitHubConnectionStatusResponse,
  PersonalGitHubRepositoryCatalogItem,
  PersonalGitHubRepositorySelectionState,
  Session,
  SlackUserLinkAccessRequest,
  TurnSubmission,
  UpdateWorkspaceSettingsRequest,
  Workspace,
} from "./types";
import { errorMessage } from "@opengeni/contracts/values";
import { rememberRouteRecoveryNotice } from "./lib/route-recovery-notice";
import { useForgetListSearchesOnSubjectChange } from "./lib/list-search";
import type { RefObject } from "react";

/**
 * The least time between two "who is signed in?" checks caused by a refused
 * request or the tab coming back to the front. A 401 still checks at once.
 */
export const PRINCIPAL_RECHECK_INTERVAL_MS = 5_000;

/**
 * Transport and sign-in functions the app state calls. Pass one stable object
 * (a module constant): its functions are read once per render.
 */
export type AppStateHost = Readonly<{
  /**
   * "app": the app owns sign-in (deployment key, configured token or managed
   * session, as the server's client configuration says). "host": the
   * embedding page already authenticated `createOpenGeniClient`'s client, so
   * no sign-in step or access-key gate runs.
   */
  authority: "app" | "host";
  createOpenGeniClient: (beginSharedRead?: () => number) => ChatClient<OpenGeniBrowserClient>;
  fetchClientConfig: (signal?: AbortSignal, workspaceId?: string) => Promise<ClientConfig>;
  /** Product analytics for sign-in and sign-up outcomes. */
  captureProductEvent: (name: AnalyticsEventName, properties?: AnalyticsProperties) => void;
  /** Re-checks the deployed revision on focus and on an interval; absent: never. */
  checkDeploymentRevision?: ((signal: AbortSignal) => Promise<void>) | undefined;
  // Sign-in for `authority: "app"`; hosts with `authority: "host"` never reach them.
  fetchAuthSession: () => Promise<AuthSession | null>;
  signInEmail: (input: {
    email: string;
    password: string;
    rememberMe?: boolean;
    /** The sign-in form's challenge token when the deployment requires one. */
    signupChallengeToken?: string;
  }) => Promise<unknown>;
  signUpEmail: (input: {
    name: string;
    email: string;
    password: string;
    signupChallengeToken?: string;
    /** The install's first-account setup code, while the deployment asks for it. */
    setupCode?: string;
  }) => Promise<unknown>;
  signOutManaged: () => Promise<unknown>;
  startManagedSocialSignIn: (
    provider: "google" | "github" | "apple" | "microsoft",
    signupChallengeToken?: string,
  ) => Promise<void>;
  /**
   * Passkey sign-in and passkey-only sign-up. Both run the browser's WebAuthn
   * ceremony and leave the managed session cookie set; absent: the app offers
   * no passkeys even where the server would.
   */
  signInPasskey?: () => Promise<unknown>;
  signUpPasskey?: (input: { name: string; signupChallengeToken?: string }) => Promise<unknown>;
  /**
   * Calls the listener when an API request is refused because the page's
   * sign-in is gone (a 401 that says the sign-in was missing or expired);
   * `"forbidden"` for a 403, which may mean another tab signed in someone
   * else. Absent: the app only learns of a lapsed sign-in when it next loads.
   */
  subscribeSignInLost?:
    | ((listener: (reason?: "signed_out" | "forbidden") => void) => () => void)
    | undefined;
  configureManagedActorEpoch: (epoch: string | null) => void;
  getStoredAccessKey: () => string | null;
  setStoredAccessKey: (value: string) => void;
  clearStoredAccessKey: () => void;
  /** A signed Slack link the page opened with, exchanged once after sign-in. */
  slackLink: SlackLinkPrepareController<SlackUserLinkAccessRequest>;
  initialInvalidSlackLinkQueryWorkspaceId: string | null;
}>;

export type AppStateOptions = Readonly<{
  /** Skip the client-configuration bootstrap (public pages that need no session). */
  bootstrapSuspended: boolean;
}>;

export type AppState = ReturnType<typeof useAppState>;

type StartSessionOptions = Parameters<AppContextValue["startSession"]>[2];

/** The one "GitHub status unavailable" toast; a newer failure replaces it. */
export const GITHUB_STATUS_TOAST_ID = "opengeni-github-status";
/** The one "Your GitHub account is unavailable" toast. */
export const PERSONAL_GITHUB_STATUS_TOAST_ID = "opengeni-personal-github-status";

/** The one lasting "Reconnect your GitHub" toast. */
export const PERSONAL_GITHUB_RECONNECT_TOAST_ID = "opengeni-personal-github-reconnect";

/**
 * Whether a personal GitHub status asks the person to reconnect: the stored
 * grant stopped working (GitHub refused a refresh), not a disconnect.
 */
function personalGitHubNeedsReconnect(
  connection: PersonalGitHubConnectionStatusResponse["connection"] | null | undefined,
): connection is NonNullable<PersonalGitHubConnectionStatusResponse["connection"]> {
  return Boolean(connection && connection.status !== "active" && connection.status !== "revoked");
}

type PersonalGitHubReconnectToast = {
  /** The connection (id:version) the toast last appeared for. */
  shownFor: string | null;
};

/**
 * One lasting toast per stale grant: it stays until the person reconnects or
 * dismisses it, and the next background read does not bring it back.
 */
function announcePersonalGitHubReconnect(
  state: PersonalGitHubReconnectToast,
  connection: NonNullable<PersonalGitHubConnectionStatusResponse["connection"]>,
  onReconnect: () => void,
): void {
  const key = `${connection.id}:${connection.version}`;
  if (state.shownFor === key) return;
  state.shownFor = key;
  const login =
    typeof connection.metadata.githubLogin === "string" && connection.metadata.githubLogin
      ? connection.metadata.githubLogin
      : null;
  showPersonalGitHubReconnectToast(login, onReconnect);
}

/** The lasting "Reconnect your GitHub" toast with its one action. */
export function showPersonalGitHubReconnectToast(
  githubLogin: string | null,
  onReconnect: () => void,
): void {
  toast.warning("Reconnect your GitHub", {
    id: PERSONAL_GITHUB_RECONNECT_TOAST_ID,
    description: `Opengeni can't work as ${githubLogin ? `@${githubLogin}` : "you"} until you reconnect.`,
    duration: Infinity,
    closeButton: true,
    action: { label: "Reconnect", onClick: onReconnect },
  });
}

function clearPersonalGitHubReconnectToast(state: PersonalGitHubReconnectToast): void {
  if (state.shownFor === null) return;
  state.shownFor = null;
  toast.dismiss(PERSONAL_GITHUB_RECONNECT_TOAST_ID);
}

export type SlackLinkPrepareController<Request> = ReturnType<
  typeof createSlackLinkPrepareController<Request>
>;

export type SlackLinkPreparePhase = "none" | "raw" | "in_flight" | "prepared" | "failed";

/**
 * A signed-out Slack deep link has already been scrubbed from browser history,
 * so its raw in-memory bearer may cross exactly the sign-in that authenticates
 * its exchange. Every other principal transition clears it.
 */
export function preserveSlackLinkForManagedAuth(
  mode: "signin" | "signup",
  phase: SlackLinkPreparePhase,
): boolean {
  return mode === "signin" && phase === "raw";
}

export function createSlackLinkPrepareController<Request>(value: PendingSlackLink | null) {
  let workspaceId = value?.workspaceId ?? null;
  let bearer = value?.token ?? null;
  let inFlight: Promise<Request> | null = null;
  let prepared: Request | null = null;
  let failure: unknown;
  let hasFailure = false;
  let generation = 0;

  return {
    workspaceId: () => workspaceId,
    phase: (): SlackLinkPreparePhase => {
      if (!workspaceId) return "none";
      if (bearer !== null) return "raw";
      if (inFlight) return "in_flight";
      if (prepared !== null) return "prepared";
      return hasFailure ? "failed" : "none";
    },
    prepare: (
      requestedWorkspaceId: string,
      exchange: (token: string) => Promise<Request>,
    ): Promise<Request | null> => {
      if (!workspaceId || requestedWorkspaceId !== workspaceId) return Promise.resolve(null);
      if (prepared !== null) return Promise.resolve(prepared);
      if (hasFailure) return Promise.reject(failure);
      if (inFlight) return inFlight;
      if (bearer === null) return Promise.resolve(null);

      const token = bearer;
      const claimedGeneration = generation;
      let exchangePromise: Promise<Request>;
      try {
        exchangePromise = exchange(token);
      } catch (error) {
        exchangePromise = Promise.reject(error);
      }
      // The exchange request now owns the only live bearer reference. Module,
      // React, URL, history, and storage state retain only token-free facts.
      bearer = null;
      let flight: Promise<Request>;
      flight = exchangePromise
        .then(
          (request) => {
            if (generation === claimedGeneration) prepared = request;
            return request;
          },
          (error: unknown) => {
            if (generation === claimedGeneration) {
              failure = error;
              hasFailure = true;
            }
            throw error;
          },
        )
        .finally(() => {
          if (generation === claimedGeneration && inFlight === flight) inFlight = null;
        });
      inFlight = flight;
      return flight;
    },
    clear: () => {
      generation += 1;
      workspaceId = null;
      bearer = null;
      inFlight = null;
      prepared = null;
      failure = undefined;
      hasFailure = false;
    },
  };
}

/** What the app remembers between renders: the person, workspaces, repositories, tools and requests in flight. */
function useAppStateFields({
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

type AppStateFields = ReturnType<typeof useAppStateFields>;

/** Which sign-in this deployment asks for, whether it is done, and the client that uses it. */
function useAppAuth({
  fields,
  host,
  configureManagedActorEpoch,
  createOpenGeniClient,
  signInPasskey,
  signUpPasskey,
}: {
  fields: AppStateFields;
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
  configureManagedActorEpoch: (epoch: string | null) => void;
  createOpenGeniClient: (beginSharedRead?: (() => number) | undefined) => ChatClient;
  signInPasskey: (() => Promise<unknown>) | undefined;
  signUpPasskey:
    | ((input: { name: string; signupChallengeToken?: string }) => Promise<unknown>)
    | undefined;
}) {
  const {
    setSessionState,
    sessionChannelProjectionAuthority,
    clientConfig,
    clientConfigRead,
    authSession,
    managedAuthBootstrapComplete,
    accessContext,
    workspaces,
    invalidSlackLinkQueryWorkspaceId,
    setInvalidSlackLinkQueryWorkspaceId,
    hasAccessKey,
    accessKeyVersion,
  } = fields;

  const keyAuthRequired =
    host.authority === "app" &&
    (clientConfig?.auth.mode === "deploymentKey" || clientConfig?.auth.mode === "configuredToken");
  const managedAuthRequired =
    host.authority === "app" && clientConfig?.auth.mode === "managedSession";
  const browserAccountsConfigured =
    managedAuthRequired && clientConfig?.managedAuthSessionSetMode !== "legacy";
  const browserAccountsEnabled = browserAccountsConfigured && managedAuthBootstrapComplete;
  const managedEmailVerificationRequired =
    clientConfig?.auth.mode === "managedSession"
      ? (clientConfig.auth.emailVerificationRequired ?? true)
      : true;
  const managedSocialProviders =
    clientConfig?.auth.mode === "managedSession" ? (clientConfig.auth.socialProviders ?? []) : [];
  const managedPasskeySignIn =
    clientConfig?.auth.mode === "managedSession" &&
    clientConfig.auth.passkeySignIn === true &&
    signInPasskey !== undefined;
  const managedPasskeySignUp =
    managedPasskeySignIn &&
    clientConfig?.auth.mode === "managedSession" &&
    clientConfig.auth.passkeySignUp === true &&
    signUpPasskey !== undefined;
  // An older API omits the field; only an explicit false pauses account creation.
  const managedNewSignupsEnabled =
    clientConfig?.auth.mode === "managedSession"
      ? clientConfig.auth.newSignupsEnabled !== false
      : true;
  const keyAuthReady = !keyAuthRequired || hasAccessKey;
  const managedAuthReady = !managedAuthRequired || Boolean(authSession);
  const authReady = keyAuthReady && managedAuthReady;
  const defaultWorkspaceId =
    accessContext?.defaultWorkspaceId ??
    workspaces[0]?.id ??
    accessContext?.workspaceGrants[0]?.workspaceId ??
    null;
  const navigate = useNavigate();
  const hostPage = usePage();

  // Public routes render ahead of every auth/config gate: a user completing a
  // password reset is signed out by definition, so `/reset-password` must never
  // be intercepted by the sign-in panel or workspace-access loading.
  const pathname = useRouterState({
    select: (state) => state.location.pathname,
  });
  useEffect(() => {
    if (!browserAccountsConfigured) configureManagedActorEpoch(null);
    return () => configureManagedActorEpoch(null);
  }, [browserAccountsConfigured, configureManagedActorEpoch]);
  useEffect(() => {
    if (
      invalidSlackLinkQueryWorkspaceId &&
      pathname !==
        `/workspaces/${encodeURIComponent(invalidSlackLinkQueryWorkspaceId)}/capabilities`
    ) {
      setInvalidSlackLinkQueryWorkspaceId(null);
    }
  }, [invalidSlackLinkQueryWorkspaceId, pathname, setInvalidSlackLinkQueryWorkspaceId]);
  // The @opengeni/sdk client behind every console API call and hook. Auth
  // headers are read per request; a new identity per key version makes the
  // hooks re-fetch and the event streams reconnect with the new credentials.
  const client = useMemo(() => {
    // The version is an explicit identity fence: credentials are read lazily,
    // but consumers need a new client object to reconnect hooks and streams.
    void accessKeyVersion;
    const created = createOpenGeniClient(sessionChannelProjectionAuthority.beginRead);
    noteClientCreated(created);
    return created;
  }, [accessKeyVersion, createOpenGeniClient, sessionChannelProjectionAuthority]);
  // Account lists and usage limits read through this client stay across
  // navigation and are cleared with it when an identity change replaces it;
  // "Available in" changes re-read them.
  useConsoleSharedQueries(client);
  // The bootstrap's config read also serves the API client's first contract
  // check and capability flags, which would otherwise read it again moments
  // later. Only a read started after this client was created is taken, briefly.
  useEffect(() => {
    if (clientConfig) rememberClientConfigRead(client, clientConfig, clientConfigRead.current);
  }, [client, clientConfig, clientConfigRead]);
  const setSession = useCallback<Dispatch<SetStateAction<Session | null>>>(
    (value) => {
      setSessionState((current) => {
        const next =
          typeof value === "function"
            ? (value as (previous: Session | null) => Session | null)(current)
            : value;
        return sameSessionForContext(current, next) ? current : next;
      });
    },
    [setSessionState],
  );

  return {
    keyAuthRequired,
    managedAuthRequired,
    browserAccountsConfigured,
    browserAccountsEnabled,
    managedEmailVerificationRequired,
    managedSocialProviders,
    managedPasskeySignIn,
    managedPasskeySignUp,
    managedNewSignupsEnabled,
    authReady,
    defaultWorkspaceId,
    navigate,
    hostPage,
    pathname,
    client,
    setSession,
  };
}

type AppAuth = ReturnType<typeof useAppAuth>;

/** Clearing what belongs to the previous workspace or person. */
function useWorkspaceReset({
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

type WorkspaceReset = ReturnType<typeof useWorkspaceReset>;

/** Loading the configuration, the person's access and the workspace's repositories and tools. */
function useAppBootstrap({
  fields,
  auth,
  reset,
  appStateOptions,
  checkDeploymentRevision,
  fetchAuthSession,
  fetchClientConfig,
  subscribeSignInLost,
}: {
  fields: AppStateFields;
  auth: AppAuth;
  reset: WorkspaceReset;
  appStateOptions: Readonly<{ bootstrapSuspended: boolean }>;
  checkDeploymentRevision: ((signal: AbortSignal) => Promise<void>) | undefined;
  fetchAuthSession: () => Promise<AuthSession | null>;
  fetchClientConfig: (
    signal?: AbortSignal | undefined,
    workspaceId?: string | undefined,
  ) => Promise<ClientConfig>;
  subscribeSignInLost:
    | ((listener: (reason?: "forbidden" | "signed_out" | undefined) => void) => () => void)
    | undefined;
}) {
  const {
    clientConfig,
    setClientConfig,
    clientConfigRead,
    setConfigError,
    configRequestVersion,
    authSession,
    setAuthSession,
    setManagedAuthBootstrapComplete,
    accessContext,
    setAccessContext,
    workspaces,
    setWorkspaces,
    workspaceChanges,
    setManagedSelfContext,
    setAccessLoading,
    setAccessError,
    setModel,
    setReasoningEffort,
    setLatencyMode,
    principalTransitionIdentity,
    authPrincipalIdRef,
    accessPrincipalIdRef,
    managedSelfContextIdentityRef,
    appliedWorkspaceSessionDefaultsKey,
    accessKeyVersion,
  } = fields;
  const { managedAuthRequired, browserAccountsConfigured, authReady, hostPage, pathname, client } =
    auth;
  const { invalidatePrincipalWorkspaceState } = reset;

  useEffect(() => {
    if (appStateOptions.bootstrapSuspended) return;
    let cancelled = false;
    let stopDeploymentRefresh = () => {};
    let startedAt = 0;
    const controller = new AbortController();
    // Let synchronous effect cleanup (including StrictMode's discarded mount)
    // cancel before starting I/O. Active requests still abort on real cleanup.
    void Promise.resolve()
      .then(() =>
        readBootstrap({
          context: "client_configuration",
          request: () => {
            startedAt = Date.now();
            return fetchClientConfig(controller.signal);
          },
          signal: controller.signal,
          // An update parks the API for a while: say so calmly and continue
          // on our own as soon as it answers.
          waiting: {
            onWaiting: (error, elapsedMs) => {
              if (!cancelled) {
                setConfigError(
                  bootstrapWaitingPresentation(
                    error,
                    "client_configuration",
                    elapsedMs,
                    deviceOnline(),
                  ),
                );
              }
            },
          },
        }),
      )
      .then((config) => {
        if (cancelled) {
          return;
        }
        clientConfigRead.current = { startedAt, readAt: Date.now() };
        setClientConfig(config);
        setConfigError(null);
        setModel(config.defaultModel);
        // Sync to the deployment default UNCONDITIONALLY: the full enum is now
        // representable, so a `none`/`minimal` default no longer gets clamped to
        // the "low" placeholder (which the server treated as an override beating
        // the deployer's configured default — a silent billing footgun).
        setReasoningEffort(initialReasoningEffort(config));
        setLatencyMode("standard");
        if (checkDeploymentRevision) {
          stopDeploymentRefresh = startDeploymentRefresh(checkDeploymentRevision);
        }
      })
      .catch((error) => {
        if (cancelled) {
          return;
        }
        const presentation = bootstrapErrorPresentation(error, "client_configuration");
        setConfigError(presentation);
      });
    return () => {
      cancelled = true;
      controller.abort();
      stopDeploymentRefresh();
    };
  }, [
    checkDeploymentRevision,
    configRequestVersion,
    fetchClientConfig,
    appStateOptions.bootstrapSuspended,
    setConfigError,
    clientConfigRead,
    setClientConfig,
    setModel,
    setReasoningEffort,
    setLatencyMode,
  ]);

  useEffect(() => {
    if (!clientConfig) {
      setManagedAuthBootstrapComplete(false);
      return;
    }
    if (!managedAuthRequired) {
      if (authPrincipalIdRef.current !== null) {
        invalidatePrincipalWorkspaceState();
      }
      setAuthSession(null);
      setManagedAuthBootstrapComplete(true);
      return;
    }
    let cancelled = false;
    const acceptedPrincipal = principalTransitionIdentity.current;
    const controller = new AbortController();
    setManagedAuthBootstrapComplete(false);
    setAuthSession(undefined);
    // During an update the session read fails transiently. That is not
    // "signed out": keep waiting calmly and continue when the API answers.
    void readBootstrap({
      context: "client_configuration",
      request: fetchAuthSession,
      signal: controller.signal,
      waiting: {
        onWaiting: (error, elapsedMs) => {
          if (!cancelled) {
            setConfigError(
              bootstrapWaitingPresentation(
                error,
                "client_configuration",
                elapsedMs,
                deviceOnline(),
              ),
            );
          }
        },
      },
    })
      .then((nextSession) => {
        if (
          cancelled ||
          !ownsPrincipalTransition(principalTransitionIdentity.current, acceptedPrincipal)
        ) {
          return;
        }
        setConfigError((current) => (current?.recovering ? null : current));
        const nextPrincipalId = nextSession?.user.id ?? null;
        if (authPrincipalIdRef.current !== null && authPrincipalIdRef.current !== nextPrincipalId) {
          invalidatePrincipalWorkspaceState();
        }
        authPrincipalIdRef.current = nextPrincipalId;
        observeSocialLoginResult(nextSession);
        setAuthSession(nextSession);
        setManagedAuthBootstrapComplete(true);
      })
      .catch(() => {
        if (
          cancelled ||
          !ownsPrincipalTransition(principalTransitionIdentity.current, acceptedPrincipal)
        ) {
          return;
        }
        setConfigError((current) => (current?.recovering ? null : current));
        setAuthSession(null);
        setManagedAuthBootstrapComplete(true);
      });
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [
    clientConfig,
    fetchAuthSession,
    managedAuthRequired,
    invalidatePrincipalWorkspaceState,
    setManagedAuthBootstrapComplete,
    authPrincipalIdRef,
    setAuthSession,
    principalTransitionIdentity,
    setConfigError,
  ]);

  // A request refused because the sign-in is gone (it expired, was revoked,
  // or its cookie lapsed) means every other background read fails the same
  // way. Confirm with the session read once, then leave the signed-in app at
  // once: its pages unmount, so their polling and streams stop, and the
  // sign-in surface shows (inside the desktop app it renews the window's
  // sign-in first). A refusal while the session is still live changes nothing.
  //
  // With one sign-in cookie per browser, another tab can sign in a different
  // person while this one still shows the first person's workspace: every
  // read is then refused with 403, not 401. A 403 or the tab coming back to
  // the front checks the session too (at most every few seconds). When
  // someone else is signed in, nothing this tab holds is theirs: it loads
  // their own workspace from scratch, which drops every in-memory cache, and
  // says why once it lands.
  useEffect(() => {
    if (!subscribeSignInLost || !managedAuthRequired || !authSession) return;
    const signedInUserId = authSession.user.id;
    const acceptedPrincipal = principalTransitionIdentity.current;
    const checksPrincipal = !browserAccountsConfigured;
    let cancelled = false;
    let checking = false;
    let lastPrincipalCheckAt = 0;
    const check = (reason: "signed_out" | "forbidden" | "visible") => {
      if (cancelled || checking) return;
      if (reason !== "signed_out") {
        if (!checksPrincipal) return;
        const now = Date.now();
        if (now - lastPrincipalCheckAt < PRINCIPAL_RECHECK_INTERVAL_MS) return;
        lastPrincipalCheckAt = now;
      }
      checking = true;
      void fetchAuthSession()
        .then((current) => {
          if (
            cancelled ||
            !ownsPrincipalTransition(principalTransitionIdentity.current, acceptedPrincipal) ||
            current?.user.id === signedInUserId
          ) {
            return;
          }
          invalidatePrincipalWorkspaceState();
          authPrincipalIdRef.current = current?.user.id ?? null;
          if (current) {
            // Someone else is signed in: forget what this tab kept for the
            // previous person (unsent drafts in session storage, recordings
            // on this device), as a sign-out does, before loading afresh.
            cancelled = true;
            forgetSignedOutBrowserData();
            void prepareRecordingsForSignOut(null, { ask: false }).finally(() => {
              rememberRouteRecoveryNotice("account_changed");
              hostPage.assign("/", { replace: true });
            });
            return;
          }
          setAuthSession(current);
        })
        // Unreachable right now: the next refused request asks again.
        .catch(() => undefined)
        .finally(() => {
          checking = false;
        });
    };
    const unsubscribe = subscribeSignInLost((reason) => check(reason ?? "signed_out"));
    const onVisible = () => {
      if (document.visibilityState === "visible") check("visible");
    };
    const onFocus = () => check("visible");
    if (checksPrincipal && typeof window !== "undefined") {
      window.addEventListener("focus", onFocus);
      document.addEventListener("visibilitychange", onVisible);
    }
    return () => {
      cancelled = true;
      unsubscribe();
      if (checksPrincipal && typeof window !== "undefined") {
        window.removeEventListener("focus", onFocus);
        document.removeEventListener("visibilitychange", onVisible);
      }
    };
  }, [
    subscribeSignInLost,
    managedAuthRequired,
    authSession,
    fetchAuthSession,
    invalidatePrincipalWorkspaceState,
    browserAccountsConfigured,
    hostPage,
    principalTransitionIdentity,
    authPrincipalIdRef,
    setAuthSession,
  ]);

  useEffect(() => {
    if (!clientConfig || !authReady) {
      setAccessContext(null);
      setWorkspaces([]);
      managedSelfContextIdentityRef.current = null;
      setManagedSelfContext(null);
      setAccessLoading(false);
      setAccessError(null);
      return;
    }
    let cancelled = false;
    let acceptedPrincipal = principalTransitionIdentity.current;
    const acceptedManagedIdentity =
      managedAuthRequired && authSession
        ? managedSelfContextIdentity({
            credentialGeneration: accessKeyVersion,
            managedUserId: authSession.user.id,
          })
        : null;
    managedSelfContextIdentityRef.current = acceptedManagedIdentity;
    setManagedSelfContext(null);
    setAccessLoading(true);
    // A calm waiting state stays up while a retry runs.
    setAccessError((current) => (current?.recovering ? current : null));
    const controller = new AbortController();
    // These SDK reads do not accept a caller signal. Fence their late results
    // and every new attempt without changing the SDK's general retry policy.
    const readAccess = <T,>(request: () => Promise<T>) =>
      readBootstrap({
        context: "workspace_access",
        request,
        signal: controller.signal,
        isCurrent: () =>
          ownsPrincipalTransition(principalTransitionIdentity.current, acceptedPrincipal),
        waiting: {
          onWaiting: (error, elapsedMs) => {
            if (
              !cancelled &&
              ownsPrincipalTransition(principalTransitionIdentity.current, acceptedPrincipal)
            ) {
              setAccessError(
                bootstrapWaitingPresentation(error, "workspace_access", elapsedMs, deviceOnline()),
              );
            }
          },
        },
      });
    const selfContextPromise = acceptedManagedIdentity
      ? loadCurrentManagedSelfContext({
          identity: acceptedManagedIdentity,
          currentIdentity: () => managedSelfContextIdentityRef.current,
          request: () => readAccess(() => client.listOrganizationMemberships()),
        })
      : Promise.resolve(null);
    const bootWorkspaceChangesBeforeRead = workspaceChanges.mark();
    void Promise.all([
      readAccess(() => client.getAccessContext()),
      readAccess(() => client.listWorkspaces()),
      selfContextPromise,
    ])
      .then(([context, nextWorkspaces, nextManagedSelfContext]) => {
        if (
          cancelled ||
          !ownsPrincipalTransition(principalTransitionIdentity.current, acceptedPrincipal)
        ) {
          return;
        }
        // The API answered: any calm "reconnecting" state is over.
        setAccessError((current) => (current?.recovering ? null : current));
        if (acceptedManagedIdentity && nextManagedSelfContext === null) {
          return;
        }
        if (
          nextManagedSelfContext &&
          context.subjectId !== nextManagedSelfContext.identity.subjectId
        ) {
          throw new Error("managed self context did not match the authenticated subject");
        }
        if (
          accessPrincipalIdRef.current !== null &&
          accessPrincipalIdRef.current !== context.subjectId
        ) {
          invalidatePrincipalWorkspaceState();
          acceptedPrincipal = principalTransitionIdentity.current;
          // The newly returned access + membership tuple is already bound to
          // the accepted current cookie identity. Restore that identity after
          // clearing the prior principal's workspace state.
          managedSelfContextIdentityRef.current = acceptedManagedIdentity;
        }
        accessPrincipalIdRef.current = context.subjectId;
        // Unsent answers to agent questions belong to this tab's principal: a
        // different one forgets them before any session route can render.
        claimHumanInputDraftOwner(context.subjectId);
        setAccessContext(context);
        setWorkspaces(workspaceChanges.replay(nextWorkspaces, bootWorkspaceChangesBeforeRead));
        setManagedSelfContext(nextManagedSelfContext);
      })
      .catch((error) => {
        if (
          cancelled ||
          !ownsPrincipalTransition(principalTransitionIdentity.current, acceptedPrincipal)
        ) {
          return;
        }
        const presentation = bootstrapErrorPresentation(error, "workspace_access");
        controller.abort();
        setAccessContext(null);
        setWorkspaces([]);
        setAccessError(presentation);
      })
      .finally(() => {
        if (
          !cancelled &&
          ownsPrincipalTransition(principalTransitionIdentity.current, acceptedPrincipal)
        ) {
          setAccessLoading(false);
        }
      });
    return () => {
      cancelled = true;
      if (managedSelfContextIdentityRef.current === acceptedManagedIdentity) {
        managedSelfContextIdentityRef.current = null;
      }
      controller.abort();
    };
  }, [
    accessKeyVersion,
    authSession,
    clientConfig,
    authReady,
    client,
    managedAuthRequired,
    invalidatePrincipalWorkspaceState,
    workspaceChanges,
    setAccessContext,
    setWorkspaces,
    managedSelfContextIdentityRef,
    setManagedSelfContext,
    setAccessLoading,
    setAccessError,
    principalTransitionIdentity,
    accessPrincipalIdRef,
  ]);

  // The workspace URL remains authoritative. This browser-local preference is
  // only the landing target for a future visit to `/`, and is namespaced by the
  // current subject so browser-account transitions cannot inherit each other's
  // workspace selection.
  useEffect(() => {
    if (!accessContext) return;
    const workspaceId = /^\/workspaces\/([^/]+)/.exec(pathname)?.[1] ?? null;
    if (!isAuthorizedWorkspaceId(workspaceId, workspaces, accessContext)) return;
    writeLastWorkspaceId(
      workspaceNavigationPreferenceStorageId(accessContext.subjectId),
      workspaceId,
    );
    // Switching back to this organization returns to this workspace.
    const accountId = workspaces.find((workspace) => workspace.id === workspaceId)?.accountId;
    if (accountId) {
      writeLastWorkspaceIdForOrganization(
        organizationWorkspacePreferenceStorageId(accessContext.subjectId),
        accountId,
        workspaceId,
      );
    }
  }, [accessContext, pathname, workspaces]);

  // New-chat policy follows the active workspace. Explicit composer choices
  // remain local until the route moves to another workspace or its durable
  // default changes; unrelated workspace updates do not reset the picker.
  useEffect(() => {
    if (!clientConfig) return;
    const workspaceId = /^\/workspaces\/([^/]+)/.exec(pathname)?.[1] ?? null;
    if (!workspaceId) return;
    const workspace = workspaces.find((candidate) => candidate.id === workspaceId);
    if (!workspace) return;
    const configured = resolveWorkspaceSessionDefaults(workspace.settings);
    const nextModel = configured?.model ?? clientConfig.defaultModel;
    const nextEffort = configured?.reasoningEffort ?? initialReasoningEffort(clientConfig);
    const key = `${workspaceId}\u0000${nextModel}\u0000${nextEffort}`;
    if (appliedWorkspaceSessionDefaultsKey.current === key) return;
    appliedWorkspaceSessionDefaultsKey.current = key;
    setModel(nextModel);
    setReasoningEffort(nextEffort);
    setLatencyMode("standard");
  }, [
    clientConfig,
    pathname,
    workspaces,
    appliedWorkspaceSessionDefaultsKey,
    setModel,
    setReasoningEffort,
    setLatencyMode,
  ]);
}

/** Repositories and tools offered for a new chat, with the workspace's defaults applied. */
function useWorkspaceTools({ fields, auth }: { fields: AppStateFields; auth: AppAuth }) {
  const {
    clientConfig,
    workspaces,
    manualRepos,
    setManualRepos,
    selectedRepoIds,
    setSelectedRepoIds,
    selectedRepoRefs,
    setSelectedRepoRefs,
    githubRepos,
    githubCatalogReady,
    personalGitHubRepositories,
    personalGitHubSelection,
    selectedPersonalGitHubRepoIds,
    selectedPersonalGitHubRepoRefs,
    workspaceMcpServers,
    setSelectedCapabilityToolIds,
    principalTransitionIdentity,
    seenCapabilityToolIds,
    appliedWorkspaceToolDefaultsKey,
  } = fields;
  const { pathname } = auth;

  const repositoryGroups = useMemo(() => groupRepositories(githubRepos), [githubRepos]);
  const toolMcpServers = useMemo(
    () => mergeMcpServerOptions(selectableMcpServers(clientConfig), workspaceMcpServers),
    [clientConfig, workspaceMcpServers],
  );
  const routedWorkspaceId = /^\/workspaces\/([^/]+)/.exec(pathname)?.[1] ?? null;
  const routedWorkspace =
    workspaces.find((workspace) => workspace.id === routedWorkspaceId) ?? null;
  const configuredWorkspaceToolDefaults = useMemo(
    () => resolveWorkspaceSessionToolDefaults(routedWorkspace?.settings),
    [routedWorkspace?.settings],
  );
  const workspaceDefaultToolIds = useMemo(() => {
    const available = new Set(toolMcpServers.map((server) => server.id));
    const configured = configuredWorkspaceToolDefaults?.mcpServerIds;
    return configured
      ? [
          ...new Set([
            ...configured.filter((id) => available.has(id)),
            ...(configuredWorkspaceToolDefaults?.inheritConnectedMcpServers
              ? toolMcpServers
                  .filter((server) => !["opengeni", "files", "docs"].includes(server.id))
                  .map((server) => server.id)
              : []),
          ]),
        ]
      : toolMcpServers.map((server) => server.id);
  }, [configuredWorkspaceToolDefaults, toolMcpServers]);
  const lastValidResources = useRef<ResourceRef[]>([]);
  const repositoryBuild = useMemo(() => {
    try {
      return {
        resources: buildResources(
          manualRepos,
          githubRepos,
          selectedRepoIds,
          selectedRepoRefs,
          personalGitHubRepositories,
          selectedPersonalGitHubRepoIds,
          selectedPersonalGitHubRepoRefs,
          personalGitHubSelection?.credentialBindingId ?? null,
        ),
        error: null,
      };
    } catch (error) {
      return {
        resources: lastValidResources.current,
        error: errorMessage(error),
      };
    }
  }, [
    manualRepos,
    githubRepos,
    selectedRepoIds,
    selectedRepoRefs,
    personalGitHubRepositories,
    selectedPersonalGitHubRepoIds,
    selectedPersonalGitHubRepoRefs,
    personalGitHubSelection?.credentialBindingId,
  ]);
  useEffect(() => {
    if (!repositoryBuild.error) lastValidResources.current = repositoryBuild.resources;
  }, [repositoryBuild]);
  useManualRepositoryCatalogReconciliation({
    manualRepos,
    selectedRepoIds,
    selectedRepoRefs,
    repositories: githubRepos,
    catalogReady: githubCatalogReady,
    personalRepositories: personalGitHubRepositories,
    selectedPersonalRepoIds: selectedPersonalGitHubRepoIds,
    selectedPersonalRepoRefs: selectedPersonalGitHubRepoRefs,
    setManualRepos,
    setSelectedRepoIds,
    setSelectedRepoRefs,
  });
  const currentResources = repositoryBuild.resources;
  const repositoryValidationError = repositoryBuild.error;

  useCapabilityToolDefaults({
    principalKey: JSON.stringify(principalTransitionIdentity.current),
    ready: clientConfig !== null && !/^\/workspaces\/[^/]+\/sessions\/?$/.test(pathname),
    workspaceId: routedWorkspaceId,
    configuredIds: configuredWorkspaceToolDefaults?.mcpServerIds,
    availableIds: toolMcpServers.map((server) => server.id),
    defaultIds: workspaceDefaultToolIds,
    appliedKey: appliedWorkspaceToolDefaultsKey,
    seenIds: seenCapabilityToolIds,
    setSelected: setSelectedCapabilityToolIds,
  });

  return {
    repositoryGroups,
    toolMcpServers,
    routedWorkspace,
    workspaceDefaultToolIds,
    currentResources,
    repositoryValidationError,
  };
}

type WorkspaceTools = ReturnType<typeof useWorkspaceTools>;

/** Changing workspaces and the chats in them. */
function useWorkspaceActions({
  fields,
  auth,
  reset,
  captureProductEvent,
}: {
  fields: AppStateFields;
  auth: AppAuth;
  reset: WorkspaceReset;
  captureProductEvent: (
    name: AnalyticsEventName,
    properties?: AnalyticsProperties | undefined,
  ) => void;
}) {
  const { session, setAccessContext, workspaces, changeWorkspaces, workspaceTransitionIdentity } =
    fields;
  const { client, setSession } = auth;
  const { captureWorkspaceInvocation, ownsWorkspaceInvocation } = reset;

  // Workspace create/rename keep the cached `workspaces` list and the access
  // context (the create grants the caller an owner grant) in sync.
  async function createWorkspace(request: CreateWorkspaceRequest): Promise<Workspace | null> {
    const acceptedTransition = workspaceTransitionIdentity.current;
    const ownsInvocation = () =>
      ownsTransitionInvocation(workspaceTransitionIdentity.current, acceptedTransition);
    let created: Workspace;
    try {
      const creation = await runCurrentTransitionInvocation({
        isCurrent: ownsInvocation,
        request: async () => await client.createWorkspace(request),
      });
      if (creation.status === "stale") return null;
      created = creation.value;
    } catch (error) {
      toast.error("Failed to create workspace", {
        description: userErrorText(error),
      });
      return null;
    }
    changeWorkspaces(workspaceCreated(created));
    captureProductEvent("workspace_created", {
      $insert_id: `workspace_created:${created.id}`,
      account_id: created.accountId,
      workspace_id: created.id,
    });
    // Refresh grants so the new workspace's owner permissions apply at once;
    // the workspace itself is already usable if this refresh fails — surface a
    // soft warning so a stale permission set doesn't fail silently.
    try {
      const accessRefresh = await runCurrentTransitionInvocation({
        isCurrent: ownsInvocation,
        request: async () => await client.getAccessContext(),
      });
      if (accessRefresh.status === "stale") return null;
      claimHumanInputDraftOwner(accessRefresh.value.subjectId);
      setAccessContext(accessRefresh.value);
    } catch {
      toast.warning("Permissions may be out of date", {
        description: "Reload if something looks off.",
      });
    }
    return created;
  }

  async function renameWorkspace(workspaceId: string, name: string): Promise<Workspace | null> {
    const acceptedTransition = captureWorkspaceInvocation(workspaceId);
    if (!acceptedTransition) return null;
    try {
      const update = await runCurrentTransitionInvocation({
        isCurrent: () => ownsWorkspaceInvocation(workspaceId, acceptedTransition),
        request: async () => await client.updateWorkspace(workspaceId, { name }),
      });
      if (update.status === "stale") return null;
      changeWorkspaces(workspaceUpdated(update.value));
      return update.value;
    } catch (error) {
      toast.error("Failed to rename workspace", {
        description: userErrorText(error),
      });
      return null;
    }
  }

  async function setWorkspaceInferenceControl(
    workspaceId: string,
    action: "pause" | "resume",
  ): Promise<boolean> {
    const acceptedTransition = captureWorkspaceInvocation(workspaceId);
    if (!acceptedTransition) return false;
    const current = workspaces.find((workspace) => workspace.id === workspaceId);
    const update = await runCurrentTransitionInvocation({
      isCurrent: () => ownsWorkspaceInvocation(workspaceId, acceptedTransition),
      request: async () =>
        await client.setWorkspaceInferenceState(workspaceId, {
          action,
          clientEventId: crypto.randomUUID(),
          ...(current ? { expectedRevision: current.inferenceControl.revision } : {}),
        }),
    });
    if (update.status === "stale") return false;
    const response = update.value;
    changeWorkspaces(
      workspaceInferenceChanged(workspaceId, {
        state: response.state,
        revision: response.revision,
        reason: null,
        changedBy: null,
        changedAt: new Date().toISOString(),
      }),
    );
    return true;
  }

  const refreshWorkspace = useCallback(
    async (workspaceId: string): Promise<void> => {
      const acceptedTransition = captureWorkspaceInvocation(workspaceId);
      if (!acceptedTransition) return;
      const refresh = await runCurrentTransitionInvocation({
        isCurrent: () => ownsWorkspaceInvocation(workspaceId, acceptedTransition),
        request: async () => await client.getWorkspace(workspaceId),
      });
      if (refresh.status === "stale") return;
      changeWorkspaces(workspaceUpdated(refresh.value));
    },
    [captureWorkspaceInvocation, changeWorkspaces, client, ownsWorkspaceInvocation],
  );

  // Settings PATCH deep-merges server-side; upsert the returned workspace so the
  // cached list (and any settings-derived UI, e.g. the Documents memory pane)
  // reflects the change without a reload.
  async function updateWorkspaceSettings(
    workspaceId: string,
    settings: UpdateWorkspaceSettingsRequest,
  ): Promise<Workspace | null> {
    const acceptedTransition = captureWorkspaceInvocation(workspaceId);
    if (!acceptedTransition) return null;
    try {
      const update = await runCurrentTransitionInvocation({
        isCurrent: () => ownsWorkspaceInvocation(workspaceId, acceptedTransition),
        request: async () => await client.updateWorkspaceSettings(workspaceId, settings),
      });
      if (update.status === "stale") return null;
      changeWorkspaces(workspaceUpdated(update.value));
      return update.value;
    } catch (error) {
      toast.error("Failed to update workspace settings", {
        description: userErrorText(error),
      });
      return null;
    }
  }

  async function setWorkspaceDefaultRig(
    workspaceId: string,
    rigId: string | null,
  ): Promise<Workspace | null> {
    const acceptedTransition = captureWorkspaceInvocation(workspaceId);
    if (!acceptedTransition) return null;
    try {
      const update = await runCurrentTransitionInvocation({
        isCurrent: () => ownsWorkspaceInvocation(workspaceId, acceptedTransition),
        request: async () =>
          await client.setWorkspaceDefaultRig(workspaceId, {
            rigId,
          }),
      });
      if (update.status === "stale") return null;
      changeWorkspaces(workspaceUpdated(update.value));
      return update.value;
    } catch (error) {
      toast.error("Failed to update the workspace default sandbox environment", {
        description: userErrorText(error),
      });
      return null;
    }
  }

  // Manual session rename: writes a permanent (source='user') title via the
  // PATCH route, then patches the open session in-place so the header reflects
  // it at once. The rail list (its own polled hook) and any cross-client view
  // pick the change up via the session.title_set SSE event / next poll.
  async function updateSessionTitle(
    workspaceId: string,
    sessionId: string,
    title: string,
  ): Promise<Session | null> {
    const acceptedTransition = captureWorkspaceInvocation(workspaceId);
    if (!acceptedTransition) return null;
    try {
      const update = await runCurrentTransitionInvocation({
        isCurrent: () => ownsWorkspaceInvocation(workspaceId, acceptedTransition),
        request: async () =>
          await client.updateSession(workspaceId, sessionId, {
            title,
          }),
      });
      if (update.status === "stale") return null;
      const updated = update.value;
      setSession((current) =>
        current && current.id === updated.id
          ? {
              ...current,
              title: updated.title,
              titleSource: updated.titleSource,
            }
          : current,
      );
      return updated;
    } catch (error) {
      toast.error("Failed to rename session", {
        description: userErrorText(error),
      });
      return null;
    }
  }

  // Name, description and avatar from the profile dialog: one PATCH as the
  // person, then the open session shows it at once (the rail and other
  // clients follow through session.title_set / session.profile_set).
  async function updateSessionProfile(
    workspaceId: string,
    sessionId: string,
    change: UpdateSessionRequest,
  ): Promise<Session | null> {
    // Failures reach the dialog, which shows them inside the form.
    const acceptedTransition = captureWorkspaceInvocation(workspaceId);
    if (!acceptedTransition) return null;
    const update = await runCurrentTransitionInvocation({
      isCurrent: () => ownsWorkspaceInvocation(workspaceId, acceptedTransition),
      request: async () => await client.updateSession(workspaceId, sessionId, change),
    });
    if (update.status === "stale") return null;
    const updated = update.value;
    setSession((current) =>
      current && current.id === updated.id
        ? {
            ...current,
            title: updated.title,
            titleSource: updated.titleSource,
            description: updated.description ?? null,
            avatar: updated.avatar ?? null,
          }
        : current,
    );
    return updated;
  }

  // Personal session pinning never changes shared session activity. Keep the
  // header immediate on this device, use its known revision when available, and
  // restore the authoritative prior state if the request (including a stale-tab
  // 409) fails. The rail owns its own corresponding optimistic list projection.
  async function updateSessionPin(
    workspaceId: string,
    sessionId: string,
    pinned: boolean,
    expectedVersion?: number,
  ): Promise<Session | null> {
    const acceptedTransition = captureWorkspaceInvocation(workspaceId);
    if (!acceptedTransition) return null;
    const ownsInvocation = () => ownsWorkspaceInvocation(workspaceId, acceptedTransition);
    const before = session;
    const optimisticVersion = (expectedVersion ?? before?.pinVersion ?? 0) + 1;
    const optimistic: Session | null =
      before && before.id === sessionId
        ? {
            ...before,
            pinned,
            pinnedAt: pinned ? new Date().toISOString() : null,
            pinVersion: optimisticVersion,
          }
        : null;
    if (optimistic) {
      setSession(optimistic);
    }
    try {
      const update = await runCurrentTransitionInvocation({
        isCurrent: ownsInvocation,
        request: async () =>
          await client.updateSessionPin(workspaceId, sessionId, {
            pinned,
            ...(expectedVersion !== undefined ? { expectedVersion } : {}),
          }),
      });
      if (update.status === "stale") return null;
      const updated = update.value;
      // The mutation can race a newer page poll/other-device write, and its
      // full Session projection can lag lifecycle/SSE fields. Merge only the
      // monotonic personal pin fields rather than replacing the open session.
      setSession((current) => applySessionPinProjection(current, updated));
      notifySessionPinChanged(workspaceId, sessionId);
      return updated;
    } catch (error) {
      // Re-read on every failure, not only OCC conflicts. A transport failure
      // may have happened after the server committed; blindly restoring
      // `before` would temporarily lie and could overwrite a newer device.
      const reconciliation = await runCurrentTransitionInvocation({
        isCurrent: ownsInvocation,
        request: async () =>
          await client.getSession(workspaceId, sessionId, { fresh: true }).catch(() => null),
      });
      if (reconciliation.status === "stale") return null;
      const authoritative = reconciliation.value;
      if (authoritative) {
        setSession((current) => reconcileFailedSessionPin(current, optimistic, authoritative));
        notifySessionPinChanged(workspaceId, sessionId);
        // A lost response after commit is a successful desired-state mutation,
        // not a failed pin. Returning the point-read result keeps the UI
        // announcement honest while preserving the same idempotent retry path.
        if (Boolean(authoritative.pinned) === pinned) {
          return authoritative;
        }
      } else if (optimistic) {
        // If reconciliation is also unavailable (for example while offline),
        // roll back only the exact optimistic projection this call installed.
        // Any intervening poll/device response remains untouched.
        setSession((current) =>
          current?.id === sessionId &&
          Boolean(current.pinned) === Boolean(optimistic.pinned) &&
          (current.pinnedAt ?? null) === (optimistic.pinnedAt ?? null) &&
          (current.pinVersion ?? 0) === (optimistic.pinVersion ?? 0)
            ? before
            : current,
        );
      }
      toast.error(
        error instanceof OpenGeniApiError && error.status === 409
          ? "Session pin changed elsewhere"
          : `Couldn't ${pinned ? "pin" : "unpin"} session`,
        {
          description: userErrorText(error),
        },
      );
      return null;
    }
  }

  // Delete drops the workspace from the cached list and refreshes grants (the
  // owner grant for the deleted workspace is gone). The caller navigates away.
  async function deleteWorkspace(workspaceId: string): Promise<boolean> {
    const acceptedTransition = captureWorkspaceInvocation(workspaceId);
    if (!acceptedTransition) return false;
    const ownsInvocation = () => ownsWorkspaceInvocation(workspaceId, acceptedTransition);
    try {
      const deletion = await runCurrentTransitionInvocation({
        isCurrent: ownsInvocation,
        request: async () =>
          await deleteWorkspaceWithReconciliation({
            deleteWorkspace: async () => await client.deleteWorkspace(workspaceId),
            readWorkspace: async () => await client.getWorkspace(workspaceId),
          }),
      });
      if (deletion.status === "stale") return false;
    } catch (error) {
      toast.error("Failed to delete workspace", {
        description: userErrorText(error),
      });
      return false;
    }
    changeWorkspaces(workspaceRemoved(workspaceId));
    try {
      const accessRefresh = await runCurrentTransitionInvocation({
        isCurrent: ownsInvocation,
        request: async () => await client.getAccessContext(),
      });
      if (accessRefresh.status === "stale") return false;
      claimHumanInputDraftOwner(accessRefresh.value.subjectId);
      setAccessContext(accessRefresh.value);
    } catch {
      toast.warning("Permissions may be out of date", {
        description: "Reload if something looks off.",
      });
    }
    return true;
  }

  return {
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
  };
}

/** The GitHub app's repositories and the person's own GitHub account. */
function useGitHubAccount({ fields, auth }: { fields: AppStateFields; auth: AppAuth }) {
  const {
    accessContextRef,
    setSelectedRepoIds,
    githubRepos,
    setGithubRepos,
    setGithubStatus,
    setGithubStatusFailed,
    setGithubCatalogReady,
    personalGitHubStatus,
    setPersonalGitHubStatus,
    setPersonalGitHubRepositories,
    personalGitHubSelection,
    setPersonalGitHubSelection,
    setPersonalGitHubCatalogReady,
    setPersonalGitHubBusy,
    selectedPersonalGitHubRepoIds,
    setSelectedPersonalGitHubRepoIds,
    setSelectedPersonalGitHubRepoRefs,
    setPersonalGitHubAuthorityCache,
    workspaceTransitionIdentity,
    githubRefreshId,
    personalGitHubRefreshId,
    githubQuietRetry,
    personalGitHubQuietRetry,
    refreshGitHubRef,
    refreshPersonalGitHubRef,
    personalGitHubReconnectToast,
    setRepoBusy,
  } = fields;
  const { hostPage, client } = auth;

  // The toast reconnects the exact connection it was shown for.
  const reconnectPersonalGitHubFromToast = useLatestCallback(
    (workspaceId: string, connectionId: string) =>
      void beginPersonalGitHubOAuth(workspaceId, true, connectionId),
  );
  const refreshGitHub = useCallback(
    async (workspaceId: string, signal?: AbortSignal, options?: GitHubRefreshOptions) => {
      const acceptedTransition = workspaceTransitionIdentity.current;
      if (!ownsWorkspaceTransition(acceptedTransition, acceptedTransition, workspaceId)) {
        return;
      }
      const ownsRefresh = () =>
        ownsWorkspaceTransition(
          workspaceTransitionIdentity.current,
          acceptedTransition,
          workspaceId,
        );
      const refreshId = githubRefreshId.current + 1;
      githubRefreshId.current = refreshId;
      // This read replaces any quiet retry still waiting.
      githubQuietRetry.current.cancel();
      // A member whose loaded grant lacks GitHub has no GitHub state to read.
      if (lacksWorkspacePermission(accessContextRef.current, workspaceId, "github:use")) {
        githubQuietRetry.current.reset();
        setGithubStatus(null);
        setGithubStatusFailed(false);
        setGithubRepos([]);
        setGithubCatalogReady(true);
        setRepoBusy(false);
        return;
      }
      setRepoBusy(true);
      try {
        const status = await client.getGitHubApp(workspaceId);
        if (signal?.aborted || githubRefreshId.current !== refreshId || !ownsRefresh()) {
          return;
        }
        setGithubStatus(status);
        setGithubStatusFailed(false);
        if (status.status === "bound") {
          // Explicit refreshes re-sync from GitHub (POST /github/repositories/sync)
          // so installations changed after connect show up; passive loads may
          // get the API's briefly cached GitHub list.
          const { repositories } = options?.sync
            ? await client.syncGitHubRepositories(workspaceId)
            : await client.listGitHubRepositories(workspaceId);
          if (signal?.aborted || githubRefreshId.current !== refreshId || !ownsRefresh()) {
            return;
          }
          setGithubRepos(repositories);
          setGithubCatalogReady(true);
        } else {
          setGithubRepos([]);
          setGithubCatalogReady(true);
        }
        githubQuietRetry.current.reset();
      } catch (error) {
        if (
          isAbortError(error) ||
          signal?.aborted ||
          githubRefreshId.current !== refreshId ||
          !ownsRefresh()
        ) {
          return;
        }
        // A failed status/catalog request is unavailable/unknown, not proof
        // that the last-known installation or repository identities vanished.
        // Keep the last successful snapshot and leave readiness unchanged: a
        // first-load failure must not look like an empty catalog, or draft
        // hydration would drop GitHub-identity repos and autosave that loss.
        setGithubStatusFailed(true);
        // Opengeni briefly unreachable (a deploy, a network drop): read again
        // by itself, with a growing pause, until it answers.
        if (isTransientServiceFailure(error)) {
          githubQuietRetry.current.schedule(() => {
            if (!ownsRefresh() || githubRefreshId.current !== refreshId) return;
            void refreshGitHubRef.current(workspaceId);
          }, workspaceId);
        }
        // Load and focus refreshes run in the background: a failure there is
        // shown where GitHub is used (the repository picker, the GitHub card and
        // the GitHub integration), not as a toast for something the person
        // didn't do. Someone without GitHub access has nothing to fix.
        if (!options?.userInitiated || isWorkspacePermissionDenied(error)) return;
        // One toast for the GitHub status, replaced rather than stacked when
        // refreshes fail again.
        toast.error("GitHub status unavailable", {
          id: GITHUB_STATUS_TOAST_ID,
          description: userErrorText(error),
        });
      } finally {
        if (githubRefreshId.current === refreshId && ownsRefresh()) {
          setRepoBusy(false);
        }
      }
    },
    [
      client,
      workspaceTransitionIdentity,
      githubRefreshId,
      githubQuietRetry,
      accessContextRef,
      setGithubStatus,
      setGithubStatusFailed,
      setGithubRepos,
      setGithubCatalogReady,
      setRepoBusy,
      refreshGitHubRef,
    ],
  );

  useInsertionEffect(() => {
    refreshGitHubRef.current = refreshGitHub;
  }, [refreshGitHub, refreshGitHubRef]);

  const refreshPersonalGitHub = useCallback(
    async (
      workspaceId: string,
      signal?: AbortSignal,
      options?: Pick<GitHubRefreshOptions, "userInitiated">,
    ): Promise<void> => {
      const acceptedTransition = workspaceTransitionIdentity.current;
      if (!ownsWorkspaceTransition(acceptedTransition, acceptedTransition, workspaceId)) return;
      const refreshId = personalGitHubRefreshId.current + 1;
      personalGitHubRefreshId.current = refreshId;
      personalGitHubQuietRetry.current.cancel();
      const ownsRefresh = () =>
        ownsWorkspaceTransition(
          workspaceTransitionIdentity.current,
          acceptedTransition,
          workspaceId,
        ) && personalGitHubRefreshId.current === refreshId;
      if (!hasWorkspacePermission(accessContextRef.current, workspaceId, "connections:read")) {
        setPersonalGitHubStatus(null);
        setPersonalGitHubRepositories([]);
        setPersonalGitHubSelection(null);
        setPersonalGitHubAuthorityCache(null);
        setSelectedPersonalGitHubRepoIds(new Set());
        setSelectedPersonalGitHubRepoRefs({});
        setPersonalGitHubCatalogReady(true);
        setPersonalGitHubBusy(false);
        personalGitHubQuietRetry.current.reset();
        clearPersonalGitHubReconnectToast(personalGitHubReconnectToast.current);
        return;
      }
      setPersonalGitHubBusy(true);
      const clearPersonalCatalog = () => {
        setPersonalGitHubRepositories([]);
        setPersonalGitHubSelection(null);
        setSelectedPersonalGitHubRepoIds(new Set());
        setSelectedPersonalGitHubRepoRefs({});
        setPersonalGitHubCatalogReady(true);
        personalGitHubQuietRetry.current.reset();
      };
      const showReconnectState = (status: PersonalGitHubConnectionStatusResponse): boolean => {
        const connection = status.connection;
        if (!status.enabled || !personalGitHubNeedsReconnect(connection)) {
          // Reconnected, disconnected or turned off: nothing left to act on.
          clearPersonalGitHubReconnectToast(personalGitHubReconnectToast.current);
          return false;
        }
        announcePersonalGitHubReconnect(personalGitHubReconnectToast.current, connection, () =>
          reconnectPersonalGitHubFromToast(workspaceId, connection.id),
        );
        return true;
      };
      try {
        const status = await client.personalGitHubStatus(workspaceId);
        if (signal?.aborted || !ownsRefresh()) return;
        const connection = status.connection;
        setPersonalGitHubStatus(status);
        setPersonalGitHubAuthorityCache((current) =>
          connection &&
          reusablePersonalGitHubAuthority(current, {
            connectionId: connection.id,
            connectionVersion: connection.version,
          })
            ? current
            : null,
        );
        showReconnectState(status);
        if (!status.enabled || connection?.status !== "active") {
          clearPersonalCatalog();
          return;
        }
        const repositories: PersonalGitHubRepositoryCatalogItem[] = [];
        let cursor: number | undefined;
        let selection: PersonalGitHubRepositorySelectionState | null = null;
        do {
          const page = await client.listPersonalGitHubRepositories(workspaceId, connection.id, {
            ...(cursor ? { cursor } : {}),
            limit: 100,
          });
          repositories.push(...page.repositories.map(usablePersonalGitHubRepository));
          selection = page.selection;
          cursor = page.nextCursor ?? undefined;
        } while (cursor !== undefined && repositories.length < 1_000);
        if (signal?.aborted || !ownsRefresh()) return;
        setPersonalGitHubRepositories((current) => {
          // In All my repositories, repositories found by search past the
          // listed pages stay available.
          const allRepositoriesAccess =
            status.allRepositoriesAvailable === false ? null : selection?.allRepositoriesAccess;
          if (!allRepositoriesAccess) return repositories;
          const listed = new Set(repositories.map((repository) => repository.repositoryId));
          // Their access follows the mode as it is now, not as it was found.
          const found = current.flatMap((repository) => {
            if (listed.has(repository.repositoryId)) return [];
            const access = personalGitHubAllRepositoriesEffectiveAccess(
              allRepositoriesAccess,
              repository,
            );
            return access
              ? [{ ...repository, selectedAccess: access, effectiveAccess: access }]
              : [];
          });
          return [...repositories, ...found];
        });
        setPersonalGitHubSelection(selection);
        setPersonalGitHubAuthorityCache((current) =>
          selection &&
          reusablePersonalGitHubAuthority(current, {
            connectionId: connection.id,
            connectionVersion: connection.version,
          })
            ? current
            : null,
        );
        setSelectedPersonalGitHubRepoIds(
          (current) =>
            new Set(
              [...current].filter((id) =>
                repositories.some((repo) => repo.repositoryId === id && repo.selectedAccess),
              ),
            ),
        );
        setPersonalGitHubCatalogReady(true);
        // Only a whole read counts: a status that answers while the repository
        // listing keeps failing (a GitHub rate limit) must keep backing off.
        personalGitHubQuietRetry.current.reset();
      } catch (error) {
        if (signal?.aborted || !ownsRefresh() || isAbortError(error)) return;
        setPersonalGitHubCatalogReady(true);
        if (isTransientServiceFailure(error)) {
          // Opengeni is briefly unreachable: read again by itself, quietly,
          // unless the person asked for this refresh.
          personalGitHubQuietRetry.current.schedule(() => {
            if (!ownsRefresh()) return;
            void refreshPersonalGitHubRef.current(workspaceId);
          }, workspaceId);
          if (!options?.userInitiated) return;
        } else {
          // GitHub may have just refused the stored grant, which turns the
          // connection into needs-reconnect. Read it again so the page shows
          // Reconnect in place (never "Connected · 0 repos") with one lasting
          // toast, instead of a passing error.
          const current = await client.personalGitHubStatus(workspaceId).catch(() => null);
          if (signal?.aborted || !ownsRefresh()) return;
          if (current) {
            setPersonalGitHubStatus(current);
            if (showReconnectState(current)) {
              clearPersonalCatalog();
              return;
            }
          }
          // Nothing for the person to do: a background read stays quiet, and
          // the next read tries again.
          if (!options?.userInitiated) return;
        }
        toast.error("Your GitHub account is unavailable", {
          id: PERSONAL_GITHUB_STATUS_TOAST_ID,
          description: userErrorText(error),
        });
      } finally {
        if (ownsRefresh()) setPersonalGitHubBusy(false);
      }
    },
    [
      client,
      reconnectPersonalGitHubFromToast,
      workspaceTransitionIdentity,
      personalGitHubRefreshId,
      personalGitHubQuietRetry,
      accessContextRef,
      setPersonalGitHubStatus,
      setPersonalGitHubRepositories,
      setPersonalGitHubSelection,
      setPersonalGitHubAuthorityCache,
      setSelectedPersonalGitHubRepoIds,
      setSelectedPersonalGitHubRepoRefs,
      setPersonalGitHubCatalogReady,
      setPersonalGitHubBusy,
      personalGitHubReconnectToast,
      refreshPersonalGitHubRef,
    ],
  );

  useInsertionEffect(() => {
    refreshPersonalGitHubRef.current = refreshPersonalGitHub;
  }, [refreshPersonalGitHub, refreshPersonalGitHubRef]);

  async function beginPersonalGitHubOAuth(
    workspaceId: string,
    reconnect: boolean,
    connectionId?: string,
    page: PageHost = hostPage,
  ): Promise<void> {
    const reconnectAccountId = connectionId ?? personalGitHubStatus?.connection?.id;
    try {
      const attempt = await client.beginConnect(workspaceId, {
        providerId: "github-personal",
        ownership: "personal",
        returnUrl: page.href(),
        idempotencyKey: crypto.randomUUID(),
        ...(reconnect && reconnectAccountId ? { reconnectAccountId } : {}),
      });
      if (attempt.nextAction.type !== "authorize")
        throw new Error("GitHub did not return an authorization link");
      // The exact-return Connect redirect carries no outcome parameters.
      await markIntegrationConnectRedirect("github", "oauth", { returnsWithOutcome: false });
      page.assign(attempt.nextAction.url);
    } catch (error) {
      toast.error("Couldn't open GitHub sign-in", {
        description: userErrorText(error),
      });
    }
  }

  async function disconnectPersonalGitHub(workspaceId: string): Promise<boolean> {
    const connection = personalGitHubStatus?.connection;
    if (!connection) return true;
    setPersonalGitHubBusy(true);
    try {
      const disconnect = (target: { id: string; version: number }) =>
        client.disconnectPersonalGitHub(workspaceId, target.id, {
          expectedVersion: target.version,
          idempotencyKey: crypto.randomUUID(),
        });
      try {
        await disconnect(connection);
      } catch (error) {
        if (!(error instanceof OpenGeniApiError && error.status === 409)) throw error;
        // The connection moved on while the page held it (a reconnect or a
        // token refresh finished meanwhile). Removing your own GitHub is still
        // what was asked: read the current connection and remove that one.
        const current = (await client.personalGitHubStatus(workspaceId)).connection;
        if (current && current.status !== "revoked") await disconnect(current);
      }
      await refreshPersonalGitHub(workspaceId, undefined, { userInitiated: true });
      toast.success("Your GitHub account was disconnected");
      return true;
    } catch (error) {
      toast.error("Couldn't disconnect your GitHub account", {
        description: userErrorText(error),
      });
      return false;
    } finally {
      setPersonalGitHubBusy(false);
    }
  }

  /** Find more of the person's repositories on GitHub and add them to the catalog. */
  async function searchPersonalGitHubRepositories(
    workspaceId: string,
    query: string,
  ): Promise<void> {
    const connection = personalGitHubStatus?.connection;
    const trimmed = query.trim();
    if (!connection || connection.status !== "active" || trimmed.length < 2) return;
    const page = await client.listPersonalGitHubRepositories(workspaceId, connection.id, {
      query: trimmed,
      limit: 50,
    });
    if (page.repositories.length === 0) return;
    setPersonalGitHubRepositories((current) => {
      const known = new Set(current.map((repository) => repository.repositoryId));
      const added = page.repositories
        .filter((repository) => !known.has(repository.repositoryId))
        .map(usablePersonalGitHubRepository);
      return added.length > 0 ? [...current, ...added] : current;
    });
  }

  async function savePersonalGitHubRepositories(
    workspaceId: string,
    repositories: PersonalGitHubRepositorySelectionInput[],
    allRepositoriesAccess?: PersonalGitHubRepositoryAccess | null,
  ): Promise<boolean> {
    const connection = personalGitHubStatus?.connection;
    const selection = personalGitHubSelection;
    if (!connection || !selection) return false;
    setPersonalGitHubBusy(true);
    try {
      await client.replacePersonalGitHubRepositorySelections(workspaceId, connection.id, {
        expectedConnectionAuthorityGeneration: selection.connectionAuthorityGeneration,
        expectedSelectionGeneration: selection.selectionGeneration,
        idempotencyKey: crypto.randomUUID(),
        repositories,
        ...(allRepositoriesAccess !== undefined ? { allRepositoriesAccess } : {}),
      });
      await refreshPersonalGitHub(workspaceId, undefined, { userInitiated: true });
      toast.success("GitHub repository access updated");
      return true;
    } catch (error) {
      toast.error("Couldn't update GitHub repository access", {
        description: userErrorText(error),
      });
      return false;
    } finally {
      setPersonalGitHubBusy(false);
    }
  }

  async function ensurePersonalGitHubAuthority(
    _workspaceId: string,
  ): Promise<McpConnectionAccountSelection | null> {
    const connection = personalGitHubStatus?.connection;
    if (!connection?.authorityId || connection.status !== "active") {
      toast.error("Connect your GitHub account before selecting its repositories");
      return null;
    }
    const authority = { serverId: "github:personal", connectionId: connection.id };
    setPersonalGitHubAuthorityCache({ authority, connectionVersion: connection.version });
    return authority;
  }

  async function togglePersonalGitHubRepository(
    workspaceId: string,
    repository: PersonalGitHubRepositoryCatalogItem,
  ): Promise<void> {
    if (selectedPersonalGitHubRepoIds.has(repository.repositoryId)) {
      setSelectedPersonalGitHubRepoIds((current) => {
        const next = new Set(current);
        next.delete(repository.repositoryId);
        return next;
      });
      return;
    }
    if (!repository.selectedAccess) return;
    if (!(await ensurePersonalGitHubAuthority(workspaceId))) return;
    setSelectedRepoIds(
      (current) =>
        new Set(
          [...current].filter(
            (id) =>
              githubRepos.find((candidate) => candidate.id === id)?.fullName.toLowerCase() !==
              repository.fullName.toLowerCase(),
          ),
        ),
    );
    setSelectedPersonalGitHubRepoIds((current) => new Set(current).add(repository.repositoryId));
    setSelectedPersonalGitHubRepoRefs((current) => ({
      ...current,
      [repository.repositoryId]: current[repository.repositoryId] ?? repository.defaultBranch,
    }));
  }

  return {
    refreshGitHub,
    refreshPersonalGitHub,
    beginPersonalGitHubOAuth,
    disconnectPersonalGitHub,
    searchPersonalGitHubRepositories,
    savePersonalGitHubRepositories,
    ensurePersonalGitHubAuthority,
    togglePersonalGitHubRepository,
  };
}

type GitHubAccount = ReturnType<typeof useGitHubAccount>;

/** Loading the workspace's tools and starting a chat with them. */
function useSessionStart({
  fields,
  auth,
  workspaceTools,
  hostMessageContext,
  hostMessageContextTools,
  captureProductEvent,
}: {
  fields: AppStateFields;
  auth: AppAuth;
  workspaceTools: WorkspaceTools;
  hostMessageContext: RefObject<(() => string | undefined) | undefined>;
  hostMessageContextTools: RefObject<(() => string[] | undefined) | undefined>;
  captureProductEvent: (
    name: AnalyticsEventName,
    properties?: AnalyticsProperties | undefined,
  ) => void;
}) {
  const {
    setSessionCreationHandoff,
    workspaces,
    setCreditRequired,
    model,
    reasoningEffort,
    latencyMode,
    setConnectionState,
    personalGitHubAuthority,
    setWorkspaceMcpServers,
    setWorkspaceCapabilityCatalog,
    setWorkspaceMemberIntegrationSetup,
    workspaceMcpCatalogReady,
    setWorkspaceMcpCatalogReady,
    setWorkspaceMcpCatalogLoadedSuccessfully,
    selectedCapabilityToolIds,
    workspaceTransitionIdentity,
    workspaceOperationSequence,
    activeCreateOperation,
    mcpRefreshId,
    mcpCatalogRequests,
    pendingCreateAttempt,
    setBusy,
    accessKeyVersion,
  } = fields;
  const { client, setSession } = auth;
  const { workspaceDefaultToolIds, currentResources, repositoryValidationError } = workspaceTools;

  const refreshWorkspaceMcpServers = useCallback(
    async (
      workspaceId: string,
      signal?: AbortSignal,
      options?: { reuseRecent?: boolean | undefined },
    ) => {
      const refreshId = mcpRefreshId.current + 1;
      mcpRefreshId.current = refreshId;
      setWorkspaceMcpCatalogLoadedSuccessfully(false);
      const reuseRecent = options?.reuseRecent === true;
      const requestKey = `${accessKeyVersion}:${workspaceId}:${reuseRecent ? "recent" : "fresh"}`;
      try {
        const result = await runCurrentWorkspaceRequest({
          signal,
          requestId: refreshId,
          currentRequestId: () => mcpRefreshId.current,
          request: async () =>
            await Promise.all([
              runSingleFlight(
                mcpCatalogRequests.current,
                requestKey,
                // Kept in the client's shared reads, so the composer's
                // connector list takes this read instead of sending its own.
                async () => await loadWorkspaceCapabilities(client, workspaceId, { reuseRecent }),
              ),
              client.listApiIntegrations(workspaceId),
            ]),
        });
        if (!result) {
          return;
        }
        const [catalog, apiIntegrations] = result;
        setWorkspaceMcpServers(
          mergeMcpServerOptions(
            enabledWorkspaceCapabilityMcpServers(catalog.items),
            installedApiIntegrationMcpServers(apiIntegrations.integrations),
          ),
        );
        setWorkspaceCapabilityCatalog(catalog.items);
        setWorkspaceMemberIntegrationSetup(catalog.memberIntegrationSetup);
        setWorkspaceMcpCatalogLoadedSuccessfully(true);
        setWorkspaceMcpCatalogReady(true);
      } catch (error) {
        if (signal?.aborted || mcpRefreshId.current !== refreshId) throw error;
        // Fail-open: an unavailable catalog must not leave the create composer
        // stuck on draft hydrate / canSend=false.
        setWorkspaceMcpCatalogLoadedSuccessfully(false);
        setWorkspaceMcpCatalogReady(true);
        throw error;
      }
    },
    [
      accessKeyVersion,
      client,
      mcpRefreshId,
      setWorkspaceMcpCatalogLoadedSuccessfully,
      mcpCatalogRequests,
      setWorkspaceMcpServers,
      setWorkspaceCapabilityCatalog,
      setWorkspaceMemberIntegrationSetup,
      setWorkspaceMcpCatalogReady,
    ],
  );

  async function startSession(
    workspaceId: string,
    submission: TurnSubmission,
    options?: StartSessionOptions,
  ): Promise<Session | null> {
    const startedOperation = beginWorkspaceOperation(
      workspaceOperationSequence.current,
      workspaceTransitionIdentity.current,
    );
    workspaceOperationSequence.current = startedOperation.sequence;
    const operation = startedOperation.operation;
    activeCreateOperation.current = operation;
    let attempted: ReturnType<typeof prepareCreateSessionAttempt> | null = null;
    setBusy(true);
    try {
      if (repositoryValidationError) {
        toast.error("Fix repository details", { description: repositoryValidationError });
        return null;
      }
      const sessionTools = options?.sessionTools;
      if (!workspaceMcpCatalogReady && !sessionTools) {
        toast.error("Tools are still loading", {
          description: "Wait for the workspace tool catalog to finish loading, then try again.",
        });
        return null;
      }
      const selectedTools = sessionTools
        ? [...sessionTools]
        : buildOpenGeniUiTools(submission.tools, selectedCapabilityToolIds);
      const includesPersonalGitHub = currentResources.some(
        (resource) =>
          resource.kind === "repository" && resource.connectionType === "github_personal",
      );
      if (includesPersonalGitHub && !personalGitHubAuthority) {
        toast.error("Your GitHub identity is still being prepared", {
          description: "Select the repository again, then send when it is ready.",
        });
        return null;
      }
      const effectiveSubmission: TurnSubmission = includesPersonalGitHub
        ? {
            ...submission,
            connectionAccounts: [
              ...(submission.connectionAccounts ?? []).filter(
                (authority) => authority.serverId !== "github:personal",
              ),
              personalGitHubAuthority!,
            ],
          }
        : submission;
      const freshIdempotencyKey = crypto.randomUUID();
      const attempt = prepareCreateSessionAttempt({
        pending: pendingCreateAttempt.current,
        client,
        workspaceId,
        freshIdempotencyKey,
        request: buildCreateSessionRequest({
          currentResources,
          submission: effectiveSubmission,
          instructions: options?.instructions,
          installedSkillIds: options?.installedSkillIds,
          agent: options?.agent,
          profile: options?.profile,
          metadata: options?.metadata,
          omitWorkspaceResources: options?.omitWorkspaceResources,
          selectedTools,
          newSessionDraftToolPolicy: options?.newSessionDraftToolPolicy,
          defaultModel: model,
          defaultReasoningEffort: reasoningEffort,
          defaultLatencyMode: latencyMode,
          clientEventId: crypto.randomUUID(),
          idempotencyKey: freshIdempotencyKey,
          workspaceDefaultMcpServerIds: workspaceDefaultToolIds,
          workspaceMcpCatalogReady,
          targetSandboxId: options?.targetSandboxId,
          workingDir: options?.workingDir,
          channelId: options?.channelId,
          expectedNewSessionDraftRevision: options?.expectedNewSessionDraftRevision,
          agentLearning: options?.agentLearning,
          startMode: options?.startMode,
          visibility: options?.visibility,
          usageLimitMicros: options?.usageLimitMicros,
        }),
      });
      attempted = attempt;
      pendingCreateAttempt.current = attempt.pending;
      // A voice start has no first message to carry the context; its first
      // spoken turn does.
      const hostContext =
        attempt.request.startMode === "realtime" ? undefined : hostMessageContext.current?.();
      const created = await createWithOpeningContext(
        (request) => client.createSession(workspaceId, request),
        attempt.request,
        hostContext,
        hostContext ? hostMessageContextTools.current?.() : undefined,
      );
      // Do not clear a newer concurrent attempt that replaced this one.
      if (pendingCreateAttempt.current?.idempotencyKey === attempt.pending.idempotencyKey) {
        pendingCreateAttempt.current = null;
      }
      // The create may commit after the operator has switched workspaces. The
      // server result remains valid, but it must not repopulate or navigate the
      // new workspace's UI with the previous tenant's session.
      if (
        !ownsWorkspaceOperation(
          activeCreateOperation.current,
          workspaceTransitionIdentity.current,
          operation,
          workspaceId,
        )
      ) {
        return null;
      }
      setSession(created);
      if (attempt.request.clientEventId && attempt.request.startMode !== "realtime") {
        setSessionCreationHandoff({
          session: created,
          clientEventId: attempt.request.clientEventId,
        });
      } else {
        setSessionCreationHandoff(null);
      }
      setConnectionState("idle");
      captureProductEvent("session_started", {
        $insert_id: `session_started:${created.id}`,
        account_id: created.accountId,
        workspace_id: created.workspaceId,
        session_id: created.id,
        ...(attempt.request.model ? { model: attempt.request.model } : {}),
        start_mode: options?.startMode ?? "standard",
      });
      return created;
    } catch (error) {
      const { error: problem, outcomeUnknown } = classifyCreateSessionFailure(error);
      if (attempted) {
        pendingCreateAttempt.current = retainCreateSessionAttemptAfterFailure({
          current: pendingCreateAttempt.current,
          attempted: attempted.pending,
          outcomeUnknown,
        });
      }
      if (
        ownsWorkspaceOperation(
          activeCreateOperation.current,
          workspaceTransitionIdentity.current,
          operation,
          workspaceId,
        )
      ) {
        const handled = attempted
          ? options?.onFailure?.({
              error: problem,
              request: attempted.request,
              outcomeUnknown,
            })
          : false;
        // A caller that handles the refusal shows it inline instead of the dialog.
        if (isPaymentRequiredError(problem) && handled !== true) {
          const workspace = workspaces.find((candidate) => candidate.id === workspaceId);
          setCreditRequired({
            workspaceId,
            accountId: workspace?.accountId ?? null,
            code: paymentRefusalCode(problem),
          });
        } else if (handled !== true) {
          toast.error("Failed to start session", {
            description: composerSubmissionErrorMessage(t, problem),
          });
        }
      }
      return null;
    } finally {
      const settlement = settleWorkspaceOperation(activeCreateOperation.current, operation);
      activeCreateOperation.current = settlement.active;
      if (settlement.settledCurrent) {
        setBusy(false);
      }
    }
  }

  return { refreshWorkspaceMcpServers, startSession };
}

/** Installing and removing the GitHub app, and choosing repositories. */
function useRepositoryActions({
  fields,
  auth,
  reset,
  githubAccount,
  embedded,
}: {
  fields: AppStateFields;
  auth: AppAuth;
  reset: WorkspaceReset;
  githubAccount: GitHubAccount;
  embedded: boolean;
}) {
  const {
    setManualRepos,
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
    personalGitHubRepositories,
    setSelectedPersonalGitHubRepoIds,
    githubOrg,
    workspaceTransitionIdentity,
    githubManifestOperationSequence,
    activeGitHubManifestOperation,
    githubDisconnectOperationSequence,
    activeGitHubDisconnectOperation,
    setGithubAppBusy,
  } = fields;
  const { client } = auth;
  const { captureWorkspaceInvocation } = reset;
  const { refreshGitHub } = githubAccount;

  async function startGitHubAppManifestFlow(workspaceId: string) {
    const acceptedTransition = captureWorkspaceInvocation(workspaceId);
    if (!acceptedTransition) return;
    const started = beginWorkspaceOperation(
      githubManifestOperationSequence.current,
      acceptedTransition,
    );
    githubManifestOperationSequence.current = started.sequence;
    const operation = started.operation;
    activeGitHubManifestOperation.current = operation;
    setGithubAppBusy(true);
    try {
      const result = await runCurrentWorkspaceOperation({
        activeOperation: () => activeGitHubManifestOperation.current,
        currentTransition: () => workspaceTransitionIdentity.current,
        operation,
        workspaceId,
        request: async () =>
          await client.createGitHubAppManifest(workspaceId, {
            ...(githubOrg.trim() ? { organization: githubOrg.trim() } : {}),
            public: false,
            includeCiPermissions: true,
          }),
      });
      if (
        result.status === "stale" ||
        !ownsWorkspaceOperation(
          activeGitHubManifestOperation.current,
          workspaceTransitionIdentity.current,
          operation,
          workspaceId,
        )
      ) {
        return;
      }
      submitGitHubManifest(result.value.actionUrl, result.value.manifest, embedded);
    } catch (error) {
      if (
        ownsWorkspaceOperation(
          activeGitHubManifestOperation.current,
          workspaceTransitionIdentity.current,
          operation,
          workspaceId,
        )
      ) {
        toast.error("GitHub App setup failed", {
          description: userErrorText(error),
        });
      }
    } finally {
      const settlement = settleWorkspaceOperation(activeGitHubManifestOperation.current, operation);
      activeGitHubManifestOperation.current = settlement.active;
      if (settlement.settledCurrent) {
        setGithubAppBusy(false);
      }
    }
  }

  async function disconnectGitHubInstallation(
    workspaceId: string,
    installationId: number,
  ): Promise<boolean> {
    const acceptedTransition = captureWorkspaceInvocation(workspaceId);
    if (!acceptedTransition) return false;
    const started = beginWorkspaceOperation(
      githubDisconnectOperationSequence.current,
      acceptedTransition,
    );
    githubDisconnectOperationSequence.current = started.sequence;
    const operation = started.operation;
    activeGitHubDisconnectOperation.current = operation;
    const previousStatus = githubStatus;
    const previousRepositories = githubRepos;
    const previousSelectedIds = selectedRepoIds;
    const previousSelectedRefs = selectedRepoRefs;
    const removedRepositoryIds = new Set(
      githubRepos
        .filter((repository) => repository.installationId === installationId)
        .map((repository) => repository.id),
    );
    setGithubRepos((current) =>
      current.filter((repository) => repository.installationId !== installationId),
    );
    setGithubStatus((current) =>
      current
        ? {
            ...current,
            installations: current.installations.filter(
              (installation) => installation.installationId !== installationId,
            ),
          }
        : current,
    );
    setSelectedRepoIds(
      (current) =>
        new Set([...current].filter((repositoryId) => !removedRepositoryIds.has(repositoryId))),
    );
    setSelectedRepoRefs((current) =>
      Object.fromEntries(
        Object.entries(current).filter(
          ([repositoryId]) => !removedRepositoryIds.has(Number(repositoryId)),
        ),
      ),
    );
    try {
      const unlink = await runCurrentWorkspaceOperation({
        activeOperation: () => activeGitHubDisconnectOperation.current,
        currentTransition: () => workspaceTransitionIdentity.current,
        operation,
        workspaceId,
        request: async () =>
          await unlinkGitHubInstallationWithReconciliation({
            installationId,
            unlink: async () => await client.unlinkGitHubInstallation(workspaceId, installationId),
            readStatus: async () => await client.getGitHubApp(workspaceId),
          }),
      });
      if (
        unlink.status === "stale" ||
        !ownsWorkspaceOperation(
          activeGitHubDisconnectOperation.current,
          workspaceTransitionIdentity.current,
          operation,
          workspaceId,
        )
      ) {
        return false;
      }
      await refreshGitHub(workspaceId, undefined, { sync: true, userInitiated: true });
      if (
        !ownsWorkspaceOperation(
          activeGitHubDisconnectOperation.current,
          workspaceTransitionIdentity.current,
          operation,
          workspaceId,
        )
      ) {
        return false;
      }
      toast.success("GitHub installation unlinked from this workspace");
      return true;
    } catch (error) {
      if (
        ownsWorkspaceOperation(
          activeGitHubDisconnectOperation.current,
          workspaceTransitionIdentity.current,
          operation,
          workspaceId,
        )
      ) {
        setGithubStatus(previousStatus);
        setGithubRepos(previousRepositories);
        setSelectedRepoIds(previousSelectedIds);
        setSelectedRepoRefs(previousSelectedRefs);
        toast.error("Failed to unlink GitHub installation", {
          description: userErrorText(error),
        });
      }
      return false;
    } finally {
      const settlement = settleWorkspaceOperation(
        activeGitHubDisconnectOperation.current,
        operation,
      );
      activeGitHubDisconnectOperation.current = settlement.active;
    }
  }

  function toggleGitHubRepository(repo: GitHubRepository) {
    setSelectedRepoIds((current) => {
      const next = new Set(current);
      if (next.has(repo.id)) {
        next.delete(repo.id);
      } else {
        next.add(repo.id);
      }
      return next;
    });
    if (!selectedRepoIds.has(repo.id)) {
      const personal = personalGitHubRepositories.find(
        (candidate) => candidate.fullName.toLowerCase() === repo.fullName.toLowerCase(),
      );
      if (personal) {
        setSelectedPersonalGitHubRepoIds((current) => {
          const next = new Set(current);
          next.delete(personal.repositoryId);
          return next;
        });
      }
    }
    setSelectedRepoRefs((current) => ({
      ...current,
      [repo.id]: current[repo.id] ?? repo.defaultBranch,
    }));
  }

  function addManualRepository() {
    setManualRepos((current) => [
      ...current,
      { id: nextRepoId, url: "", ref: "main", attached: false },
    ]);
    setNextRepoId((value) => value + 1);
    setManualReposOpen(true);
  }

  return {
    startGitHubAppManifestFlow,
    disconnectGitHubInstallation,
    toggleGitHubRepository,
    addManualRepository,
  };
}

type RepositoryActions = ReturnType<typeof useRepositoryActions>;

/** Signing in and out, and switching to another person or organization. */
function useSignInActions({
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
}: {
  fields: AppStateFields;
  auth: AppAuth;
  reset: WorkspaceReset;
  repositoryActions: RepositoryActions;
  captureProductEvent: (
    name: AnalyticsEventName,
    properties?: AnalyticsProperties | undefined,
  ) => void;
  clearStoredAccessKey: () => void;
  configureManagedActorEpoch: (epoch: string | null) => void;
  fetchAuthSession: () => Promise<AuthSession | null>;
  setStoredAccessKey: (value: string) => void;
  signInEmail: (input: {
    email: string;
    password: string;
    rememberMe?: boolean;
    signupChallengeToken?: string;
  }) => Promise<unknown>;
  signOutManaged: () => Promise<unknown>;
  signUpEmail: (input: {
    name: string;
    email: string;
    password: string;
    signupChallengeToken?: string;
    setupCode?: string;
  }) => Promise<unknown>;
  startManagedSocialSignIn: (
    provider: "apple" | "github" | "google" | "microsoft",
    signupChallengeToken?: string | undefined,
  ) => Promise<void>;
  signInPasskey: (() => Promise<unknown>) | undefined;
  signUpPasskey:
    | ((input: { name: string; signupChallengeToken?: string }) => Promise<unknown>)
    | undefined;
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
    clientConfig,
    authSession,
    setAuthSession,
    setAccessContext,
    setWorkspaces,
    workspaceChanges,
    setManagedSelfContext,
    setAccessError,
    principalTransitionIdentity,
    authPrincipalIdRef,
    accessPrincipalIdRef,
    managedSelfContextIdentityRef,
    startPrincipalRefresh,
    setHasAccessKey,
    accessKeyDraft,
    setAccessKeyDraft,
    accessKeyVersion,
    setAccessKeyVersion,
  } = fields;
  const { managedEmailVerificationRequired, authReady, navigate, client, setSession } = auth;
  const { invalidatePrincipalWorkspaceState } = reset;
  const { addManualRepository } = repositoryActions;

  function saveAccessKey() {
    const key = accessKeyDraft.trim();
    if (!key) {
      toast.error("Enter an access key");
      return;
    }
    invalidatePrincipalWorkspaceState();
    setStoredAccessKey(key);
    setHasAccessKey(true);
    setAccessKeyDraft("");
    setAccessError(null);
    setAccessKeyVersion((version) => version + 1);
  }

  function forgetAccessKey() {
    invalidatePrincipalWorkspaceState();
    clearStoredAccessKey();
    setHasAccessKey(false);
    setSession(null);
    setAccessContext(null);
    setWorkspaces([]);
    setAccessError(null);
    setAccessKeyVersion((version) => version + 1);
  }

  async function handleManagedAuth(
    mode: "signin" | "signup",
    input: {
      name: string;
      email: string;
      password: string;
      signupChallengeToken?: string;
      setupCode?: string;
    },
  ) {
    invalidatePrincipalWorkspaceState({
      preservePendingSlackLink: preserveSlackLinkForManagedAuth(mode, slackLink.phase()),
    });
    const acceptedPrincipal = principalTransitionIdentity.current;
    const ownsInvocation = () =>
      ownsPrincipalTransition(principalTransitionIdentity.current, acceptedPrincipal);
    if (mode === "signup") {
      const signup = await runCurrentTransitionInvocation({
        isCurrent: ownsInvocation,
        request: async () => await signUpEmail(input),
      });
      if (signup.status === "stale") return;
      captureProductEvent("signup_submitted", {
        method: "email",
        verification_required: managedEmailVerificationRequired,
      });
    } else {
      const signin = await runCurrentTransitionInvocation({
        isCurrent: ownsInvocation,
        request: async () =>
          await signInEmail({
            email: input.email,
            password: input.password,
            rememberMe: true,
            ...(input.signupChallengeToken
              ? { signupChallengeToken: input.signupChallengeToken }
              : {}),
          }),
      });
      if (signin.status === "stale") return;
    }
    const sessionRead = await runCurrentTransitionInvocation({
      isCurrent: ownsInvocation,
      request: fetchAuthSession,
    });
    if (sessionRead.status === "stale") return;
    const nextSession = sessionRead.value;
    if (!nextSession && !(mode === "signup" && managedEmailVerificationRequired)) {
      throw new ManagedAuthSessionUnavailableError(mode);
    }
    authPrincipalIdRef.current = nextSession?.user.id ?? null;
    if (mode === "signin" && nextSession) noteSuccessfulLogin(nextSession.user.id, "email");
    setAuthSession(nextSession);
    setAccessKeyVersion((version) => version + 1);
  }

  async function handleManagedSessionSetSignup(input: {
    signupChallengeToken?: string;
    setupCode?: string;
    name: string;
    email: string;
    password: string;
  }) {
    invalidatePrincipalWorkspaceState();
    const acceptedPrincipal = principalTransitionIdentity.current;
    const signup = await runCurrentTransitionInvocation({
      isCurrent: () =>
        ownsPrincipalTransition(principalTransitionIdentity.current, acceptedPrincipal),
      request: async () => await signUpEmail(input),
    });
    if (signup.status === "stale") return;
    captureProductEvent("signup_submitted", {
      method: "email",
      verification_required: managedEmailVerificationRequired,
    });
  }

  async function handleManagedSocialAuth(
    provider: "google" | "github" | "apple" | "microsoft",
    signupChallengeToken?: string,
  ) {
    invalidatePrincipalWorkspaceState({
      preservePendingSlackLink: preserveSlackLinkForManagedAuth("signin", slackLink.phase()),
    });
    beginSocialLoginAnalytics(provider);
    await startManagedSocialSignIn(provider, signupChallengeToken);
  }

  async function handleManagedPasskeyAuth(
    mode: "signin" | "signup",
    input?: { name: string; signupChallengeToken?: string },
  ) {
    if (!signInPasskey || (mode === "signup" && (!signUpPasskey || !input))) {
      throw new Error("Passkeys aren't available here");
    }
    invalidatePrincipalWorkspaceState({
      preservePendingSlackLink: preserveSlackLinkForManagedAuth(mode, slackLink.phase()),
    });
    const acceptedPrincipal = principalTransitionIdentity.current;
    const ownsInvocation = () =>
      ownsPrincipalTransition(principalTransitionIdentity.current, acceptedPrincipal);
    const ceremony = await runCurrentTransitionInvocation({
      isCurrent: ownsInvocation,
      request: async () =>
        mode === "signup" ? await signUpPasskey!(input!) : await signInPasskey(),
    });
    if (ceremony.status === "stale") return;
    if (mode === "signup") {
      captureProductEvent("signup_submitted", { method: "passkey", verification_required: false });
    }
    const sessionRead = await runCurrentTransitionInvocation({
      isCurrent: ownsInvocation,
      request: fetchAuthSession,
    });
    if (sessionRead.status === "stale") return;
    const nextSession = sessionRead.value;
    if (!nextSession) throw new ManagedAuthSessionUnavailableError(mode);
    authPrincipalIdRef.current = nextSession.user.id;
    if (mode === "signin") noteSuccessfulLogin(nextSession.user.id, "passkey");
    else captureProductEvent("signup_completed", { method: "passkey", is_new_user: true });
    setAuthSession(nextSession);
    setAccessKeyVersion((version) => version + 1);
  }

  async function handleManagedSignOut() {
    // Recordings still uploading from this device: the person waits for
    // them (and stays signed in) or discards them first.
    const owner = recordingOwnerKey(authSession?.user.email);
    if (!(await prepareRecordingsForSignOut(owner))) return;
    // Unmount authenticated readers before sign-out can invalidate their
    // cookie. Keep the neutral surface until an ambiguous response is
    // reconciled against the authoritative session.
    flushSync(() => {
      invalidatePrincipalWorkspaceState();
      setAuthSession(undefined);
      setAccessContext(null);
      setWorkspaces([]);
      setAccessError(null);
    });
    // The next person in this tab never sees this person's unsent answers,
    // messages or other per-person session storage.
    forgetSignedOutBrowserData();
    const acceptedPrincipal = principalTransitionIdentity.current;
    const ownsInvocation = () =>
      ownsPrincipalTransition(principalTransitionIdentity.current, acceptedPrincipal);
    const reconciliation = await runCurrentTransitionInvocation({
      isCurrent: ownsInvocation,
      request: async () =>
        await signOutWithAuthoritativeReconciliation<AuthSession>({
          signOut: signOutManaged,
          readSession: fetchAuthSession,
        }),
    });
    if (reconciliation.status === "stale") return;
    const result = reconciliation.value;
    authPrincipalIdRef.current = result.session?.user.id ?? null;
    setAuthSession(result.session);
    // A definitive failure may restore the same user id. Rotate the client
    // identity anyway so access is loaded from the reconciled cookie result.
    setAccessKeyVersion((version) => version + 1);
    if (result.status === "reconciled_failure") {
      throw result.error;
    }
    setSession(null);
    await navigate({ to: "/", replace: true });
  }

  async function handleBrowserActorTransition(transition: BrowserAccountTransition) {
    // Commit the neutral auth/access surface before rotating transport
    // provenance. Aborting old requests while their routed tree is still
    // mounted lets rejection handlers/effects dispatch fresh work under the
    // next epoch. The synchronous commit removes those consumers first; the
    // immediately following rotation then aborts every remaining old request.
    flushSync(() => {
      invalidatePrincipalWorkspaceState();
      setAuthSession(undefined);
      setAccessContext(null);
      setWorkspaces([]);
      setAccessError(null);
    });
    configureManagedActorEpoch(transition.to?.actorEpoch ?? null);
    // Create the next client only after the old actor's transport and client
    // generation have been invalidated. This also reconnects streams for two
    // login bindings that resolve to the same canonical human but carry
    // distinct actor epochs.
    flushSync(() => {
      setAccessKeyVersion((version) => version + 1);
    });
    // A cross-tab/server hint first requests only the neutral fence. Do not
    // install or load any principal until the controller has reread authority
    // and invokes us again with the accepted projection.
    if (transition.to === null) return;
    if (transition.to.selectedSlotId === null || transition.to.state !== "ready") {
      // The authority reread has now proved that no tenant actor is selected.
      // Remove the revoked workspace/session deep link from browser history;
      // the earlier null transition is only a precommit hold and must not
      // navigate because its initiating mutation can still fail.
      // Nobody is signed in any more, so forget what this tab kept for them.
      forgetSignedOutBrowserData();
      // Nobody here could be asked about recordings still on this device.
      void prepareRecordingsForSignOut(null, { ask: false });
      authPrincipalIdRef.current = null;
      setAuthSession(null);
      setSession(null);
      await navigate({ to: "/", replace: true });
      return;
    }
    const acceptedPrincipal = principalTransitionIdentity.current;
    const ownsInvocation = () =>
      !transition.signal.aborted &&
      ownsPrincipalTransition(principalTransitionIdentity.current, acceptedPrincipal);
    try {
      const sessionRead = await runCurrentTransitionInvocation({
        isCurrent: ownsInvocation,
        request: fetchAuthSession,
      });
      if (sessionRead.status === "stale") return;
      const nextSession = sessionRead.value;
      authPrincipalIdRef.current = nextSession?.user.id ?? null;
      setAuthSession(nextSession);
    } catch (error) {
      if (ownsInvocation()) setAuthSession(null);
      throw error;
    }
  }

  // Context actions keep one identity while reading the newest committed state
  // through the callback ref. This prevents unrelated provider renders
  // (for example, an access-key draft keystroke) from invalidating the entire
  // routed application tree.
  const contextAddManualRepository = useLatestCallback(addManualRepository);
  const contextForgetAccessKey = useLatestCallback(forgetAccessKey);
  const contextHandleManagedSignOut = useLatestCallback(handleManagedSignOut);
  const contextHandleBrowserActorTransition = useLatestCallback(handleBrowserActorTransition);
  const revalidatePrincipalAccess = useCallback(
    () => setAccessKeyVersion((version) => version + 1),
    [setAccessKeyVersion],
  );
  // Onboarding may finish somewhere other than home (developer setup opens
  // its workspace's new chat); go there while access revalidates, so the app
  // opens on it. Resolves once the destination is the current location.
  const completeOrganizationOnboarding = useCallback(
    async (destination?: { workspaceId: string; sessionId?: string; agentSetup?: string }) => {
      const arrived = destination?.sessionId
        ? navigate({
            to: "/workspaces/$workspaceId/sessions/$sessionId",
            params: { workspaceId: destination.workspaceId, sessionId: destination.sessionId },
          })
        : destination?.agentSetup
          ? navigate({
              // The ready-made agent's guided setup, as the Agents page opens it.
              href: `/workspaces/${encodeURIComponent(destination.workspaceId)}/agents/setup?template=${encodeURIComponent(destination.agentSetup)}`,
            })
          : destination
            ? navigate({
                to: "/workspaces/$workspaceId/sessions",
                params: { workspaceId: destination.workspaceId },
              })
            : null;
      revalidatePrincipalAccess();
      await arrived;
    },
    [navigate, revalidatePrincipalAccess],
  );
  function refreshPrincipalAccess(): Promise<boolean> {
    return startPrincipalRefresh(loadPrincipalAccess);
  }
  async function loadPrincipalAccess(newer: () => Promise<boolean> | null): Promise<boolean> {
    if (!clientConfig || !authReady) return false;
    let acceptedPrincipal = principalTransitionIdentity.current;
    const acceptedManagedIdentity =
      clientConfig.auth.mode === "managedSession" && authSession
        ? managedSelfContextIdentity({
            credentialGeneration: accessKeyVersion,
            managedUserId: authSession.user.id,
          })
        : null;
    managedSelfContextIdentityRef.current = acceptedManagedIdentity;
    const selfContextPromise = acceptedManagedIdentity
      ? loadCurrentManagedSelfContext({
          identity: acceptedManagedIdentity,
          currentIdentity: () => managedSelfContextIdentityRef.current,
          request: () => client.listOrganizationMemberships(),
        })
      : Promise.resolve(null);
    const workspaceChangesBeforeRead = workspaceChanges.mark();
    const [nextAccessContext, nextWorkspaces, nextManagedSelfContext] = await Promise.all([
      client.getAccessContext(),
      client.listWorkspaces(),
      selfContextPromise,
    ]);
    // A newer refresh started after this one read: it has the later state.
    const handOver = newer();
    if (handOver) return await handOver;
    if (!ownsPrincipalTransition(principalTransitionIdentity.current, acceptedPrincipal)) {
      return false;
    }
    if (acceptedManagedIdentity && nextManagedSelfContext === null) return false;
    if (
      nextManagedSelfContext &&
      nextAccessContext.subjectId !== nextManagedSelfContext.identity.subjectId
    ) {
      throw new Error("managed self context did not match the authenticated subject");
    }
    if (
      accessPrincipalIdRef.current !== null &&
      accessPrincipalIdRef.current !== nextAccessContext.subjectId
    ) {
      invalidatePrincipalWorkspaceState();
      acceptedPrincipal = principalTransitionIdentity.current;
      managedSelfContextIdentityRef.current = acceptedManagedIdentity;
    }
    if (!ownsPrincipalTransition(principalTransitionIdentity.current, acceptedPrincipal)) {
      return false;
    }
    accessPrincipalIdRef.current = nextAccessContext.subjectId;
    claimHumanInputDraftOwner(nextAccessContext.subjectId);
    setAccessContext(nextAccessContext);
    setWorkspaces(workspaceChanges.replay(nextWorkspaces, workspaceChangesBeforeRead));
    setManagedSelfContext(nextManagedSelfContext);
    return true;
  }

  return {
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
  };
}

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

  const appContext = useMemo<AppContextValue | null>(() => {
    return clientConfig && accessContext
      ? ({
          client,
          clientConfig: withWorkspaceClientConfig(clientConfig, workspaceConfig),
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
    clientConfig,
    workspaceConfig,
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

/** Posts the GitHub App manifest; an embedded app opens it beside the host page. */
function submitGitHubManifest(
  actionUrl: string,
  manifest: Record<string, unknown>,
  newTab: boolean,
): void {
  const form = document.createElement("form");
  form.method = "POST";
  form.action = actionUrl;
  if (newTab) form.target = "_blank";
  form.style.display = "none";
  form.acceptCharset = "utf-8";

  const input = document.createElement("input");
  input.type = "hidden";
  input.name = "manifest";
  input.value = JSON.stringify(manifest);

  form.append(input);
  document.body.append(form);
  form.submit();
  // A same-tab post leaves the page anyway; a new-tab post must not leave the
  // manifest behind in the host page.
  if (newTab) form.remove();
}

/**
 * The console's catalog keeps the access Opengeni may use now in
 * `selectedAccess`, which is what the pickers read. The saved choice is the
 * selection state's `repositories`.
 */
function usablePersonalGitHubRepository(
  repository: PersonalGitHubRepositoryCatalogItem,
): PersonalGitHubRepositoryCatalogItem {
  if (repository.effectiveAccess === undefined) return repository;
  return repository.effectiveAccess === repository.selectedAccess
    ? repository
    : { ...repository, selectedAccess: repository.effectiveAccess };
}
