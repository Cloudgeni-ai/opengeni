import { useAppApi } from "../lib/app-api";
import { REPOSITORY_OPEN_REFRESH_COOLDOWN_MS } from "../lib/github-access-return";
import { useAppHost, useEmbedded } from "../lib/app-host";
import { useSessionUiFeature } from "../lib/session-ui-features";
import { initialWorkspaceMachineCompute } from "../lib/workspace-default-machine";
import { t } from "../lib/console-text";
import { ANALYTICS_COLLECTION_ENABLED_EVENT } from "../lib/analytics-consent";
import { useWorkspaceRigs } from "../lib/use-workspace-rigs";
import { useRepositoryCatalogRefresh } from "../lib/use-follow-up-repositories";
import { useGitHubAppConnectLauncher } from "../components/github-app-connect-launcher";
import { captureAnalyticsEvent } from "../lib/analytics-observer";
import { useWorkspaceMachines } from "../lib/use-workspace-machines";
import { useSessionListHintRefresh } from "../lib/use-session-list-hint-refresh";
import { useOpenGeni } from "../../session-context";
import {
  addsConnectorOutsideDefaults,
  changedConnectorExclusions,
  defaultConnectorSelection,
  newSessionConnectorCustomizeState,
} from "../lib/composer-connectors";
// The sessions index: the centered "Start a session" composer. The form is
// organised top-down — (A) message + model/tools/repos pills → (B) WHERE SHOULD
// THIS RUN? (when machines exist) → (C) rig or machine fields.
// Goals are set by the agent (or later surfaces), not at create.
//
// "Where should this run?" is a first-class segmented control with two kinds:
// Managed Sandbox (ephemeral, platform-owned — clones repos, injects env) vs
// Connected Machine (a user-owned enrolled machine — its own checkout & git
// auth, a working folder, no clone, no env injection). The kind gates the band
// below it; invalid states ("clone my repo onto a machine") are unreachable by
// construction.
//
// The Connected Machine path is opt-in when the deployment owns a managed
// sandbox. On a selfhosted-primary deployment it is the only truthful default:
// the composer selects an online machine and remains blocked when none exists.
import { FILE_ONLY_MESSAGE_TEXT, type ComposerState } from "../../hooks/use-composer";
import { LightboxProvider } from "../../timeline";
import { ModelMark } from "../../components/model-mark";
import { useChannels } from "../../hooks/use-channels";
import { useWorkspaceSessions } from "../../hooks/use-workspace-sessions";
import { resolveWorkspaceSessionToolDefaults, stableJson } from "@opengeni/contracts";
import { MACHINES_COMPOSER_POLL_MS, type MachineView } from "../../machines";
import {
  NewSessionRealtimeControl,
  prestartSessionRealtime,
  useRealtimeModelSelection,
} from "../../realtime";
import {
  isMaintenanceError,
  OpenGeniApiError,
  type NewSessionDraft,
  type NewSessionSelectionHistory,
  type Rig,
  type SessionRealtimeModel,
} from "@opengeni/sdk";
import { Link, useNavigate, usePage } from "../lib/navigation";
import { CreditCardIcon, LockIcon } from "lucide-react";
import {
  createElement,
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { toast } from "../lib/toast";

import { BillingClassMark } from "../components/billing-class-mark";
import {
  ChannelCreateDialog,
  type ProjectAudience,
} from "../components/rail/channel-create-dialog";
import { ConsoleComposer, useDraftAttachments } from "../components/Composer";
import {
  newChatAgentAudience,
  newChatPasteUploadsGate,
  newChatProjectAudience,
  newChatSavedDraftStatus,
  type NewChatSavedDraftStatus,
  usePasteChips,
} from "../../hooks/use-file-attachments";
import {
  PendingFirstMessageView,
  type PendingFirstMessage,
} from "../components/session/pending-first-message";
import { NewSessionStarters } from "../components/new-session-starters";
import {
  featuredReadyMade,
  newSessionHoldsHeading,
  newSessionSuggestsAgents,
  useReadyMadeOffers,
} from "../components/agents/agent-setup-offers";
import { NewSessionDraftSyncNotice } from "../components/new-session-draft-sync-notice";
import { WorkspaceComposerPlus as ComposerMobilePlus } from "../components/workspace-composer-plus";
import {
  RunsOnMenuBody,
  RunsOnNotice,
  UsageLimitMenuBody,
  VisibilityMenuBody,
  hasRunsOnChoices,
  runsOnAttention,
  hasVisibilityChoice,
  runsOnSummary,
  visibilitySummary,
} from "../components/session/new-session-settings-menu";
import {
  SessionSetupStrip,
  runsOnSetupIcon,
  visibilitySetupIcon,
  type SessionSetupSetting,
} from "../components/session/new-session-setup-strip";
import { ComposerPrivacyButton } from "../components/session/composer-privacy-button";
import { NewChatLayout } from "../components/new-chat-layout";
import {
  NO_SESSION_USAGE_LIMIT,
  parseSessionUsageLimitDraft,
  sessionUsageLimitCapability,
  sessionUsageLimitDraftSummary,
  type SessionUsageLimitDraft,
} from "../lib/session-usage-limit";
import { ModelPicker, type SessionToolSelection } from "../components/pickers";
import { useSimplifiedInterface } from "../lib/simplified-interface";
import {
  RepositoryContextMenuBody,
  type RepositoryContextPickerProps,
} from "../components/repository-picker";
import { Button } from "../../ui/button";
import { sessionDisplayTitle } from "../lib/session-rename";
import { Notice } from "../../ui/notice";
import { CreditRefusalNotice } from "../components/credits/credit-refusal-notice";
import {
  OwnSubscriptionPlanNotice,
  ownSubscriptionPlanNotice,
} from "../components/credits/own-subscription-plan-notice";
import { useDismissedNotice } from "../components/agents/agent-notices";
import { coveredModelChoice, creditRefusalGap, freeCreditGap } from "../lib/free-credit-gap";
import { useShowPurchasePrompts } from "../lib/purchase-presentation";
import {
  pickerPolicyRunnable,
  ComposerSendBlockerNotice,
  composerSendBlockerIsLoading,
  composerSendBlockerNotice,
  getNewSessionSendBlocker,
  NewSessionCreateFailureNotice,
  newSessionCreateFailureRecord,
  newSessionSendSignature,
  newSessionStartBlockerReason,
  visibleNewSessionCreateFailure,
  type NewSessionCreateFailure,
  type NewSessionSendState,
} from "../lib/composer-send-blocking";
import {
  creditRefusalRecord,
  isPaymentRequiredError,
  type CreditRefusalRecord,
} from "../lib/model-access";
import {
  composerSubmissionErrorMessage,
  isConnectionAccountSubmissionError,
} from "../../lib/format";
import { isTransientServiceFailure } from "../lib/transient-retry";
import { connectionWaitState } from "../../lib/use-calm-service-failure";
import { useConnectionAccounts } from "../components/capabilities/use-connection-accounts";
import { StatusDot } from "../../ui/status-dot";
import { useAppContext, useLatestCallback } from "../app-context";
import { useBrowserAccountBridgeBlocker } from "../lib/browser-account-bridge";
import {
  EMPTY_COMPOSER_LAUNCH,
  composerLaunchAgentId,
  composerLaunchSearchKey,
  continueArchivedChatMessage,
  modelProvidedAfterLaunch,
  type ComposerLaunchSearch,
} from "../lib/composer-launch";
import {
  FOCUS_CREATE_COMPOSER_EVENT,
  type CreateComposerFocusIntent,
} from "../lib/create-composer-focus";
import type { RepoDraft } from "../lib/session-tools";
import { composerFallbackModel } from "../lib/model-access-onboarding";
import { useForgetLastSession } from "../lib/last-session-memory";
import {
  isMachineComputeSelectable,
  resolveSelectableMachineSandboxId,
} from "../lib/machine-selectability";
import { findPickerRow, modelUsesCredits, type PickerModelRow } from "../lib/model-policy";
import { isPersonalWorkspace } from "../lib/managed-self-context";
import { attachManualRepository } from "../lib/manual-repositories";
import {
  canConnectAntigravity,
  hasAccountPermission,
  hasWorkspacePermission,
} from "../lib/permissions";
import {
  isPersonalAttachmentConflict,
  newSessionFixedResourceCatalogFailed,
  newSessionPersonalResourceAttachment,
  personalResourceSelectionIdentityKey,
  reconcileNewSessionFixedResources,
  recoverNewSessionPersonalResourceAttachment,
  resolvePersonalResourceOwnerScope,
} from "../lib/personal-resource-attachments";
import {
  recentSessionModelPresentation,
  recentSessionStatus,
  recentSessionsWithOpened,
  relativeTimeLabel,
  sessionRepoLabel,
  type OpenedChat,
} from "../../session-list-model";
import { readChatDirectory, useChatDirectoryVersion } from "../lib/actions/chat-directory";
import { NEW_CHAT_WORDING, signupStarterSet } from "../lib/signup-starter-set";
import {
  useWorkspaceModelCatalog,
  type WorkspaceModelCatalogState,
} from "../lib/use-workspace-model-catalog";
import { resolveWorkspaceAgentDefaults } from "@opengeni/contracts";
import { ComposerCapabilitiesChip } from "../components/composer-capabilities-chip";
import { useVaults } from "../../hooks/use-vaults";
import {
  SessionSecretsMenuBody,
  draftSecretsRows,
  sessionSecretsSummary,
} from "../components/secrets/session-secrets-panel";
import {
  capabilityAvailability,
  capabilityOn,
  capabilitySummary,
  draftFromRequest,
  requestFromDraft,
  workspaceAgentDefaultsDraft,
  type AgentCapabilityDraft,
} from "../lib/agent-capabilities";
import {
  emptySessionDraft,
  fitToolPolicyToAgentCapabilities,
  isSessionDraftComputeReady,
  newSessionCreateVisibility,
  newSessionDraftOptionsFromSessionDraft,
  newChatVisibilityFromDraft,
  rememberedMachineFolder,
  sessionDraftFromNewSessionDraftOptions,
  submissionFromSessionDraft,
  type SessionDraft,
} from "../lib/session-create";
import {
  clientFirstPartyMcpToolPolicy,
  firstPartySessionToolOptionsFor,
  selectableSessionMcpServerIds,
  unavailableSessionMcpServerIds,
  newSessionDraftToolPolicy,
  rehydrateRepositoryResources,
  repositorySelectionFromResources,
} from "../lib/session-tools";
import { useNewSessionDraft, type NewSessionDraftEditable } from "../lib/use-new-session-draft";
import { newSessionDraftConflictRevision } from "../../hooks/use-new-session-draft";
import { userErrorText } from "../../ui/api-error";
import {
  newSessionCreateSnapshot,
  runNewSessionRouteSubmission,
  type CreatedSessionRouteAuthority,
} from "./sessions-index-submission";
import {
  hydratedNewSessionProjectProvenancePresent,
  initialNewSessionProjectLaunchIntent,
  newSessionProjectSelection,
  nextFocusedNewSessionProjectLaunchIntent,
  nextNewSessionProjectLaunchIntent,
  resolveAmbientNewSessionProjectChannelId,
  resolveHydratedNewSessionProjectSelection,
} from "./sessions-index-hydration";
import type { SandboxBackend, Session } from "../types";
import { useUiEventTarget } from "../lib/ui-events";
import { ComposerAgentChip } from "../components/agents/composer-agent-chip";
import { agentAvatar } from "../lib/agent-avatar";
import { useAgents } from "../lib/agents";
import { AGENT_ONLY_ME_CHAT, useComposerAgent } from "../lib/composer-agent";
import {
  useDeselectMissingProject,
  useOnlyMeProjectAudience,
} from "../lib/only-me-project-audience";
import { composerAgentModelStep } from "../lib/composer-agent-model";
import { useWindowBarTitle } from "../../ui/window-bar-title";
import { PANE_TITLE_CLASS, PaneTitleHeader } from "../components/rail/pane-title-header";
import type { AppContextValue } from "../app-context";

const useCommitSynchronousEffect = typeof window === "undefined" ? useEffect : useLayoutEffect;

const EmptyCreditsNotice = lazy(() =>
  import("../components/credit-required-prompt").then((module) => ({
    default: module.EmptyCreditsNotice,
  })),
);
const CreditTopupPrompt = lazy(() =>
  import("../components/credit-required-prompt").then((module) => ({
    default: module.CreditRequiredPrompt,
  })),
);
type AgentSuggestionsView =
  typeof import("../components/agents/new-session-agent-suggestions").NewSessionAgentSuggestions;
const loadAgentSuggestions = () =>
  import("../components/agents/new-session-agent-suggestions").then(
    (module) => module.NewSessionAgentSuggestions,
  );

export function SessionsIndexRoute({
  workspaceId,
  launch = EMPTY_COMPOSER_LAUNCH,
}: {
  workspaceId: string;
  launch?: ComposerLaunchSearch | undefined;
}) {
  const { accessKeyVersion, accessContext } = useAppContext();
  useForgetLastSession(accessContext.subjectId, workspaceId);
  return (
    <SessionsIndexRouteContent
      key={`${workspaceId}:${accessKeyVersion}`}
      workspaceId={workspaceId}
      launch={launch}
    />
  );
}

/** The workspace's tools, models, projects and agents a new chat can start from. */
function useNewChatContext({
  workspaceId,
  launch,
  context,
}: {
  workspaceId: string;
  launch: ComposerLaunchSearch;
  context: AppContextValue;
}) {
  const connectionAccounts = useConnectionAccounts(
    context.client,
    {
      id: "new-session",
      workspaceId,
      selectedIds: [...context.selectedCapabilityToolIds],
    },
    context.workspaceCapabilityCatalog,
    context.accessContext === null
      ? null
      : hasWorkspacePermission(context.accessContext, workspaceId, "connections:read"),
  );
  const repositoryCatalogRefresh = useRepositoryCatalogRefresh(workspaceId, context);
  // Hosted here, outside the repository menu, so the menu closing when the
  // authorization popup opens does not unmount GitHub App setup.
  const githubAppConnect = useGitHubAppConnectLauncher(workspaceId);
  const firstPartyMcpToolPolicy = useMemo(
    () => clientFirstPartyMcpToolPolicy(context.clientConfig),
    [context.clientConfig],
  );
  const workspace = context.workspaces.find((candidate) => candidate.id === workspaceId) ?? null;
  const configuredToolDefaults = useMemo(
    () => resolveWorkspaceSessionToolDefaults(workspace?.settings),
    [workspace?.settings],
  );
  const defaultFirstPartyMcpTools = useMemo(
    () =>
      configuredToolDefaults?.firstPartyMcpTools?.filter((tool) =>
        firstPartyMcpToolPolicy.allowed.includes(tool),
      ) ?? firstPartyMcpToolPolicy.default,
    [configuredToolDefaults, firstPartyMcpToolPolicy],
  );
  const defaultSandboxBackend = context.clientConfig.defaultSandboxBackend;
  const firstPartyToolOptions = useMemo(
    () => firstPartySessionToolOptionsFor(firstPartyMcpToolPolicy.allowed),
    [firstPartyMcpToolPolicy],
  );
  const navigate = useNavigate();
  const modelCatalog = useWorkspaceModelCatalog(workspaceId);
  // Read anew: whether a chosen project still exists, and whether it is Only
  // me, decide who can see the chat.
  const channelsQuery = useChannels({ pollIntervalMs: 60_000, freshRead: true });
  const launchChannelId = launch.channelId === "default" ? null : launch.channelId;
  const [selectedChannelId, setSelectedChannelId] = useState<string | null>(
    launchChannelId ?? null,
  );
  const selectedChannelIdRef = useRef(selectedChannelId);
  const setSelectedProjectChannelId = useCallback((channelId: string | null) => {
    selectedChannelIdRef.current = channelId;
    setSelectedChannelId(channelId);
  }, []);
  const [selectionHistory, setSelectionHistory] = useState<NewSessionSelectionHistory>({
    projects: [],
  });
  const [projectProvenancePresent, setProjectProvenancePresent] = useState(
    launchChannelId !== undefined,
  );
  const remoteDraftHydratedRef = useRef(false);
  const previousLaunchChannelIdRef = useRef<string | null | undefined>(launchChannelId);
  const launchProjectIntentRef = useRef(initialNewSessionProjectLaunchIntent(launchChannelId));
  const recentChannelId = selectionHistory.projects[0]?.channelId ?? null;
  const [projectDialogOpen, setProjectDialogOpen] = useState(false);
  const [projectNameDraft, setProjectNameDraft] = useState("");
  const [projectAudienceDraft, setProjectAudienceDraft] = useState<ProjectAudience>("workspace");
  const { resetSessionView } = context;
  const [message, setMessage] = useState("");
  // ?agent= (or an older ?botTemplateId= link) starts this chat with an
  // agent (useComposerAgent, after the draft below): the composer stays as it
  // is, and the chat follows its Instructions and shows its icon.
  const launchAgentId = composerLaunchAgentId(launch);
  const workspaceAgents = useAgents(workspaceId);
  const [creditTopupOpen, setCreditTopupOpen] = useState(false);
  const [recentChatsShown, setRecentChatsShown] = useState(false);
  const [draft, setDraft] = useState<SessionDraft>(() =>
    emptySessionDraft(defaultFirstPartyMcpTools, defaultSandboxBackend),
  );
  const personalWorkspace = isPersonalWorkspace(workspace, context.managedSelfContext);
  const [capabilitiesOpenRequest, setCapabilitiesOpenRequest] = useState<
    { panel: "capabilities"; nonce: number } | undefined
  >(undefined);
  // "+" > Capabilities: the workspace's defaults, or this chat's own choice.
  const agentAvailability = useMemo(
    () => capabilityAvailability(context.clientConfig.agentConfig),
    [context.clientConfig.agentConfig],
  );
  const workspaceAgentDraft = useMemo(
    () =>
      workspaceAgentDefaultsDraft({
        capabilities: resolveWorkspaceAgentDefaults(workspace?.settings)?.capabilities,
        legacyHumanInputOff: workspace?.settings.agentHumanInputEnabled === false,
      }),
    [workspace?.settings],
  );
  const composerAgentCapabilities = {
    customized: draft.agentCapabilities !== undefined,
    draft:
      draft.agentCapabilities !== undefined
        ? draftFromRequest(draft.agentCapabilities)
        : workspaceAgentDraft,
    availability: agentAvailability,
    onCustomizedChange: (customized: boolean) =>
      setDraft((current) => {
        if (!customized) {
          const { agentCapabilities: _dropped, ...rest } = current;
          return rest;
        }
        return {
          ...current,
          agentCapabilities: requestFromDraft(workspaceAgentDraft, agentAvailability),
        };
      }),
    onChange: (next: AgentCapabilityDraft) =>
      setDraft((current) => ({
        ...current,
        agentCapabilities: requestFromDraft(next, agentAvailability),
      })),
  };

  return {
    connectionAccounts,
    repositoryCatalogRefresh,
    githubAppConnect,
    workspace,
    defaultFirstPartyMcpTools,
    defaultSandboxBackend,
    firstPartyToolOptions,
    navigate,
    modelCatalog,
    channelsQuery,
    launchChannelId,
    selectedChannelId,
    selectedChannelIdRef,
    setSelectedProjectChannelId,
    selectionHistory,
    setSelectionHistory,
    projectProvenancePresent,
    setProjectProvenancePresent,
    remoteDraftHydratedRef,
    previousLaunchChannelIdRef,
    launchProjectIntentRef,
    recentChannelId,
    projectDialogOpen,
    setProjectDialogOpen,
    projectNameDraft,
    setProjectNameDraft,
    projectAudienceDraft,
    setProjectAudienceDraft,
    resetSessionView,
    message,
    setMessage,
    launchAgentId,
    workspaceAgents,
    creditTopupOpen,
    setCreditTopupOpen,
    recentChatsShown,
    setRecentChatsShown,
    draft,
    setDraft,
    personalWorkspace,
    capabilitiesOpenRequest,
    setCapabilitiesOpenRequest,
    agentAvailability,
    composerAgentCapabilities,
  };
}

type NewChatContext = ReturnType<typeof useNewChatContext>;

/** Where a new chat runs and which rigs, machines and secrets it may use. */
function useNewChatResources({
  setup,
  workspaceId,
  context,
}: {
  setup: NewChatContext;
  workspaceId: string;
  context: AppContextValue;
}) {
  const {
    workspace,
    defaultSandboxBackend,
    selectedChannelId,
    selectionHistory,
    draft,
    setDraft,
    personalWorkspace,
    agentAvailability,
    composerAgentCapabilities,
  } = setup;

  // The simplified interface has no capability choice: a new chat always gets
  // the workspace's capabilities, so a choice made in the full console is dropped.
  const { simplified: simplifiedInterface } = useSimplifiedInterface();
  const draftHasOwnCapabilities = draft.agentCapabilities !== undefined;
  useEffect(() => {
    if (!simplifiedInterface || !draftHasOwnCapabilities) return;
    setDraft((current) => {
      const { agentCapabilities: _dropped, ...rest } = current;
      return rest;
    });
  }, [simplifiedInterface, draftHasOwnCapabilities, setDraft]);
  // "+" > Secrets: which vaults this chat may use. Shown only while its agent
  // can use secrets (the workspace default or this chat's own capabilities).
  const draftSecretsOn =
    agentAvailability.isAvailable("secrets") &&
    capabilityOn(composerAgentCapabilities.draft.values, "secrets");
  const canListSecrets = hasWorkspacePermission(context.accessContext, workspaceId, "secrets:list");
  const draftVaults = useVaults({
    client: context.client,
    workspaceId,
    enabled: canListSecrets && draftSecretsOn,
  });
  const draftVaultPolicy = draft.vaultPolicy ?? { mode: "all" as const };
  const draftVaultRows = draftVaults.vaults
    ? draftSecretsRows(draftVaults.vaults, draftVaultPolicy)
    : null;
  const fixedResourceCatalogEnabled = draft.compute.kind === "sandbox";
  const canUseRigs = hasWorkspacePermission(context.accessContext, workspaceId, "rigs:use");
  const rigs = useWorkspaceRigs({
    enabled: fixedResourceCatalogEnabled && canUseRigs,
  });
  const [tenancyCapabilities, setTenancyCapabilities] = useState<{
    activated: boolean;
    canCreatePrivate: boolean;
    reason: "available" | "not_activated" | "managed_session_required" | "unavailable";
    defaultVisibility?: "private" | "workspace" | undefined;
  } | null>(null);
  const tenancyCapabilityGeneration = useRef(0);
  // Whether the saved draft has been read (below; it restores the draft's
  // files and who can see the chat). A paste uploads on its own only after
  // that, so the restored files never drop it and it never uploads to a
  // guessed audience.
  const [savedDraftStatus, setSavedDraftStatus] = useState<NewChatSavedDraftStatus>("loading");
  // Who can see the chat is settled once the saved draft is shown in the form,
  // or once the person picks it. A reconnect that keeps edits made while
  // offline takes the saved draft only as a base for saving, not its audience.
  const [audienceSettled, setAudienceSettled] = useState(false);
  // Whether the person picked who can see this new chat. Until they do, it
  // starts with the organization's default.
  const visibilityChosenRef = useRef(false);
  useEffect(() => {
    const generation = ++tenancyCapabilityGeneration.current;
    visibilityChosenRef.current = false;
    setTenancyCapabilities(null);
    void context.client
      .getSessionTenancyCreateCapabilities(workspaceId)
      .then((capabilities) => {
        if (tenancyCapabilityGeneration.current !== generation) return;
        setTenancyCapabilities(capabilities);
        if (!capabilities.canCreatePrivate) {
          setDraft((current) =>
            current.visibility === "private" ? { ...current, visibility: "workspace" } : current,
          );
        } else if (capabilities.defaultVisibility === "private" && !visibilityChosenRef.current) {
          setDraft((current) =>
            current.visibility === "private" ? current : { ...current, visibility: "private" },
          );
        }
      })
      .catch(() => {
        if (tenancyCapabilityGeneration.current !== generation) return;
        setTenancyCapabilities({
          activated: false,
          canCreatePrivate: false,
          reason: "unavailable",
        });
        setDraft((current) =>
          current.visibility === "private" ? { ...current, visibility: "workspace" } : current,
        );
      });
  }, [context.client, personalWorkspace, workspaceId, setDraft]);
  const createVisibility = newSessionCreateVisibility(
    personalWorkspace,
    draft.visibility,
    tenancyCapabilities?.canCreatePrivate === true,
  );
  const canCreatePrivateChat = tenancyCapabilities?.canCreatePrivate === true;
  // A new project can be Only me wherever a new chat can.
  const projectAudienceOffered = hasVisibilityChoice({
    personalWorkspace,
    canCreatePrivate: canCreatePrivateChat,
  });
  const personalOwnerScope = resolvePersonalResourceOwnerScope({
    authMode: context.clientConfig.auth.mode,
    authSession: context.authSession,
    accessSubjectId: context.accessContext.subjectId,
    managedSelfContext: context.managedSelfContext,
    workspace,
  });
  const personalResourcesAvailable =
    personalOwnerScope !== null && (personalWorkspace || tenancyCapabilities?.activated === true);
  const personalResourceEligibilitySettled =
    personalWorkspace || personalOwnerScope === null || tenancyCapabilities !== null;
  // Sandbox Environments configure the managed sandbox; a deployment without
  // one has nothing for them to apply to.
  const noManagedSandbox = defaultSandboxBackend === "none";
  const selectableRigs = noManagedSandbox
    ? []
    : rigs.rigs.filter((rig) => rig.scope !== "user" || personalResourcesAvailable);
  const selectedRig = selectableRigs.find((candidate) => candidate.id === draft.rigId);
  const selectableRigIdsKey = selectableRigs.map((rig) => rig.id).join("\u0000");
  const fixedResourceSelection = reconcileNewSessionFixedResources({
    selectedRigId: draft.rigId,
    selectableRigIds: fixedResourceCatalogEnabled
      ? selectableRigs.map((rig) => rig.id)
      : draft.rigId
        ? [draft.rigId]
        : [],
    rigsSettled:
      !fixedResourceCatalogEnabled ||
      (personalResourceEligibilitySettled && !rigs.loading && rigs.error === null),
  });
  const fixedResourceCatalogError =
    draft.compute.kind === "sandbox" &&
    newSessionFixedResourceCatalogFailed({
      selectedRigId: draft.rigId,
      selectionResolved: fixedResourceSelection.selectionResolved,
      rigCatalogFailed: rigs.error !== null,
    });
  useEffect(() => {
    setDraft((current) => {
      if (current.compute.kind !== "sandbox") return current;
      const reconciled = reconcileNewSessionFixedResources({
        selectedRigId: current.rigId,
        selectableRigIds: selectableRigIdsKey ? selectableRigIdsKey.split("\u0000") : [],
        rigsSettled: personalResourceEligibilitySettled && !rigs.loading && rigs.error === null,
      });
      return reconciled.rigId === current.rigId ? current : { ...current, rigId: reconciled.rigId };
    });
  }, [
    draft.rigId,
    personalResourceEligibilitySettled,
    rigs.error,
    rigs.loading,
    selectableRigIdsKey,
    setDraft,
  ]);
  const [fleetPollMs, setFleetPollMs] = useState<number | undefined>(undefined);
  const fleet = useWorkspaceMachines({ pollIntervalMs: fleetPollMs });
  const machines = fleet.machines.filter((machine) => machine.kind === "selfhosted");
  // Runs on (a setup chip above the message): where the new chat runs and on
  // which environment or folder.
  const runsOnChoices = {
    draft,
    machines,
    rigs: selectableRigs,
    workspaceDefaultRigId: workspace?.defaultRigId ?? null,
    selfhostedPrimary: defaultSandboxBackend === "selfhosted",
    noManagedSandbox,
    // A 404 means Connected Machines are off here, not a failure.
    fleetLoadFailed:
      fleet.error != null &&
      !(fleet.error instanceof OpenGeniApiError && fleet.error.status === 404),
    selectedChannelId,
    selectionHistory,
  };
  const fleetEmpty = machines.length === 0;
  const fleetLoadFailed =
    fleet.error != null && !(fleet.error instanceof OpenGeniApiError && fleet.error.status === 404);
  useEffect(() => {
    if (fleet.loading) return;
    setFleetPollMs(!fleetEmpty || fleetLoadFailed ? MACHINES_COMPOSER_POLL_MS : undefined);
  }, [fleet.loading, fleetEmpty, fleetLoadFailed]);
  const selectedMachineSandboxId =
    draft.compute.kind === "machine" ? draft.compute.sandboxId : null;
  const selectedMachine = selectedMachineSandboxId
    ? (machines.find((machine) => machine.sandboxId === selectedMachineSandboxId) ?? null)
    : null;
  const personalMachineSelected = selectedMachine?.scope === "user";
  const selectedPersonalResourceNames =
    draft.compute.kind === "sandbox"
      ? selectedRig?.scope === "user"
        ? [selectedRig.name]
        : []
      : personalMachineSelected && selectedMachine
        ? [selectedMachine.name]
        : [];
  const personalResourceSelectionKey = personalResourceSelectionIdentityKey({
    rigId: selectedRig?.scope === "user" ? selectedRig.id : null,
    connectedMachineId:
      personalMachineSelected && selectedMachine ? selectedMachine.enrollmentId : null,
  });
  const selectedPersonalResourceCount = personalResourceSelectionKey
    ? personalResourceSelectionKey.split("\u0000").length
    : 0;
  const [personalResourceCatalogRefreshPending, setPersonalResourceCatalogRefreshPending] =
    useState(false);
  const personalResourceCatalogRefreshGeneration = useRef(0);
  const personalResourceAttachment = newSessionPersonalResourceAttachment({
    personalResourceCount: selectedPersonalResourceCount,
    visibility: createVisibility,
  });
  const refreshPersonalResourceCatalogs = useLatestCallback(async (): Promise<void> => {
    const generation = ++personalResourceCatalogRefreshGeneration.current;
    setPersonalResourceCatalogRefreshPending(true);
    try {
      if (canUseRigs) await rigs.refresh();
    } finally {
      if (personalResourceCatalogRefreshGeneration.current === generation) {
        setPersonalResourceCatalogRefreshPending(false);
      }
    }
  });
  const recoverPersonalResourceAttachment = useLatestCallback(
    (error: unknown, attemptedInput: Parameters<typeof isPersonalAttachmentConflict>[1]): void => {
      if (!isPersonalAttachmentConflict(error, attemptedInput)) return;
      void recoverNewSessionPersonalResourceAttachment({
        error,
        attemptedInput,
        refreshCatalogs: refreshPersonalResourceCatalogs,
      });
    },
  );
  const [toolSelectionExplicit, setToolSelectionExplicit] = useState(false);

  return {
    simplifiedInterface,
    draftSecretsOn,
    canListSecrets,
    draftVaults,
    draftVaultPolicy,
    draftVaultRows,
    fixedResourceCatalogEnabled,
    rigs,
    tenancyCapabilities,
    savedDraftStatus,
    setSavedDraftStatus,
    audienceSettled,
    setAudienceSettled,
    visibilityChosenRef,
    createVisibility,
    canCreatePrivateChat,
    projectAudienceOffered,
    personalResourceEligibilitySettled,
    selectableRigs,
    fixedResourceSelection,
    fixedResourceCatalogError,
    fleet,
    machines,
    runsOnChoices,
    selectedMachine,
    personalMachineSelected,
    selectedPersonalResourceNames,
    personalResourceCatalogRefreshPending,
    personalResourceAttachment,
    refreshPersonalResourceCatalogs,
    recoverPersonalResourceAttachment,
    toolSelectionExplicit,
    setToolSelectionExplicit,
  };
}

type NewChatResources = ReturnType<typeof useNewChatResources>;

/** The connectors, project, audience and agent chosen for the new chat. */
function useNewChatChoices({
  setup,
  placement,
  workspaceId,
  context,
}: {
  setup: NewChatContext;
  placement: NewChatResources;
  workspaceId: string;
  context: AppContextValue;
}) {
  const {
    connectionAccounts,
    defaultSandboxBackend,
    channelsQuery,
    launchChannelId,
    selectedChannelId,
    selectedChannelIdRef,
    setSelectedProjectChannelId,
    selectionHistory,
    setProjectProvenancePresent,
    remoteDraftHydratedRef,
    previousLaunchChannelIdRef,
    launchProjectIntentRef,
    recentChannelId,
    setProjectDialogOpen,
    projectNameDraft,
    setProjectNameDraft,
    projectAudienceDraft,
    setProjectAudienceDraft,
    resetSessionView,
    launchAgentId,
    draft,
    setDraft,
  } = setup;
  const {
    tenancyCapabilities,
    savedDraftStatus,
    canCreatePrivateChat,
    projectAudienceOffered,
    toolSelectionExplicit,
    setToolSelectionExplicit,
  } = placement;

  // Whether the person chose the composer's model policy. False follows the
  // server-resolved new-chat default; undefined means an older server that
  // does not report the marker, so none is sent back.
  const [modelProvided, setModelProvided] = useState<boolean | undefined>(undefined);
  const [connectorCustomizing, setConnectorCustomizing] = useState(false);
  const [connectorExclusions, setConnectorExclusions] = useState<string[]>([]);
  const followWorkspaceConnectors = () => {
    connectionAccounts.resetEmptyChoices();
    setConnectorCustomizing(false);
    setToolSelectionExplicit(false);
    setConnectorExclusions([]);
    context.setSelectedCapabilityToolIds(
      defaultConnectorSelection(context.workspaceDefaultToolIds, []),
    );
  };
  const changeConnectorSelection = (selection: SessionToolSelection) => {
    // Choosing accounts is also an explicit connector customization. Apply it
    // in this event, rather than waiting for the header switch to re-render.
    if (!connectorCustomizing) setConnectorCustomizing(true);
    if (
      !toolSelectionExplicit &&
      addsConnectorOutsideDefaults(
        context.selectedCapabilityToolIds,
        selection.mcpServerIds,
        context.workspaceDefaultToolIds,
      )
    ) {
      setToolSelectionExplicit(true);
    } else if (!toolSelectionExplicit) {
      setConnectorExclusions((current) =>
        changedConnectorExclusions(
          current,
          context.selectedCapabilityToolIds,
          selection.mcpServerIds,
        ),
      );
    }
    context.setSelectedCapabilityToolIds(selection.mcpServerIds);
  };
  const [submitting, setSubmitting] = useState(false);
  // The message just sent, shown in the chat layout while the chat is created.
  const [pendingFirstMessage, setPendingFirstMessage] = useState<PendingFirstMessage | null>(null);
  // The new chat's usage limit: local to this composer (never the synced
  // draft or a remembered default), and only offered when the server can
  // enforce it.
  const usageLimitCapability = sessionUsageLimitCapability(context.clientConfig);
  const [usageLimitDraft, setUsageLimitDraft] =
    useState<SessionUsageLimitDraft>(NO_SESSION_USAGE_LIMIT);
  const [usageLimitSendBlocked, setUsageLimitSendBlocked] = useState(false);
  // The API refused to start this chat because no credit pays for its model.
  const [createCreditRefusal, setCreateCreditRefusal] = useState<CreditRefusalRecord<{
    workspaceId: string;
  }> | null>(null);
  const [createFailure, setCreateFailure] = useState<NewSessionCreateFailure | null>(null);
  const [createdSessionAuthority, setCreatedSessionAuthority] =
    useState<CreatedSessionRouteAuthority | null>(null);
  const composerRegionRef = useRef<HTMLDivElement | null>(null);
  // 0 = no explicit request (mount uses ConsoleComposer autoFocus). >0 = same-route
  // new-session / shortcut asked us to put the caret back in the create composer.
  const [createComposerFocusGen, setCreateComposerFocusGen] = useState(0);
  const selectProject = useLatestCallback((channelId: string | null, explicit = true) => {
    const previousChannelId = selectedChannelIdRef.current;
    if (explicit) setProjectProvenancePresent(true);
    setSelectedProjectChannelId(channelId);
    setDraft((current) => {
      const selection = newSessionProjectSelection(
        selectionHistory,
        channelId,
        { channelId: previousChannelId, compute: current.compute },
        defaultSandboxBackend,
      );
      return selection.compute === current.compute
        ? current
        : { ...current, compute: selection.compute };
    });
  });
  const setExplicitComputeDraft = useLatestCallback((nextDraft: SessionDraft) => {
    setProjectProvenancePresent(true);
    setDraft(
      nextDraft.compute.kind === "sandbox" &&
        !nextDraft.compute.backend &&
        defaultSandboxBackend !== "selfhosted"
        ? {
            ...nextDraft,
            compute: {
              ...nextDraft.compute,
              backend: defaultSandboxBackend ?? "",
            },
          }
        : nextDraft,
    );
  });

  useEffect(() => {
    resetSessionView();
  }, [resetSessionView, workspaceId]);

  // Folder-launch links preselect their exact destination, including Default,
  // while the ordinary New session entry starts in Recents. Commit this intent
  // before pending draft continuations can run; keeping it in an effect also
  // preserves render purity and the useEffect server fallback preserves SSR.
  useCommitSynchronousEffect(() => {
    const previousLaunchChannelId = previousLaunchChannelIdRef.current;
    previousLaunchChannelIdRef.current = launchChannelId;
    launchProjectIntentRef.current = nextNewSessionProjectLaunchIntent(
      launchProjectIntentRef.current,
      previousLaunchChannelId,
      launchChannelId,
    );
    const channelId = resolveAmbientNewSessionProjectChannelId({
      launchChannelId,
      previousLaunchChannelId,
      recentChannelId,
      remoteDraftHydrated: remoteDraftHydratedRef.current,
    });
    if (channelId === undefined) return;
    if (launchChannelId === undefined && previousLaunchChannelId !== undefined) {
      setProjectProvenancePresent(false);
    }
    selectProject(channelId, launchChannelId !== undefined);
  }, [launchChannelId, recentChannelId, selectProject]);

  useDeselectMissingProject({
    selectedProjectId: selectedChannelId,
    listed: channelsQuery.listed,
    projects: channelsQuery.channels,
    deselectProject: () => selectProject(null, false),
  });
  const createProject = useCallback(async () => {
    const name = projectNameDraft.trim();
    if (!name) return;
    const project = await channelsQuery.create({
      name,
      ...(projectAudienceOffered ? { visibility: projectAudienceDraft } : {}),
    });
    if (!project) {
      toast.error("Couldn't create the project. The name may already be in use.");
      return;
    }
    selectProject(project.id);
    setProjectDialogOpen(false);
    setProjectNameDraft("");
    setProjectAudienceDraft("workspace");
  }, [
    channelsQuery,
    projectAudienceDraft,
    projectAudienceOffered,
    projectNameDraft,
    selectProject,
    setProjectDialogOpen,
    setProjectNameDraft,
    setProjectAudienceDraft,
  ]);

  // An Only me project holds only Only me chats, so choosing one makes the new
  // chat Only me. Where Only me is off, its Only me projects take no new chats.
  const selectedProject = channelsQuery.channels.find(
    (channel) => channel.id === selectedChannelId,
  );
  const selectedProjectOnlyMe = selectedProject?.visibility === "private";

  const setDraftVisibility = useCallback(
    (visibility: "private" | "workspace") =>
      setDraft((current) =>
        current.visibility === visibility ? current : { ...current, visibility },
      ),
    [setDraft],
  );
  useOnlyMeProjectAudience({
    projectOnlyMe: selectedProjectOnlyMe,
    capabilitiesKnown: tenancyCapabilities !== null,
    canCreatePrivate: canCreatePrivateChat,
    visibility: draft.visibility,
    setVisibility: setDraftVisibility,
    deselectProject: () => selectProject(null, false),
  });
  const composerAgent = useComposerAgent({
    workspaceId,
    agentId: launchAgentId,
    canCreatePrivateChat: tenancyCapabilities === null ? null : canCreatePrivateChat,
    visibility: draft.visibility,
    setVisibility: setDraftVisibility,
    keepOnlyMe: selectedProjectOnlyMe,
  });
  // An Only me agent or project makes the chat Only me once it has loaded,
  // so pastes wait for the chosen agent and project too.
  const pasteUploadsReady = newChatPasteUploadsGate(
    tenancyCapabilities,
    savedDraftStatus,
    newChatAgentAudience({
      agentChosen: Boolean(launchAgentId),
      loading: composerAgent.loading,
      failed: composerAgent.blocker !== null,
      onlyMe: composerAgent.onlyMe,
      visibility: draft.visibility,
    }),
    newChatProjectAudience({
      projectChosen: selectedChannelId !== null,
      found: selectedProject !== undefined,
      listed: channelsQuery.listed,
      failed: channelsQuery.error !== null,
      onlyMe: selectedProjectOnlyMe,
      visibility: draft.visibility,
    }),
  );

  return {
    modelProvided,
    setModelProvided,
    connectorCustomizing,
    setConnectorCustomizing,
    connectorExclusions,
    setConnectorExclusions,
    followWorkspaceConnectors,
    changeConnectorSelection,
    submitting,
    setSubmitting,
    pendingFirstMessage,
    setPendingFirstMessage,
    usageLimitCapability,
    usageLimitDraft,
    setUsageLimitDraft,
    usageLimitSendBlocked,
    setUsageLimitSendBlocked,
    createCreditRefusal,
    setCreateCreditRefusal,
    createFailure,
    setCreateFailure,
    createdSessionAuthority,
    setCreatedSessionAuthority,
    composerRegionRef,
    createComposerFocusGen,
    setCreateComposerFocusGen,
    selectProject,
    setExplicitComputeDraft,
    createProject,
    selectedProjectOnlyMe,
    composerAgent,
    pasteUploadsReady,
  };
}

type NewChatChoices = ReturnType<typeof useNewChatChoices>;

/** Keeping the unsent message and choices, here and on the person's other devices. */
function useNewChatDraft({
  setup,
  placement,
  choices,
  workspaceId,
  uiEvents,
  context,
}: {
  setup: NewChatContext;
  placement: NewChatResources;
  choices: NewChatChoices;
  workspaceId: string;
  uiEvents: EventTarget;
  context: AppContextValue;
}) {
  const {
    workspace,
    defaultFirstPartyMcpTools,
    defaultSandboxBackend,
    selectedChannelId,
    setSelectedProjectChannelId,
    setSelectionHistory,
    projectProvenancePresent,
    setProjectProvenancePresent,
    remoteDraftHydratedRef,
    launchProjectIntentRef,
    recentChannelId,
    message,
    setMessage,
    draft,
    setDraft,
  } = setup;
  const {
    tenancyCapabilities,
    setSavedDraftStatus,
    audienceSettled,
    setAudienceSettled,
    createVisibility,
    fleet,
    selectedMachine,
    toolSelectionExplicit,
    setToolSelectionExplicit,
  } = placement;
  const {
    modelProvided,
    setModelProvided,
    connectorCustomizing,
    setConnectorCustomizing,
    connectorExclusions,
    setConnectorExclusions,
    submitting,
    setCreateComposerFocusGen,
    selectProject,
    composerAgent,
    pasteUploadsReady,
  } = choices;

  const attachments = useDraftAttachments(
    workspaceId,
    draft.visibility === "private" ? "personal" : "workspace",
    pasteUploadsReady,
  );
  // A long paste becomes a file only once who can see the new chat is
  // settled, so an Only me chat's paste is never stored for the whole
  // workspace. Until then it stays text in the box.
  const composerAttachments = usePasteChips(attachments, pasteUploadsReady === true);
  const newSessionAgent = composerAgent.agent
    ? { id: composerAgent.agent.id, avatar: agentAvatar(composerAgent.agent) }
    : undefined;

  useEffect(() => {
    const onRequest = (event: Event) => {
      const requestedChannelId = (event as CustomEvent<CreateComposerFocusIntent>).detail
        ?.channelId;
      launchProjectIntentRef.current = nextFocusedNewSessionProjectLaunchIntent(
        launchProjectIntentRef.current,
        requestedChannelId,
      );
      if (requestedChannelId !== undefined) {
        selectProject(requestedChannelId);
      } else if (remoteDraftHydratedRef.current) {
        setProjectProvenancePresent(false);
        selectProject(recentChannelId, false);
      }
      setCreateComposerFocusGen((current) => current + 1);
    };
    uiEvents.addEventListener(FOCUS_CREATE_COMPOSER_EVENT, onRequest);
    return () => uiEvents.removeEventListener(FOCUS_CREATE_COMPOSER_EVENT, onRequest);
  }, [
    recentChannelId,
    selectProject,
    uiEvents,
    launchProjectIntentRef,
    remoteDraftHydratedRef,
    setProjectProvenancePresent,
    setCreateComposerFocusGen,
  ]);

  const computeReady =
    isSessionDraftComputeReady(draft) &&
    (draft.compute.kind !== "machine" ||
      (!fleet.loading &&
        selectedMachine !== null &&
        isMachineComputeSelectable(selectedMachine.state)));
  const persistedToolPolicy = useMemo(
    () =>
      fitToolPolicyToAgentCapabilities(
        newSessionDraftToolPolicy({
          selectedMcpServerIds: context.selectedCapabilityToolIds,
          workspaceDefaultMcpServerIds: context.workspaceDefaultToolIds,
          catalogReady: context.workspaceMcpCatalogReady,
          customizing: connectorCustomizing,
          explicit: toolSelectionExplicit,
          ...(!toolSelectionExplicit ? { excludedMcpServerIds: connectorExclusions } : {}),
        }),
        draft.agentCapabilities,
      ),
    [
      context.selectedCapabilityToolIds,
      context.workspaceMcpCatalogReady,
      context.workspaceDefaultToolIds,
      toolSelectionExplicit,
      connectorCustomizing,
      connectorExclusions,
      draft.agentCapabilities,
    ],
  );
  const persistedValue = useMemo(
    () => ({
      text: message,
      resources: [
        ...(draft.compute.kind === "machine" ? [] : context.currentResources),
        ...attachments.readyResources,
      ],
      tools: persistedToolPolicy.tools,
      toolsProvided: persistedToolPolicy.toolsProvided,
      model: context.model,
      reasoningEffort: context.reasoningEffort,
      latencyMode: context.latencyMode,
      ...(modelProvided !== undefined ? { modelProvided } : {}),
      ...(projectProvenancePresent ? { selectedProjectChannelId: selectedChannelId } : {}),
      options: {
        ...newSessionDraftOptionsFromSessionDraft(
          draft,
          defaultFirstPartyMcpTools,
          createVisibility,
        ),
        ...(persistedToolPolicy.excludedMcpServerIds !== undefined
          ? { excludedMcpServerIds: persistedToolPolicy.excludedMcpServerIds }
          : {}),
      },
    }),
    [
      attachments.readyResources,
      context.model,
      context.latencyMode,
      context.reasoningEffort,
      context.currentResources,
      draft,
      defaultFirstPartyMcpTools,
      message,
      modelProvided,
      createVisibility,
      persistedToolPolicy,
      projectProvenancePresent,
      selectedChannelId,
    ],
  );
  useEffect(() => {
    if (
      context.selectedPersonalGitHubRepoIds.size > 0 &&
      !context.personalGitHubAuthority &&
      context.personalGitHubCatalogReady
    ) {
      void context.ensurePersonalGitHubAuthority(workspaceId);
    }
  }, [
    context,
    context.ensurePersonalGitHubAuthority,
    context.personalGitHubAuthority,
    context.personalGitHubCatalogReady,
    context.selectedPersonalGitHubRepoIds.size,
    workspaceId,
  ]);
  const hydrateResources = useLatestCallback((resources: NewSessionDraftEditable["resources"]) =>
    rehydrateRepositoryResources(resources, context.githubRepos, {
      catalogReady: context.githubCatalogReady,
      personalRepositories: context.personalGitHubRepositories,
      personalCatalogReady: context.personalGitHubCatalogReady,
    }),
  );
  const setModel = context.setModel;
  const setReasoningEffort = context.setReasoningEffort;
  const setLatencyMode = context.setLatencyMode;
  const setSelectedCapabilityToolIds = context.setSelectedCapabilityToolIds;
  const setManualRepos = context.setManualRepos;
  const setSelectedRepoIds = context.setSelectedRepoIds;
  const setSelectedRepoRefs = context.setSelectedRepoRefs;
  const setSelectedPersonalGitHubRepoIds = context.setSelectedPersonalGitHubRepoIds;
  const setSelectedPersonalGitHubRepoRefs = context.setSelectedPersonalGitHubRepoRefs;
  const githubRepos = context.githubRepos;
  const workspaceDefaultToolIdsForHydration = context.workspaceDefaultToolIds;
  const applyRemoteDraft = useCallback(
    (
      remote: NewSessionDraftEditable,
      history: NewSessionSelectionHistory,
      memberTarget: NewSessionDraft["memberDefaultExecutionTarget"] | null,
    ) => {
      setMessage(remote.text);
      const restored = sessionDraftFromNewSessionDraftOptions(
        remote.options,
        defaultFirstPartyMcpTools,
        defaultSandboxBackend,
      );
      const projectSelection = resolveHydratedNewSessionProjectSelection({
        launchIntent: launchProjectIntentRef.current,
        remote,
        history,
        restoredCompute: restored.compute,
        defaultSandboxBackend,
      });
      // Fence the ambient Recents effect before installing history. That state
      // update changes recentChannelId, but must not replace this hydrated
      // explicit/persisted selection (or the legacy fallback resolved above).
      remoteDraftHydratedRef.current = true;
      setSelectionHistory(history);
      setProjectProvenancePresent(
        hydratedNewSessionProjectProvenancePresent(launchProjectIntentRef.current, remote),
      );
      setSelectedProjectChannelId(projectSelection.channelId);
      const compute = initialWorkspaceMachineCompute({
        settings: workspace?.settings,
        memberTarget,
        options: remote.options,
        fallback: projectSelection.compute,
        backend: defaultSandboxBackend,
      });
      setDraft((current) => ({
        ...restored,
        visibility: newChatVisibilityFromDraft(remote.options.visibility, current.visibility),
        compute,
      }));
      setAudienceSettled(true);
      setModel(remote.model);
      setReasoningEffort(remote.reasoningEffort);
      setLatencyMode(remote.latencyMode);
      setModelProvided(remote.modelProvided);
      const customize = newSessionConnectorCustomizeState({
        toolsProvided: remote.toolsProvided,
        tools: remote.tools,
        excludedMcpServerIds: remote.options.excludedMcpServerIds,
      });
      setConnectorCustomizing(customize.customizing);
      setToolSelectionExplicit(customize.explicit);
      setConnectorExclusions(remote.options.excludedMcpServerIds ?? []);
      const selected = new Set(
        customize.explicit
          ? remote.tools.map((tool) => tool.id)
          : defaultConnectorSelection(
              workspaceDefaultToolIdsForHydration,
              customize.customizing ? (remote.options.excludedMcpServerIds ?? []) : [],
            ),
      );
      setSelectedCapabilityToolIds(selectableSessionMcpServerIds(selected));
      const repositorySelection = repositorySelectionFromResources(remote.resources, githubRepos);
      setManualRepos(repositorySelection.manualRepos);
      setSelectedRepoIds(repositorySelection.selectedRepoIds);
      setSelectedRepoRefs(repositorySelection.selectedRepoRefs);
      setSelectedPersonalGitHubRepoIds(repositorySelection.selectedPersonalRepoIds);
      setSelectedPersonalGitHubRepoRefs(repositorySelection.selectedPersonalRepoRefs);
    },
    [
      setManualRepos,
      setModel,
      setLatencyMode,
      setReasoningEffort,
      setSelectedCapabilityToolIds,
      setSelectedRepoIds,
      setSelectedRepoRefs,
      setSelectedPersonalGitHubRepoIds,
      setSelectedPersonalGitHubRepoRefs,
      githubRepos,
      defaultFirstPartyMcpTools,
      defaultSandboxBackend,
      setSelectedProjectChannelId,
      workspaceDefaultToolIdsForHydration,
      workspace?.settings,
      setMessage,
      launchProjectIntentRef,
      remoteDraftHydratedRef,
      setSelectionHistory,
      setProjectProvenancePresent,
      setDraft,
      setAudienceSettled,
      setModelProvided,
      setConnectorCustomizing,
      setToolSelectionExplicit,
      setConnectorExclusions,
    ],
  );
  const newSessionDraft = useNewSessionDraft({
    workspaceId,
    client: context.client,
    value: persistedValue,
    onApplyRemote: applyRemoteDraft,
    restoreReadyFiles: attachments.restoreReadyFiles,
    hydrateResources,
    suspendAutosave: submitting,
    // Establish the passive baseline only after effective visibility settles.
    // Otherwise a late Personal-workspace capability response turns hydration
    // into an autosave, racing navigation and sibling drafts without a user edit.
    // Failed capability reads settle to the existing unavailable fallback too.
    // GitHub remains optional and must not keep the composer unsendable.
    resourceHydrationReady: context.workspaceMcpCatalogReady && tenancyCapabilities !== null,
  });
  const savedDraftFailed = newSessionDraft.error !== null;
  useEffect(
    () =>
      setSavedDraftStatus((previous) =>
        newChatSavedDraftStatus(previous, {
          loading: newSessionDraft.loading,
          read: audienceSettled,
          failed: savedDraftFailed,
        }),
      ),
    [newSessionDraft.loading, audienceSettled, savedDraftFailed, setSavedDraftStatus],
  );
  useEffect(() => {
    if (newSessionDraft.loading || !context.workspaceMcpCatalogReady || toolSelectionExplicit)
      return;
    const next = defaultConnectorSelection(
      context.workspaceDefaultToolIds,
      connectorCustomizing ? connectorExclusions : [],
    );
    setSelectedCapabilityToolIds((current) =>
      current.size === next.size && [...next].every((id) => current.has(id)) ? current : next,
    );
  }, [
    newSessionDraft.loading,
    context.workspaceMcpCatalogReady,
    context.workspaceDefaultToolIds,
    setSelectedCapabilityToolIds,
    connectorCustomizing,
    connectorExclusions,
    toolSelectionExplicit,
  ]);

  return {
    attachments,
    composerAttachments,
    newSessionAgent,
    computeReady,
    persistedToolPolicy,
    persistedValue,
    setModel,
    setReasoningEffort,
    setLatencyMode,
    newSessionDraft,
  };
}

type NewChatDraft = ReturnType<typeof useNewChatDraft>;

/** Whether the chat can start, and what to say when it cannot. */
function useNewChatReadiness({
  setup,
  placement,
  choices,
  draftState,
  workspaceId,
  context,
  showPurchasePrompts,
}: {
  setup: NewChatContext;
  placement: NewChatResources;
  choices: NewChatChoices;
  draftState: NewChatDraft;
  workspaceId: string;
  context: AppContextValue;
  showPurchasePrompts: boolean;
}) {
  const { connectionAccounts, workspace, modelCatalog, message, draft, personalWorkspace } = setup;
  const {
    fixedResourceCatalogEnabled,
    rigs,
    tenancyCapabilities,
    personalResourceEligibilitySettled,
    fixedResourceSelection,
    fleet,
    personalResourceCatalogRefreshPending,
  } = placement;
  const {
    modelProvided,
    setModelProvided,
    submitting,
    createCreditRefusal,
    setCreateCreditRefusal,
    createFailure,
    setCreateFailure,
    createdSessionAuthority,
    composerRegionRef,
    createComposerFocusGen,
    composerAgent,
  } = choices;
  const {
    attachments,
    computeReady,
    setModel,
    setReasoningEffort,
    setLatencyMode,
    newSessionDraft,
  } = draftState;

  const busy = context.busy || submitting;
  const privateCreateUnavailable =
    (personalWorkspace && tenancyCapabilities === null) ||
    (!personalWorkspace &&
      draft.visibility === "private" &&
      tenancyCapabilities?.canCreatePrivate !== true);
  const selectedPolicyRow = findPickerRow(modelCatalog.rows, context.model);
  // Own subscriptions the organization's plan doesn't include: the chosen
  // model says so before Send, and anyone with one connected hears it once.
  const ownSubscriptionHeadsUp = useDismissedNotice(
    `ownSubscriptionPlan.${workspace?.accountId ?? "unknown"}`,
  );
  const ownSubscriptionNotice = ownSubscriptionPlanNotice({
    selected: selectedPolicyRow?.catalog,
    models: modelCatalog.models,
    headsUpDismissed: ownSubscriptionHeadsUp.dismissed || !workspace?.accountId,
  });
  const ownSubscriptionNoticeView = ownSubscriptionNotice ? (
    <div className="mt-6">
      <OwnSubscriptionPlanNotice
        plan={ownSubscriptionNotice.plan}
        workspaceId={workspaceId}
        canUpgrade={hasAccountPermission(
          context.accessContext,
          workspace?.accountId ?? "",
          "billing:manage",
        )}
        {...(ownSubscriptionNotice.dismissible
          ? { onDismiss: ownSubscriptionHeadsUp.dismiss }
          : {})}
      />
    </div>
  ) : null;
  // The signup answer picks the starters, and with them the heading and placeholder.
  const starterSet = signupStarterSet(
    context.authSession?.user.email,
    workspace?.accountId,
    context.managedSelfContext?.memberships.find(
      (membership) => membership.organizationId === workspace?.accountId,
    )?.signupUseCase,
  );
  const wording = NEW_CHAT_WORDING;
  // A refused start names its model until the next start or a dismissal; before
  // any Send, an uncovered model with free credit left for others does the same.
  const refusedCreate =
    createCreditRefusal?.workspaceId === workspaceId ? createCreditRefusal : null;
  const creditCoverageOptions = {
    selectedModel: context.model,
    preferredModel: modelCatalog.defaultSelection?.model,
  };
  const creditGap = refusedCreate
    ? creditRefusalGap(modelCatalog.rows, refusedCreate.model, creditCoverageOptions)
    : freeCreditGap(modelCatalog.rows, context.model, creditCoverageOptions);
  const noteCreditRefusal = (error: Error, request: { model?: string | undefined }): boolean => {
    const refusal = creditRefusalRecord(error, { workspaceId }, request.model ?? context.model);
    if (!refusal) return false;
    setCreateCreditRefusal(refusal);
    // Re-read funding so the notice and picker name what the credit covers now.
    void modelCatalog.refresh();
    return true;
  };
  // What this Send carries; a refused start stays visible until it changes.
  const sendSignature = newSessionSendSignature({
    text: message,
    model: context.model,
    reasoningEffort: context.reasoningEffort,
    latencyMode: context.latencyMode,
  });
  const createFailureMessage = visibleNewSessionCreateFailure(createFailure, {
    workspaceId,
    signature: sendSignature,
  });
  const currentSendSignature = useLatestCallback(() => sendSignature);
  // Any other refused start is shown under the composer instead of a toast:
  // the chat was never created, so nothing else would say why.
  const noteCreateFailure = (error: Error, sentSignature: string): boolean => {
    // A payment refusal keeps its own dialog.
    if (isPaymentRequiredError(error)) return false;
    const failure = newSessionCreateFailureRecord({
      workspaceId,
      sent: sentSignature,
      current: currentSendSignature(),
      message: composerSubmissionErrorMessage(t, error, true, showPurchasePrompts),
    });
    if (!failure) return false;
    setCreateFailure(failure);
    return true;
  };
  const chooseCoveredModel = (id: string) => {
    const row = findPickerRow(modelCatalog.rows, id);
    const choice = row
      ? coveredModelChoice(row, context.reasoningEffort, context.latencyMode)
      : null;
    if (!choice) return;
    setModelProvided(true);
    context.setModel(choice.model);
    context.setReasoningEffort(choice.effort);
    if (choice.latencyMode !== null) context.setLatencyMode(choice.latencyMode);
  };
  const newSessionPolicyValid = pickerPolicyRunnable(
    selectedPolicyRow,
    context.reasoningEffort,
    context.latencyMode,
  );
  const noRunnableModel =
    !modelCatalog.loading &&
    modelCatalog.rows.length > 0 &&
    !modelCatalog.rows.some((row) => row.selectable);
  const newSessionPolicyError =
    !modelCatalog.loading &&
    !newSessionPolicyValid &&
    !noRunnableModel &&
    selectedPolicyRow?.selectable
      ? "Choose a supported model, reasoning level, and speed."
      : null;
  // The server-resolved default comes first (saved workspace default, then a
  // connected subscription, then credits, then the deployment default); the
  // client ranking only covers a default that is itself unavailable.
  const pendingFallbackModel = useMemo(() => {
    if (modelCatalog.loading || newSessionDraft.loading) return null;
    if (findPickerRow(modelCatalog.rows, context.model)?.selectable) return null;
    const next = composerFallbackModel({
      selectedModel: context.model,
      models: modelCatalog.models,
      rows: modelCatalog.rows,
      defaultSelection: modelCatalog.defaultSelection,
    });
    return next && next.id !== context.model ? next : null;
  }, [
    context.model,
    modelCatalog.defaultSelection,
    modelCatalog.loading,
    modelCatalog.models,
    modelCatalog.rows,
    newSessionDraft.loading,
  ]);
  useEffect(() => {
    const next = pendingFallbackModel;
    if (!next) return;
    setModel(next.id);
    setReasoningEffort(next.effort);
    // The replacement keeps the speed only where it runs it (a Free ChatGPT
    // plan's GPT-6 Luna has no Ultrafast), so the swap never leaves a choice
    // that cannot send.
    const row = findPickerRow(modelCatalog.rows, next.id);
    const fitted = row ? coveredModelChoice(row, next.effort, context.latencyMode) : null;
    if (fitted?.latencyMode) setLatencyMode(fitted.latencyMode);
    // An automatic replacement is not the person's choice.
    setModelProvided((current) => (current === undefined ? current : false));
  }, [
    context.latencyMode,
    modelCatalog.rows,
    pendingFallbackModel,
    setLatencyMode,
    setModel,
    setReasoningEffort,
    setModelProvided,
  ]);
  // A chat started with an agent that has its own model or reasoning level
  // shows them until the person chooses another; leaving the agent returns
  // to the workspace default (see composerAgentModelStep).
  const agentModelAppliedRef = useRef(false);
  const composerAgentOwnModel = composerAgent.agent?.model ?? null;
  const composerAgentOwnEffort = composerAgent.agent?.reasoningEffort ?? null;
  useEffect(() => {
    if (modelCatalog.loading || newSessionDraft.loading) return;
    const step = composerAgentModelStep({
      agent:
        composerAgentOwnModel || composerAgentOwnEffort
          ? { model: composerAgentOwnModel, reasoningEffort: composerAgentOwnEffort }
          : null,
      agentLoading: composerAgent.loading,
      modelProvided,
      rows: modelCatalog.rows,
      current: { model: context.model, effort: context.reasoningEffort },
      defaultSelection: modelCatalog.defaultSelection,
      applied: agentModelAppliedRef.current,
    });
    agentModelAppliedRef.current = step.applied;
    if (!step.set) return;
    setModel(step.set.row.id);
    setReasoningEffort(step.set.effort);
    // Keep the speed only where the model runs it, as any other swap does.
    const fitted = coveredModelChoice(step.set.row, step.set.effort, context.latencyMode);
    if (fitted?.latencyMode) setLatencyMode(fitted.latencyMode);
  }, [
    composerAgent.loading,
    composerAgentOwnEffort,
    composerAgentOwnModel,
    context.latencyMode,
    context.model,
    context.reasoningEffort,
    modelCatalog.defaultSelection,
    modelCatalog.loading,
    modelCatalog.rows,
    modelProvided,
    newSessionDraft.loading,
    setLatencyMode,
    setModel,
    setReasoningEffort,
  ]);
  const codexConnected = modelCatalog.models.some(
    (candidate) =>
      candidate.provider === "codex-subscription" &&
      candidate.credentialReadiness.status === "ready",
  );
  // Send's one guard: its enabled state, the early-Send hold, the guard Send
  // runs and the visible line below the composer all read it.
  const sendState: NewSessionSendState = {
    created: createdSessionAuthority !== null,
    draftLoading: newSessionDraft.loading,
    catalogLoading: modelCatalog.loading,
    catalogFailed: Boolean(modelCatalog.error),
    replacingModel: pendingFallbackModel !== null,
    policyValid: newSessionPolicyValid,
    anyModelSelectable: modelCatalog.rows.some((row) => row.selectable),
    selectedModelNotConnected: Boolean(
      selectedPolicyRow &&
      selectedPolicyRow.billingClass !== "opengeni_credits" &&
      selectedPolicyRow.catalog.credentialReadiness.status !== "ready",
    ),
    selectedModelSelectable: selectedPolicyRow?.selectable === true,
    // Null capabilities only mean the request is still in flight.
    privateSessionLoading:
      tenancyCapabilities === null && (personalWorkspace || draft.visibility === "private"),
    privateSessionUnavailable: privateCreateUnavailable,
    toolsLoading: !context.workspaceMcpCatalogReady || personalResourceCatalogRefreshPending,
    accountsLoading: connectionAccounts.loading,
    accountsFailed: connectionAccounts.error !== null,
    accountChoice: connectionAccounts.requiresAccountChoice,
    resourcesLoading:
      fixedResourceCatalogEnabled && (rigs.loading || !personalResourceEligibilitySettled),
    resourcesResolved: fixedResourceSelection.selectionResolved,
    uploadPending: attachments.hasUnresolved,
    computeLoading: draft.compute.kind === "machine" && fleet.loading,
    computeReady,
    // A chosen agent that hasn't loaded, or can't start a chat here, never
    // becomes an ordinary chat.
    agentLoading: composerAgent.loading,
    agentBlocked: composerAgent.blocker !== null,
  };
  const sendBlocker = getNewSessionSendBlocker(sendState);
  // Voice skips the connected-tool accounts; its control and URL launch read
  // the same guard so a voice start can't be dropped silently either.
  const voiceSendBlocker = getNewSessionSendBlocker({ ...sendState, voice: true });
  const startBlocker = newSessionStartBlockerReason(sendBlocker);
  useEffect(() => {
    const record = () => {
      if (startBlocker)
        captureAnalyticsEvent("session_start_blocker_viewed", {
          workspace_id: workspaceId,
          reason: startBlocker,
        });
    };
    record();
    window.addEventListener(ANALYTICS_COLLECTION_ENABLED_EVENT, record);
    return () => window.removeEventListener(ANALYTICS_COLLECTION_ENABLED_EVENT, record);
  }, [startBlocker, workspaceId]);
  // Shared with the bar start control and the mobile “+ → Voice model” panel.
  const voiceSelection = useRealtimeModelSelection({
    client: context.client,
    workspaceId,
    codexConnected,
  });

  useEffect(() => {
    if (createComposerFocusGen === 0 || newSessionDraft.loading) return;
    const textarea = composerRegionRef.current?.querySelector("textarea");
    if (!textarea || textarea.disabled) return;
    textarea.focus();
  }, [createComposerFocusGen, newSessionDraft.loading, composerRegionRef]);

  return {
    busy,
    selectedPolicyRow,
    ownSubscriptionNotice,
    ownSubscriptionNoticeView,
    starterSet,
    wording,
    refusedCreate,
    creditGap,
    noteCreditRefusal,
    createFailureMessage,
    noteCreateFailure,
    chooseCoveredModel,
    newSessionPolicyValid,
    newSessionPolicyError,
    codexConnected,
    sendState,
    sendBlocker,
    voiceSendBlocker,
    startBlocker,
    voiceSelection,
  };
}

type NewChatReadiness = ReturnType<typeof useNewChatReadiness>;

/** Creating the chat and sending its first message. */
function useNewChatSubmit({
  setup,
  placement,
  choices,
  draftState,
  readiness,
  workspaceId,
  launch,
  context,
  api,
  page,
  showPurchasePrompts,
}: {
  setup: NewChatContext;
  placement: NewChatResources;
  choices: NewChatChoices;
  draftState: NewChatDraft;
  readiness: NewChatReadiness;
  workspaceId: string;
  launch: ComposerLaunchSearch;
  context: AppContextValue;
  api: Readonly<{
    apiBaseUrl: string;
    request: <T>(path: string, init?: RequestInit | undefined) => Promise<T>;
    requestResponse: (path: string, init?: RequestInit | undefined) => Promise<Response>;
    voiceRealtimeClient: <
      C extends { beginSessionRealtime: (...args: never[]) => Promise<unknown> },
    >(
      client: C,
      sessionHref: () => string,
    ) => C;
  }>;
  page: Readonly<{
    href: () => string;
    origin: () => string;
    readQuery: () => URLSearchParams;
    replaceQuery: (
      query: URLSearchParams,
      options?: { keepHistoryState?: boolean } | undefined,
    ) => void;
    assign: (url: string, options?: { replace?: boolean } | undefined) => void;
    opensBeside: boolean;
    open: (url: string) => void;
    openTab: () => Window | null;
  }>;
  showPurchasePrompts: boolean;
}) {
  const {
    connectionAccounts,
    defaultFirstPartyMcpTools,
    defaultSandboxBackend,
    navigate,
    selectedChannelId,
    message,
    setMessage,
    draft,
    setDraft,
    personalWorkspace,
  } = setup;
  const {
    tenancyCapabilities,
    visibilityChosenRef,
    personalMachineSelected,
    personalResourceAttachment,
    recoverPersonalResourceAttachment,
  } = placement;
  const {
    setConnectorExclusions,
    setSubmitting,
    setPendingFirstMessage,
    usageLimitCapability,
    usageLimitDraft,
    setUsageLimitDraft,
    setUsageLimitSendBlocked,
    setCreateCreditRefusal,
    setCreateFailure,
    createdSessionAuthority,
    setCreatedSessionAuthority,
  } = choices;
  const { attachments, newSessionAgent, persistedToolPolicy, persistedValue, newSessionDraft } =
    draftState;
  const { busy, noteCreditRefusal, noteCreateFailure, sendState, startBlocker, voiceSelection } =
    readiness;

  const submitNewSession = useLatestCallback(
    async (
      realtimeModel: SessionRealtimeModel | null,
      policy?: Pick<ComposerLaunchSearch, "model" | "effort" | "latency">,
    ): Promise<boolean> => {
      if (startBlocker)
        captureAnalyticsEvent("session_start_blocked", {
          workspace_id: workspaceId,
          reason: startBlocker,
        });
      const hasTypedText = message.trim().length > 0;
      const text = hasTypedText
        ? message
        : attachments.readyResources.length > 0
          ? FILE_ONLY_MESSAGE_TEXT(t)
          : "";
      // The same guard as Send's enabled state and the visible line, so a
      // Send that runs here was shown as available and a refusal is explained.
      if (busy || getNewSessionSendBlocker({ ...sendState, voice: realtimeModel !== null }))
        return false;
      if (createdSessionAuthority === null) {
        const unavailable = unavailableSessionMcpServerIds(
          context.selectedCapabilityToolIds,
          context.toolMcpServers,
          context.workspaceMcpCatalogLoadedSuccessfully,
        );
        if (unavailable.length > 0) {
          const removed = new Set(unavailable);
          context.setSelectedCapabilityToolIds(
            (current) => new Set([...current].filter((id) => !removed.has(id))),
          );
          setConnectorExclusions((current) => [...new Set([...current, ...unavailable])]);
          toast.error("Some selected tools are no longer available", {
            description:
              "Removed them from this draft. Your message is still here; review the tools and send again.",
          });
          return false;
        }
      }
      if (realtimeModel && personalMachineSelected) {
        toast.error("Voice can't start on a personal Connected Machine", {
          description:
            "Start the session with a message first so Opengeni can attach the machine to an accepted turn.",
        });
        return false;
      }
      if (createdSessionAuthority === null && !text && !realtimeModel) return false;
      // A chosen limit must be a valid amount; an older server never gets one.
      const usageLimit =
        usageLimitCapability === "enabled" ? parseSessionUsageLimitDraft(usageLimitDraft) : null;
      if (createdSessionAuthority === null && usageLimit && !usageLimit.ok) {
        setUsageLimitSendBlocked(true);
        toast.error("Check the usage limit", {
          description: `${usageLimit.error} Change it under + > Usage limit.`,
        });
        return false;
      }
      const usageLimitMicros = usageLimit?.ok ? usageLimit.limitMicros : null;
      const model = policy?.model ?? persistedValue.model;
      const reasoningEffort = policy?.effort ?? persistedValue.reasoningEffort;
      const latencyMode = policy?.latency ?? persistedValue.latencyMode;
      // What this request carries, so its refusal is matched to the composer.
      const sentSignature = newSessionSendSignature({
        text: persistedValue.text,
        model,
        reasoningEffort,
        latencyMode,
      });
      // One Send always refers to one visible snapshot, even if a sibling edit
      // forces a draft save or create retry while the user continues typing.
      const visibleSignature = stableJson(persistedValue);
      const submittedSnapshot = newSessionCreateSnapshot(
        persistedValue,
        realtimeModel ? persistedValue.text : text,
        {
          model,
          reasoningEffort,
          latencyMode,
        },
      );
      const preserveNewerLocalDraft = async () => {
        if (!newSessionDraft.isCurrentSignature(visibleSignature)) {
          // A definitive create failure must not leave text typed during the
          // attempt unsaved after a retry persisted the clicked snapshot.
          await (realtimeModel ? newSessionDraft.flush() : newSessionDraft.flushForSend());
        }
      };
      setSubmitting(true);
      let opened = false;
      try {
        opened = await runNewSessionRouteSubmission({
          authority: createdSessionAuthority,
          onAuthorityChange: setCreatedSessionAuthority,
          create: async () => {
            // Voice launch is realtime-only: never turn composer text/files into
            // an initial message. Persist the draft so a pending autosave is not
            // lost on navigate, but do not consume it — text stays for later.
            if (realtimeModel) {
              // Voice launch does not consume the draft. Unsaved local edits
              // are saved as autosave would save them; an unchanged form
              // saves nothing, so it never writes over another device's draft.
              const flushed = await newSessionDraft.flush();
              if (!flushed) {
                reportDraftSaveFailure(newSessionDraft);
                return null;
              }
              const submission = submissionFromSessionDraft(
                draft,
                defaultFirstPartyMcpTools,
                personalResourceAttachment.intent,
              );
              let draftConflict = false;
              let draftChangedElsewhere = false;
              let outcomeUnknown = false;
              const created = await context.startSession(
                workspaceId,
                {
                  text: "",
                  resources: [],
                  tools: submittedSnapshot.tools,
                  model,
                  reasoningEffort,
                  latencyMode,
                  ...submission.extras,
                },
                {
                  targetSandboxId: submission.options.targetSandboxId,
                  workingDir: submission.options.workingDir,
                  channelId: selectedChannelId,
                  omitWorkspaceResources: submission.omitWorkspaceResources,
                  installedSkillIds: launch.skillCapabilityId
                    ? [launch.skillCapabilityId]
                    : undefined,
                  agent: newSessionAgent,
                  startMode: "realtime",
                  expectedNewSessionDraftRevision: flushed.revision,
                  newSessionDraftToolPolicy: persistedToolPolicy,
                  agentLearning: draft.agentLearning,
                  usageLimitMicros,
                  visibility: newSessionCreateVisibility(
                    personalWorkspace,
                    submission.options.visibility ?? "workspace",
                    tenancyCapabilities?.canCreatePrivate === true,
                  ),
                  onFailure: ({ error, request, outcomeUnknown: uncertain }) => {
                    // Only an older server still refuses a Send over its draft.
                    draftConflict = newSessionDraft.captureConflict(error);
                    if (draftConflict) {
                      draftChangedElsewhere =
                        newSessionDraftConflictRevision(error) !== flushed.revision;
                    }
                    outcomeUnknown = uncertain;
                    recoverPersonalResourceAttachment(error, request);
                    connectionAccounts.onSelectionError(error);
                    // A brief outage shows the updating notice, not a toast.
                    return (
                      draftConflict ||
                      newSessionDraft.reportUnavailable(error) ||
                      noteCreditRefusal(error, request) ||
                      noteCreateFailure(error, sentSignature)
                    );
                  },
                },
              );
              if (!created) {
                if (draftConflict) {
                  await preserveNewerLocalDraft();
                  newSessionDraft.clearError();
                  toast.error("Couldn't start voice", {
                    description: draftConflictDuringSendText(draftChangedElsewhere),
                  });
                  return null;
                }
                if (!outcomeUnknown) await preserveNewerLocalDraft();
                return null;
              }
              setUsageLimitDraft(NO_SESSION_USAGE_LIMIT);
              setCreateCreditRefusal(null);
              setCreateFailure(null);
              setUsageLimitSendBlocked(false);
              return {
                sessionId: created.id,
                settleDraft: async () => true,
              };
            }

            const submittedResources = submittedSnapshot.resources;
            // The message shows at once, as the chat will show it.
            setPendingFirstMessage({
              text,
              resources: submittedResources,
              sentAt: new Date().toISOString(),
            });
            // Send carries the clicked snapshot. Saving it first only keeps
            // the draft in step; the server clears the draft afterwards only
            // if nothing newer replaced it on another device.
            const flushed = await newSessionDraft.flushForSend(submittedSnapshot);
            if (!flushed) {
              reportDraftSaveFailure(newSessionDraft);
              return null;
            }
            const submission = submissionFromSessionDraft(
              draft,
              defaultFirstPartyMcpTools,
              personalResourceAttachment.intent,
            );
            let draftConflict = false;
            let draftChangedElsewhere = false;
            let outcomeUnknown = false;
            // A first refusal over connector accounts is held back: the send
            // goes again once without accounts that stopped working, and only
            // a refusal that stands is shown.
            let accountRefusal: { error: Error; request: unknown } | null = null;
            const sentAccounts = connectionAccounts.selections;
            const create = (accounts: typeof sentAccounts, retrying: boolean) =>
              context.startSession(
                workspaceId,
                {
                  text,
                  resources: submittedResources,
                  tools: submittedSnapshot.tools,
                  model,
                  reasoningEffort,
                  latencyMode,
                  ...submission.extras,
                  connectionAccounts: accounts,
                },
                {
                  targetSandboxId: submission.options.targetSandboxId,
                  workingDir: submission.options.workingDir,
                  channelId: selectedChannelId,
                  omitWorkspaceResources: submission.omitWorkspaceResources,
                  installedSkillIds: launch.skillCapabilityId
                    ? [launch.skillCapabilityId]
                    : undefined,
                  agent: newSessionAgent,
                  expectedNewSessionDraftRevision: flushed.revision,
                  newSessionDraftToolPolicy: persistedToolPolicy,
                  agentLearning: draft.agentLearning,
                  usageLimitMicros,
                  visibility: newSessionCreateVisibility(
                    personalWorkspace,
                    submission.options.visibility ?? "workspace",
                    tenancyCapabilities?.canCreatePrivate === true,
                  ),
                  onFailure: ({ error, request, outcomeUnknown: uncertain }) => {
                    // Only an older server still refuses a Send over its draft.
                    draftConflict = newSessionDraft.captureConflict(error);
                    if (draftConflict) {
                      draftChangedElsewhere =
                        newSessionDraftConflictRevision(error) !== flushed.revision;
                    }
                    outcomeUnknown = uncertain;
                    if (
                      !retrying &&
                      !draftConflict &&
                      !uncertain &&
                      isConnectionAccountSubmissionError(error)
                    ) {
                      accountRefusal = { error, request };
                      return true;
                    }
                    recoverPersonalResourceAttachment(error, request);
                    connectionAccounts.onSelectionError(error);
                    // A brief outage shows the updating notice, not a toast.
                    // An unconfirmed create keeps its idempotency key, so the
                    // person's next Send cannot start a second session.
                    return (
                      draftConflict ||
                      newSessionDraft.reportUnavailable(error) ||
                      noteCreditRefusal(error, request) ||
                      noteCreateFailure(error, sentSignature)
                    );
                  },
                },
              );
            let created = await create(sentAccounts, false);
            const refused = accountRefusal as { error: Error; request: unknown } | null;
            if (!created && refused) {
              const revised = await connectionAccounts.reviseRefusedAccounts(
                refused.error,
                sentAccounts,
              );
              if (revised) {
                created = await create(revised, true);
              } else {
                recoverPersonalResourceAttachment(
                  refused.error,
                  refused.request as Parameters<typeof recoverPersonalResourceAttachment>[1],
                );
                connectionAccounts.onSelectionError(refused.error);
                if (!noteCreateFailure(refused.error, sentSignature)) {
                  toast.error("Failed to start session", {
                    description: composerSubmissionErrorMessage(
                      t,
                      refused.error,
                      true,
                      showPurchasePrompts,
                    ),
                  });
                }
              }
            }
            if (!created) {
              if (draftConflict) {
                await preserveNewerLocalDraft();
                // The draft is saved, so it is not unsaved: clear that notice
                // and resume autosave.
                newSessionDraft.clearError();
                toast.error("Couldn't send", {
                  description: draftConflictDuringSendText(draftChangedElsewhere),
                });
                return null;
              }
              if (!outcomeUnknown) await preserveNewerLocalDraft();
              return null;
            }
            // The limit belongs to the chat just created; the next starts with none.
            setUsageLimitDraft(NO_SESSION_USAGE_LIMIT);
            setCreateCreditRefusal(null);
            setCreateFailure(null);
            setUsageLimitSendBlocked(false);
            return {
              sessionId: created.id,
              // Nothing typed here since Send: open the chat, then settle.
              settlesAfterOpening: () => newSessionDraft.isCurrentSignature(visibleSignature),
              settleDraft: async () => {
                const acknowledged = await newSessionDraft.acknowledgeConsumed(
                  flushed,
                  visibleSignature,
                );
                // A newer draft from another device stayed; the form shows it.
                if (acknowledged?.kind === "followed") return true;
                if (
                  acknowledged?.kind === "consumed" &&
                  newSessionDraft.isCurrentSignature(visibleSignature)
                ) {
                  setMessage("");
                  visibilityChosenRef.current = false;
                  setDraft({
                    ...emptySessionDraft(defaultFirstPartyMcpTools, defaultSandboxBackend),
                    visibility:
                      tenancyCapabilities?.canCreatePrivate === true &&
                      tenancyCapabilities.defaultVisibility === "private"
                        ? "private"
                        : "workspace",
                  });
                  attachments.removeReadyFiles(
                    submittedResources.flatMap((resource) =>
                      resource.kind === "file" ? [resource.fileId] : [],
                    ),
                  );
                } else if (
                  acknowledged?.kind !== "preserved" ||
                  !newSessionDraft.isCurrentSignature(acknowledged.flushed.signature)
                ) {
                  // The message was already accepted. If there is no newer
                  // local edit, leave a sibling's later draft untouched.
                  if (!acknowledged && newSessionDraft.isCurrentSignature(visibleSignature)) {
                    return true;
                  }
                  const preserved = await newSessionDraft.flushForSend();
                  if (!preserved || !newSessionDraft.isCurrentSignature(preserved.signature)) {
                    return false;
                  }
                }
                return true;
              },
            };
          },
          navigate: async (sessionId) => {
            // Voice connects while the session page loads; the page adopts
            // the running call (`?realtime=` still selects its model there).
            const sessionPath = `/workspaces/${workspaceId}/sessions/${sessionId}`;
            const abandonVoice = realtimeModel
              ? prestartSessionRealtime({
                  client: api.voiceRealtimeClient(
                    context.client,
                    () => new URL(sessionPath, page.origin()).href,
                  ),
                  workspaceId,
                  sessionId,
                  model: realtimeModel,
                  language: voiceSelection.languageFor(realtimeModel),
                  voiceSettings: voiceSelection.voiceSettingsFor(realtimeModel),
                  // Opengeni's own app records calls for the chat's agent.
                  callRecording: true,
                })
              : null;
            try {
              await navigate({
                to: "/workspaces/$workspaceId/sessions/$sessionId",
                params: { workspaceId, sessionId },
                search: realtimeModel ? { realtime: realtimeModel } : {},
              });
            } catch (error) {
              abandonVoice?.();
              throw error;
            }
          },
        });
        return opened;
      } finally {
        // A chat that didn't open brings the form back, message and all.
        if (!opened) setPendingFirstMessage(null);
        setSubmitting(false);
      }
    },
  );

  return { submitNewSession };
}

type NewChatSubmit = ReturnType<typeof useNewChatSubmit>;

/** Starting from a link or an agent, and the composer. */
function useNewChatLaunch({
  setup,
  choices,
  draftState,
  readiness,
  submission,
  workspaceId,
  launch,
  context,
  page,
}: {
  setup: NewChatContext;
  choices: NewChatChoices;
  draftState: NewChatDraft;
  readiness: NewChatReadiness;
  submission: NewChatSubmit;
  workspaceId: string;
  launch: ComposerLaunchSearch;
  context: AppContextValue;
  page: Readonly<{
    href: () => string;
    origin: () => string;
    readQuery: () => URLSearchParams;
    replaceQuery: (
      query: URLSearchParams,
      options?: { keepHistoryState?: boolean } | undefined,
    ) => void;
    assign: (url: string, options?: { replace?: boolean } | undefined) => void;
    opensBeside: boolean;
    open: (url: string) => void;
    openTab: () => Window | null;
  }>;
}) {
  const { connectionAccounts, navigate, message, setMessage } = setup;
  const { setModelProvided, submitting, createdSessionAuthority } = choices;
  const {
    attachments,
    computeReady,
    setModel,
    setReasoningEffort,
    setLatencyMode,
    newSessionDraft,
  } = draftState;
  const { busy, newSessionPolicyValid, sendBlocker, voiceSendBlocker } = readiness;
  const { submitNewSession } = submission;

  // ?continueSessionId= (an archived chat's "Continue in a new chat") starts
  // the composer with a link to that chat once the saved draft has loaded,
  // ahead of anything the person already typed, then leaves the URL.
  const launchContinueSessionId = launch.continueSessionId;
  const continuedSessionRef = useRef<string | null>(null);
  useEffect(() => {
    if (!launchContinueSessionId || newSessionDraft.loading) return;
    if (continuedSessionRef.current === launchContinueSessionId) return;
    continuedSessionRef.current = launchContinueSessionId;
    const pointer = continueArchivedChatMessage(
      page.origin(),
      workspaceId,
      launchContinueSessionId,
    );
    setMessage((current) =>
      current.includes(pointer.trim()) ? current : `${pointer}${current.trimStart()}`,
    );
    void navigate({
      to: "/workspaces/$workspaceId/sessions",
      params: { workspaceId },
      search: (previous: Record<string, unknown>) => {
        const { continueSessionId: _dropped, ...rest } = previous;
        return rest;
      },
      replace: true,
    });
  }, [launchContinueSessionId, navigate, newSessionDraft.loading, page, workspaceId, setMessage]);
  // The agent chip: `?agent=<id>` for an agent, nothing for Opengeni itself.
  const selectComposerAgent = useCallback(
    (agentId: string | null) => {
      void navigate({
        to: "/workspaces/$workspaceId/sessions",
        params: { workspaceId },
        search: (previous: Record<string, unknown>) => {
          const { botTemplateId: _legacy, agent: _current, ...rest } = previous;
          return agentId ? { ...rest, agent: agentId } : rest;
        },
        replace: true,
      });
    },
    [navigate, workspaceId],
  );

  // URL launch: ?model=&effort=&latency= prefill the composer; +?realtime= also
  // creates a realtime-first session and autostarts voice on the session page.
  // Wait for the durable new-session draft so remote hydrate cannot stomp the
  // URL policy after we apply it.
  const launchModel = launch.model;
  const launchEffort = launch.effort;
  const launchLatency = launch.latency;
  const launchRealtime = launch.realtime;
  const launchFollowDefault = launch.followDefault === true;
  const launchSkillCapabilityId = launch.skillCapabilityId;
  const launchKey = composerLaunchSearchKey(launch);
  const handledLaunchKeyRef = useRef<string | null>(null);
  useEffect(() => {
    if (!launchKey || handledLaunchKeyRef.current === launchKey) return;
    if (newSessionDraft.loading) return;
    if (launchModel) setModel(launchModel);
    if (launchEffort) setReasoningEffort(launchEffort);
    if (launchLatency) setLatencyMode(launchLatency);
    // A checkout return carries the credits default and keeps following the
    // default; any other launch policy is the person's choice.
    setModelProvided((current) =>
      modelProvidedAfterLaunch(
        {
          ...(launchModel ? { model: launchModel } : {}),
          ...(launchEffort ? { effort: launchEffort } : {}),
          ...(launchLatency ? { latency: launchLatency } : {}),
          ...(launchFollowDefault ? { followDefault: true } : {}),
        },
        current,
      ),
    );
    if (!launchRealtime) {
      handledLaunchKeyRef.current = launchKey;
      void navigate({
        to: "/workspaces/$workspaceId/sessions",
        params: { workspaceId },
        search: {
          ...(launch.channelId ? { channelId: launch.channelId } : {}),
          ...(launchSkillCapabilityId ? { skillCapabilityId: launchSkillCapabilityId } : {}),
          ...(launch.agent ? { agent: launch.agent } : {}),
          ...(launch.botTemplateId ? { botTemplateId: launch.botTemplateId } : {}),
        },
        replace: true,
      });
      return;
    }
    if (busy || voiceSendBlocker !== null) return;
    handledLaunchKeyRef.current = launchKey;
    void submitNewSession(launchRealtime, {
      model: launchModel,
      effort: launchEffort,
      latency: launchLatency,
    }).then((ok) => {
      if (!ok) handledLaunchKeyRef.current = null;
    });
  }, [
    busy,
    launchEffort,
    launchFollowDefault,
    launchLatency,
    launchModel,
    launchRealtime,
    launchSkillCapabilityId,
    launchKey,
    launch.agent,
    launch.botTemplateId,
    launch.channelId,
    navigate,
    newSessionDraft.loading,
    setLatencyMode,
    setModel,
    setReasoningEffort,
    submitNewSession,
    voiceSendBlocker,
    workspaceId,
    setModelProvided,
  ]);

  // The session does not exist yet, so this surface cannot use `useComposer`
  // (that hook sends to a session). It still renders the package ChatComposer
  // by implementing the same `ComposerState` contract over session creation.
  const createComposer: ComposerState = {
    value: message,
    setValue: setMessage,
    hasDraftContent: () => message.length > 0 || attachments.attachments.length > 0,
    sending: busy,
    // Nothing runs before the session exists: Send just sends.
    working: false,
    // Mirrors useComposer's gate: a ready attachment with no typed draft is a
    // sendable file-only message (the API requires non-empty text, so send()
    // substitutes FILE_ONLY_MESSAGE_TEXT).
    canSend:
      (createdSessionAuthority !== null ||
        message.trim().length > 0 ||
        attachments.readyResources.length > 0) &&
      !busy &&
      sendBlocker === null,
    // What Send needs right after the page opens is still loading: an early
    // Send waits for it instead of doing nothing. Any other blocker shows its
    // line below the composer.
    preparing: composerSendBlockerIsLoading(sendBlocker),
    pause: async () => {},
    pausing: false,
    resume: async () => {},
    resumeScope: async () => {},
    resuming: false,
    draft: null,
    draftRevision: newSessionDraft.revision,
    draftLoading: newSessionDraft.loading,
    draftSaving: newSessionDraft.saving,
    // A stale autosaved draft must not block or distract from explicit Send.
    draftConflict: null,
    policy: {
      model: context.model,
      reasoningEffort: context.reasoningEffort,
      latencyMode: context.latencyMode,
    },
    setModel: (model) => {
      setModelProvided(true);
      context.setModel(model);
    },
    setReasoningEffort: (effort) => {
      setModelProvided(true);
      context.setReasoningEffort(effort);
    },
    setLatencyMode: (latencyMode) => {
      setModelProvided(true);
      context.setLatencyMode(latencyMode);
    },
    draftPersistence: "disabled",
    applyDraft: () => {},
    reloadDraft: newSessionDraft.reload,
    resolveDraftConflict: newSessionDraft.resolveConflict,
    restoredResources: [],
    removeRestoredResource: () => {},
    // A brief outage is explained once by the composer's own connection line
    // (offline, updating or reconnecting), never as a red error with a
    // request reference.
    error: newSessionDraft.unavailable || newSessionDraft.conflict ? null : newSessionDraft.error,
    ...connectionWaitState([
      {
        unavailable: newSessionDraft.unavailable,
        maintenance: isMaintenanceError(newSessionDraft.error),
      },
      { unavailable: connectionAccounts.unavailable, maintenance: connectionAccounts.maintenance },
    ]),
    clearError: newSessionDraft.clearError,
    send: async () => await submitNewSession(null),
    steer: async () => {
      const text =
        message.trim() || (attachments.readyResources.length > 0 ? FILE_ONLY_MESSAGE_TEXT(t) : "");
      if (!text || busy || attachments.hasUnresolved || !computeReady || !newSessionPolicyValid) {
        return false;
      }
      return await createComposer.send();
    },
  };
  useBrowserAccountBridgeBlocker(`new-session-composer:${workspaceId}`, () => {
    if (attachments.hasUnresolved) {
      return {
        id: "ignored",
        label: "A file upload is not settled",
        detail: "Wait for the upload or remove it before changing accounts.",
      };
    }
    if (busy || submitting || newSessionDraft.saving) {
      return {
        id: "ignored",
        label: "A new-session mutation is still running",
        detail: "Wait for the current save or session creation to finish.",
      };
    }
    return createComposer.hasDraftContent()
      ? {
          id: "ignored",
          label: "The new-session composer has an unsent draft",
          detail: "Continuing clears the account-bound draft.",
        }
      : null;
  });

  return { selectComposerAgent, launchSkillCapabilityId, createComposer };
}

type NewChatLaunch = ReturnType<typeof useNewChatLaunch>;

/** The setup rows and suggestions around the composer. */
function useNewChatParts({
  setup,
  placement,
  choices,
  draftState,
  readiness,
  launchLink,
  workspaceId,
  context,
  starters,
  hostStarters,
  addCredits,
  showPurchasePrompts,
}: {
  setup: NewChatContext;
  placement: NewChatResources;
  choices: NewChatChoices;
  draftState: NewChatDraft;
  readiness: NewChatReadiness;
  launchLink: NewChatLaunch;
  workspaceId: string;
  context: AppContextValue;
  starters: boolean;
  hostStarters:
    | readonly Readonly<{
        id: string;
        title: string;
        description?: string | undefined;
        prompt: string;
        icon?: ReactNode;
      }>[]
    | undefined;
  addCredits: boolean;
  showPurchasePrompts: boolean;
}) {
  const {
    connectionAccounts,
    workspace,
    navigate,
    workspaceAgents,
    setCreditTopupOpen,
    draft,
    setDraft,
    personalWorkspace,
  } = setup;
  const {
    simplifiedInterface,
    tenancyCapabilities,
    setAudienceSettled,
    visibilityChosenRef,
    canCreatePrivateChat,
    fleet,
    runsOnChoices,
  } = placement;
  const {
    pendingFirstMessage,
    selectProject,
    setExplicitComputeDraft,
    selectedProjectOnlyMe,
    composerAgent,
  } = choices;
  const { attachments, newSessionDraft } = draftState;
  const { busy, selectedPolicyRow, creditGap } = readiness;
  const { selectComposerAgent, createComposer } = launchLink;

  // A transient outage is covered by the updating notice instead.
  const accountsFailure = connectionAccounts.error !== null && !connectionAccounts.unavailable;
  // With no usable credit, the notice above the composer carries the one
  // Add credits action, so the heading's top-up button steps aside. Hosts that
  // turn off addCredits (side panes) get the notice's billing link instead of
  // the dialog.
  const canTopUpCredits =
    showPurchasePrompts &&
    addCredits &&
    context.clientConfig.billingMode === "stripe" &&
    Boolean(workspace?.accountId) &&
    hasAccountPermission(context.accessContext, workspace?.accountId ?? "", "billing:manage");
  const noUsableCredit =
    creditGap !== null ||
    (modelUsesCredits(selectedPolicyRow?.catalog) &&
      selectedPolicyRow?.catalog.creditFunding === "unavailable");
  const openCreditTopup = () => setCreditTopupOpen(true);

  // Where the chat runs and who can see it are chosen beside the project chip,
  // above the message, and only when there is something to choose.
  const setupDisabled = busy || newSessionDraft.loading;
  const runsOnSetup: SessionSetupSetting | null = hasRunsOnChoices(runsOnChoices)
    ? {
        label: "Runs on",
        summary: runsOnSummary(runsOnChoices),
        icon: runsOnSetupIcon(runsOnChoices),
        disabled: setupDisabled,
        renderMenu: () => (
          <RunsOnMenuBody
            {...runsOnChoices}
            disabled={setupDisabled}
            onChange={setDraft}
            onComputeChange={setExplicitComputeDraft}
            onRetryMachines={() => void fleet.refresh()}
          />
        ),
      }
    : null;
  const changeVisibility = (visibility: "private" | "workspace") => {
    visibilityChosenRef.current = true;
    setAudienceSettled(true);
    composerAgent.visibilityChosen();
    // A shared chat can't go in an Only me project.
    if (visibility === "workspace" && selectedProjectOnlyMe) selectProject(null);
    setDraft((current) => ({ ...current, visibility }));
  };
  const visibilitySetup: SessionSetupSetting | null = hasVisibilityChoice({
    personalWorkspace,
    canCreatePrivate: tenancyCapabilities?.canCreatePrivate === true,
  })
    ? {
        label: "Visibility",
        summary: visibilitySummary(draft.visibility),
        icon: visibilitySetupIcon(draft.visibility),
        disabled: setupDisabled,
        renderMenu: (close) => (
          <VisibilityMenuBody
            value={draft.visibility}
            disabled={setupDisabled}
            workspaceUnavailable={composerAgent.onlyMe ? AGENT_ONLY_ME_CHAT : null}
            onChange={(visibility) => {
              changeVisibility(visibility);
              close();
            }}
          />
        ),
      }
    : null;

  // Who answers: Opengeni or one of the workspace's agents. Shown once there
  // is an agent to pick (or one is already in the URL).
  const agentChip =
    composerAgent.selection !== null ||
    (workspaceAgents.supported && (workspaceAgents.agents?.length ?? 0) > 0) ? (
      <ComposerAgentChip
        workspaceId={workspaceId}
        agents={workspaceAgents.agents}
        selection={composerAgent.selection}
        disabled={setupDisabled}
        onlyMeUnavailable={tenancyCapabilities !== null && !canCreatePrivateChat}
        onSelect={selectComposerAgent}
        onBrowse={() =>
          void navigate({ to: "/workspaces/$workspaceId/agents", params: { workspaceId } })
        }
      />
    ) : null;

  // Sent: the message shows in the chat layout while the chat is created.
  // The composer below it is the chat's, empty and inert until it opens.
  const pendingFirstMessageView = pendingFirstMessage ? (
    <PendingFirstMessageView
      message={pendingFirstMessage}
      renderComposer={(placeholder) => (
        <ConsoleComposer
          workspaceId={workspaceId}
          composer={{
            ...createComposer,
            value: "",
            setValue: () => {},
            hasDraftContent: () => false,
            send: async () => false,
            steer: async () => false,
            canSend: false,
            sending: false,
            error: null,
          }}
          attachments={{ ...attachments, attachments: [] }}
          fileUploadsEnabled={context.clientConfig.fileUploads.enabled === true}
          disabled
          placeholder={placeholder}
        />
      )}
    />
  ) : null;

  // Opengeni's own suggestions: ready-made agents not added here yet.
  const embedded = useEmbedded();
  const agentSuggestionsWanted = newSessionSuggestsAgents({
    starters: Boolean(starters),
    hostStarters,
    embedded,
    simplifiedInterface: Boolean(simplifiedInterface),
    canCreate: hasWorkspacePermission(context.accessContext, workspaceId, "sessions:create"),
  });
  // Nothing shows until both reads are in, and none once each agent is added.
  const agentOffers = useReadyMadeOffers(workspaceId, agentSuggestionsWanted);
  const suggestedAgents = agentSuggestionsWanted ? featuredReadyMade(agentOffers.offered) : [];
  const [AgentSuggestions, setAgentSuggestions] = useState<{
    view: AgentSuggestionsView | null;
  } | null>(null);
  const loadSuggestions = agentSuggestionsWanted && (suggestedAgents?.length ?? 0) > 0;
  useEffect(() => {
    if (!loadSuggestions || AgentSuggestions) return;
    let live = true;
    loadAgentSuggestions().then(
      (view) => live && setAgentSuggestions({ view }),
      () => live && setAgentSuggestions({ view: null }),
    );
    return () => {
      live = false;
    };
  }, [AgentSuggestions, loadSuggestions]);
  const AgentSuggestionsCards = AgentSuggestions?.view ?? null;
  const agentSuggestions = loadSuggestions && AgentSuggestionsCards !== null;
  const holdHeading = newSessionHoldsHeading({
    wanted: agentSuggestionsWanted,
    suggested: suggestedAgents,
    cardsLoaded: AgentSuggestions !== null,
  });

  return {
    accountsFailure,
    canTopUpCredits,
    noUsableCredit,
    openCreditTopup,
    setupDisabled,
    runsOnSetup,
    changeVisibility,
    visibilitySetup,
    agentChip,
    pendingFirstMessageView,
    AgentSuggestionsCards,
    agentSuggestions,
    holdHeading,
  };
}

type NewChatParts = ReturnType<typeof useNewChatParts>;

/** The start page itself. */
function NewChatView({
  setup,
  placement,
  choices,
  draftState,
  readiness,
  submission,
  launchLink,
  parts,
  workspaceId,
  context,
  starters,
  hostStarters,
  chatList,
}: {
  setup: NewChatContext;
  placement: NewChatResources;
  choices: NewChatChoices;
  draftState: NewChatDraft;
  readiness: NewChatReadiness;
  submission: NewChatSubmit;
  launchLink: NewChatLaunch;
  parts: NewChatParts;
  workspaceId: string;
  context: AppContextValue;
  starters: boolean;
  hostStarters:
    | readonly Readonly<{
        id: string;
        title: string;
        description?: string | undefined;
        prompt: string;
        icon?: ReactNode;
      }>[]
    | undefined;
  chatList: boolean;
}) {
  const {
    connectionAccounts,
    repositoryCatalogRefresh,
    githubAppConnect,
    workspace,
    defaultSandboxBackend,
    firstPartyToolOptions,
    navigate,
    modelCatalog,
    channelsQuery,
    selectedChannelId,
    selectionHistory,
    projectDialogOpen,
    setProjectDialogOpen,
    projectNameDraft,
    setProjectNameDraft,
    projectAudienceDraft,
    setProjectAudienceDraft,
    setMessage,
    creditTopupOpen,
    setCreditTopupOpen,
    recentChatsShown,
    setRecentChatsShown,
    draft,
    setDraft,
    personalWorkspace,
    capabilitiesOpenRequest,
    setCapabilitiesOpenRequest,
    composerAgentCapabilities,
  } = setup;
  const {
    simplifiedInterface,
    draftSecretsOn,
    canListSecrets,
    draftVaults,
    draftVaultPolicy,
    draftVaultRows,
    createVisibility,
    canCreatePrivateChat,
    projectAudienceOffered,
    selectableRigs,
    fixedResourceCatalogError,
    fleet,
    machines,
    runsOnChoices,
    personalMachineSelected,
    selectedPersonalResourceNames,
    personalResourceCatalogRefreshPending,
    refreshPersonalResourceCatalogs,
  } = placement;
  const {
    setModelProvided,
    connectorCustomizing,
    setConnectorCustomizing,
    followWorkspaceConnectors,
    changeConnectorSelection,
    submitting,
    usageLimitCapability,
    usageLimitDraft,
    setUsageLimitDraft,
    usageLimitSendBlocked,
    setCreateCreditRefusal,
    setCreateFailure,
    composerRegionRef,
    selectProject,
    setExplicitComputeDraft,
    createProject,
    composerAgent,
  } = choices;
  const { attachments, composerAttachments, newSessionDraft } = draftState;
  const {
    busy,
    selectedPolicyRow,
    ownSubscriptionNotice,
    ownSubscriptionNoticeView,
    starterSet,
    wording,
    refusedCreate,
    creditGap,
    createFailureMessage,
    chooseCoveredModel,
    newSessionPolicyError,
    codexConnected,
    sendBlocker,
    voiceSendBlocker,
    voiceSelection,
  } = readiness;
  const { submitNewSession } = submission;
  const { launchSkillCapabilityId, createComposer } = launchLink;
  const {
    accountsFailure,
    canTopUpCredits,
    noUsableCredit,
    openCreditTopup,
    setupDisabled,
    runsOnSetup,
    changeVisibility,
    visibilitySetup,
    agentChip,
    pendingFirstMessageView,
    AgentSuggestionsCards,
    agentSuggestions,
    holdHeading,
  } = parts;

  // The canvas parent is overflow-hidden, so this route owns its scrolling —
  // without it the page clips (recent sessions were unreachable below the fold).
  const newChatForm = (
    <NewChatLayout
      holdHeading={holdHeading}
      heading={
        <h1 className="text-balance text-2xl font-semibold tracking-tight sm:text-3xl">
          {wording.heading}
        </h1>
      }
      extras={
        (canTopUpCredits && workspace?.accountId) ||
        (starters && hostStarters && hostStarters.length > 0) ||
        agentSuggestions ? (
          <>
            {canTopUpCredits && workspace?.accountId ? (
              <>
                {noUsableCredit ? null : (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="mt-2"
                    onClick={openCreditTopup}
                  >
                    <CreditCardIcon className="size-4" />
                    Add credits
                  </Button>
                )}
                <Suspense fallback={null}>
                  <CreditTopupPrompt
                    purpose="topup"
                    refusalCode={
                      refusedCreate?.code === "byok_paid_credit_required"
                        ? "byok_paid_credit_required"
                        : null
                    }
                    open={creditTopupOpen}
                    workspaceId={workspaceId}
                    accountId={workspace.accountId}
                    canBuyCredits
                    onOpenChange={setCreditTopupOpen}
                    beforeLeave={newSessionDraft.flush}
                  />
                </Suspense>
              </>
            ) : null}
            {agentSuggestions && AgentSuggestionsCards ? (
              <AgentSuggestionsCards workspaceId={workspaceId} />
            ) : null}
            {/* Opengeni's own task suggestions are off Home: about 0.1% of chats started
              from one. A product that embeds Opengeni and supplies its own keeps them. */}
            {starters && hostStarters && hostStarters.length > 0 ? (
              <NewSessionStarters
                workspaceId={workspaceId}
                set={starterSet}
                hostStarters={hostStarters}
                fileUploads={context.clientConfig.fileUploads.enabled === true}
                disabled={busy || newSessionDraft.loading}
                onSelect={(prompt) => {
                  setMessage(prompt);
                  composerRegionRef.current
                    ?.querySelector("textarea")
                    ?.focus({ preventScroll: true });
                }}
              />
            ) : null}
          </>
        ) : null
      }
      chats={
        chatList ? (
          <RecentSessions workspaceId={workspaceId} onShownChange={setRecentChatsShown} />
        ) : null
      }
      chatsShown={recentChatsShown}
      notices={
        <>
          {launchSkillCapabilityId ? (
            <div className="mb-3">
              <Notice tone="info" title="Implementation guidance selected">
                This installed Skill will be frozen onto this session only. Other workspace sessions
                will not receive it.
              </Notice>
            </div>
          ) : null}

          {creditGap ? (
            <div className="mb-3">
              <CreditRefusalNotice
                gap={creditGap}
                message={refusedCreate?.message}
                refusalCode={refusedCreate?.code}
                workspaceId={workspaceId}
                accountId={workspace?.accountId ?? null}
                canReadBilling={hasAccountPermission(
                  context.accessContext,
                  workspace?.accountId ?? "",
                  "billing:read",
                )}
                canBuyCredits={
                  context.clientConfig.billingMode === "stripe" &&
                  hasAccountPermission(
                    context.accessContext,
                    workspace?.accountId ?? "",
                    "billing:manage",
                  )
                }
                canConnectModel={hasWorkspacePermission(
                  context.accessContext,
                  workspaceId,
                  "connections:write",
                )}
                onChooseModel={busy ? undefined : chooseCoveredModel}
                {...(canTopUpCredits ? { onAddCredits: openCreditTopup } : {})}
                {...(refusedCreate ? { onDismiss: () => setCreateCreditRefusal(null) } : {})}
              />
            </div>
          ) : ownSubscriptionNotice && !ownSubscriptionNotice.dismissible ? (
            // The chosen model waits for a plan: said before Send.
            ownSubscriptionNoticeView
          ) : modelUsesCredits(selectedPolicyRow?.catalog) &&
            hasAccountPermission(
              context.accessContext,
              workspace?.accountId ?? "",
              "billing:read",
            ) ? (
            <div className="mb-3">
              <Suspense fallback={null}>
                <EmptyCreditsNotice
                  creditFunding={selectedPolicyRow?.catalog.creditFunding}
                  workspaceId={workspaceId}
                  accountId={workspace?.accountId ?? null}
                  canBuyCredits={hasAccountPermission(
                    context.accessContext,
                    workspace?.accountId ?? "",
                    "billing:manage",
                  )}
                  canReadBilling
                  {...(canTopUpCredits ? { onAddCredits: openCreditTopup } : {})}
                />
              </Suspense>
            </div>
          ) : null}
          {/* The one-time heads-up is a reminder: below anything about the chosen model. */}
          {!creditGap && ownSubscriptionNotice?.dismissible ? ownSubscriptionNoticeView : null}
        </>
      }
      setupRow={
        chatList || agentChip || visibilitySetup ? (
          <SessionSetupStrip
            placement="above"
            disabled={busy || newSessionDraft.loading}
            agent={agentChip}
            agentError={composerAgent.blocker}
            project={
              chatList
                ? {
                    channels: canCreatePrivateChat
                      ? channelsQuery.channels
                      : channelsQuery.channels.filter(
                          (channel) => channel.visibility !== "private",
                        ),
                    selectedChannelId,
                    onChange: selectProject,
                    onCreate: () => setProjectDialogOpen(true),
                  }
                : null
            }
            runsOn={null}
            visibility={null}
            trailing={
              visibilitySetup ? (
                <ComposerPrivacyButton
                  value={draft.visibility}
                  disabled={setupDisabled}
                  workspaceUnavailable={composerAgent.onlyMe ? AGENT_ONLY_ME_CHAT : null}
                  onChange={changeVisibility}
                />
              ) : null
            }
          />
        ) : undefined
      }
      composer={
        <div ref={composerRegionRef}>
          <ConsoleComposer
            workspaceId={workspaceId}
            composer={createComposer}
            attachments={composerAttachments}
            autoFocus
            disabled={newSessionDraft.loading || submitting}
            fileUploadsEnabled={context.clientConfig.fileUploads.enabled === true}
            placeholder={wording.placeholder}
            messages={wording.composerMessages}
            controlsLeading={
              <>
                <ComposerMobilePlus
                  openRequest={capabilitiesOpenRequest}
                  connectorActions={{
                    accountControls: {
                      groups: connectionAccounts.availableAccountGroups,
                      choices: connectionAccounts.accountChoices,
                      onChoose: connectionAccounts.selectAccount,
                      loading: connectionAccounts.loading,
                      error: connectionAccounts.error,
                      accessDenied: connectionAccounts.accessDenied,
                      onRefresh: () => void connectionAccounts.refresh(),
                      disabled: busy || newSessionDraft.loading,
                    },
                  }}
                  menuSide="top"
                  onManageConnectors={() =>
                    void navigate({
                      to: "/workspaces/$workspaceId/plugins",
                      params: { workspaceId },
                    })
                  }
                  {...(runsOnSetup
                    ? {
                        runsOn: {
                          summary: runsOnSetup.summary,
                          disabled: runsOnSetup.disabled,
                          panel: (
                            <RunsOnMenuBody
                              {...runsOnChoices}
                              disabled={setupDisabled}
                              onChange={setDraft}
                              onComputeChange={setExplicitComputeDraft}
                              onRetryMachines={() => void fleet.refresh()}
                            />
                          ),
                        },
                      }
                    : {})}
                  agentCapabilities={{
                    ...composerAgentCapabilities,
                    disabled: busy || newSessionDraft.loading,
                  }}
                  draftChatSettings={{
                    workspaceId,
                    scope:
                      createVisibility === "private" || personalWorkspace
                        ? "personal"
                        : "workspace",
                    value: draft.agentLearning ?? {},
                    onChange: (agentLearning) =>
                      setDraft((current) => ({ ...current, agentLearning })),
                  }}
                  workspaceId={workspaceId}
                  disabled={busy || newSessionDraft.loading}
                  fileUploadsEnabled={context.clientConfig.fileUploads.enabled === true}
                  servers={context.toolMcpServers}
                  firstPartyTools={firstPartyToolOptions}
                  selection={{
                    mcpServerIds: context.selectedCapabilityToolIds,
                    firstPartyToolIds: draft.firstPartyMcpTools,
                  }}
                  toolsDisabled={busy || newSessionDraft.loading}
                  connectorCustomizing={connectorCustomizing}
                  onConnectorCustomizingChange={(next) => {
                    if (next) setConnectorCustomizing(true);
                    else followWorkspaceConnectors();
                  }}
                  onToolSelectionChange={(selection) => {
                    changeConnectorSelection(selection);
                  }}
                  {...(usageLimitCapability === "enabled"
                    ? {
                        usageLimit: {
                          summary: sessionUsageLimitDraftSummary(usageLimitDraft),
                          disabled: busy || newSessionDraft.loading,
                          panel: (
                            <UsageLimitMenuBody
                              value={usageLimitDraft}
                              disabled={busy || newSessionDraft.loading}
                              showRequiredError={usageLimitSendBlocked}
                              onChange={setUsageLimitDraft}
                            />
                          ),
                        },
                      }
                    : {})}
                  {...(draft.compute.kind === "sandbox"
                    ? {
                        repositories: {
                          selectedCount:
                            context.selectedRepoIds.size +
                            context.selectedPersonalGitHubRepoIds.size +
                            context.manualRepos.filter((repo) => repo.url.trim().length > 0).length,
                          disabled: busy || newSessionDraft.loading,
                          panel: (
                            <WorkspaceRepositoryMenuBody
                              workspaceId={workspaceId}
                              disabled={busy || newSessionDraft.loading}
                              catalogRefresh={repositoryCatalogRefresh}
                              onConnectWorkspaceApp={githubAppConnect.open}
                            />
                          ),
                        },
                      }
                    : {})}
                  {...(draftSecretsOn && canListSecrets
                    ? {
                        secrets: {
                          summary: sessionSecretsSummary(draftVaultPolicy, draftVaultRows),
                          disabled: busy || newSessionDraft.loading,
                          panel: (
                            <SessionSecretsMenuBody
                              vaults={draftVaultRows}
                              policy={draftVaultPolicy}
                              narrowedByParent={false}
                              canEdit
                              disabled={busy || newSessionDraft.loading}
                              loading={draftVaults.loading}
                              error={draftVaults.error}
                              onRetry={() => void draftVaults.refresh()}
                              onPolicyChange={(policy) =>
                                setDraft((current) => {
                                  const { vaultPolicy: _previous, ...rest } = current;
                                  return policy.mode === "all"
                                    ? rest
                                    : { ...rest, vaultPolicy: policy };
                                })
                              }
                              onManage={() =>
                                void navigate({
                                  to: "/workspaces/$workspaceId/secrets",
                                  params: { workspaceId },
                                })
                              }
                            />
                          ),
                        },
                      }
                    : {})}
                />
                {composerAgentCapabilities.customized && !simplifiedInterface ? (
                  <ComposerCapabilitiesChip
                    summary={capabilitySummary(
                      composerAgentCapabilities.draft.values,
                      composerAgentCapabilities.availability,
                    )}
                    disabled={busy || newSessionDraft.loading}
                    onOpen={() =>
                      setCapabilitiesOpenRequest((current) => ({
                        panel: "capabilities",
                        nonce: (current?.nonce ?? 0) + 1,
                      }))
                    }
                  />
                ) : null}
              </>
            }
            controls={
              <div className="@container/model-controls flex min-w-0 flex-1 items-center gap-1.5">
                <SessionModelControl
                  hasImageAttachments={attachments.attachments.some(
                    (file) => file.status !== "failed" && file.contentType.startsWith("image/"),
                  )}
                  modelCatalog={modelCatalog}
                  policyError={newSessionPolicyError}
                  disabled={busy || newSessionDraft.loading}
                  workspaceId={workspaceId}
                  onPolicyChosen={() => setModelProvided(true)}
                />
              </div>
            }
            idleAction={
              <>
                <NewSessionRealtimeControl
                  client={context.client}
                  workspaceId={workspaceId}
                  codexConnected={codexConnected}
                  models={voiceSelection.models}
                  selectedModel={voiceSelection.selectedModel}
                  onSelectModel={voiceSelection.selectModel}
                  // While the chat models load, "choose supported model settings"
                  // is not a real blocker yet.
                  loadState={
                    voiceSelection.loadState === "ready" && modelCatalog.loading
                      ? "loading"
                      : voiceSelection.loadState
                  }
                  modelMenu="context"
                  primary
                  disabled={busy || voiceSendBlocker !== null || personalMachineSelected}
                  disabledReason={
                    voiceSendBlocker === "upload"
                      ? "Wait for attachments to finish before starting voice."
                      : voiceSendBlocker === "policy"
                        ? "Choose supported model settings before starting voice."
                        : voiceSendBlocker === "compute"
                          ? "Choose where this session should run first."
                          : voiceSendBlocker === "agent"
                            ? composerAgent.blocker
                            : voiceSendBlocker !== null &&
                                composerSendBlockerIsLoading(voiceSendBlocker)
                              ? "Wait for the chat to finish loading."
                              : voiceSendBlocker !== null
                                ? (composerSendBlockerNotice(voiceSendBlocker)?.message ?? null)
                                : personalMachineSelected
                                  ? "Start with a message so personal machine access can attach to an accepted turn."
                                  : null
                  }
                  onStart={async (model) => await submitNewSession(model)}
                />
              </>
            }
          />
        </div>
      }
      below={
        <>
          {personalWorkspace ? <PrivateWorkspaceNote /> : null}
          {newSessionDraft.conflict ? <NewSessionDraftSyncNotice /> : null}

          {/* A deploy, restart or lost network makes Opengeni unreachable.
              Reads retry quietly first; if it lasts longer, the composer's
              one connection line replaces every error (see `reconnecting`
              above), the message stays in the composer, and the hooks
              reconnect on their own so Send works again. */}

          {/* A refused start, until the person changes what they send. */}
          <NewSessionCreateFailureNotice
            message={createFailureMessage}
            onDismiss={() => setCreateFailure(null)}
            className="mt-3"
          />

          {/* Send's blocker, when no other surface already explains it. */}
          <ComposerSendBlockerNotice
            blocker={sendBlocker}
            explained={
              fixedResourceCatalogError
                ? [...NEW_SESSION_EXPLAINED_BLOCKERS, "resources"]
                : NEW_SESSION_EXPLAINED_BLOCKERS
            }
            className="mt-3"
            onAction={(action) => {
              if (action === "fix_model_settings") chooseCoveredModel(context.model);
              else if (sendBlocker === "model_catalog") void modelCatalog.refresh();
              else if (sendBlocker === "accounts") void connectionAccounts.refresh();
            }}
          />

          {/* Accounts load quietly with the composer: only a problem shows here,
              never a loading line behind an open menu. */}
          {accountsFailure || connectionAccounts.accountChoiceMessage ? (
            <div role="alert" className="mt-3">
              <Notice
                tone="waiting"
                action={
                  accountsFailure && !connectionAccounts.accessDenied ? (
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() => void connectionAccounts.refresh()}
                    >
                      Retry
                    </Button>
                  ) : undefined
                }
              >
                {accountsFailure
                  ? connectionAccounts.accessDenied
                    ? connectionAccounts.error
                    : "Couldn't send your message. Try again."
                  : connectionAccounts.accountChoiceMessage}
              </Notice>
            </div>
          ) : null}

          <ComputeTargetControl
            workspaceId={workspaceId}
            defaultSandboxBackend={defaultSandboxBackend}
            draft={draft}
            onChange={setDraft}
            onComputeChange={setExplicitComputeDraft}
            disabled={busy || newSessionDraft.loading}
            personalResourceAccess={{
              names: selectedPersonalResourceNames,
              visibility: createVisibility,
            }}
            fleet={fleet}
            machines={machines}
            rigs={selectableRigs}
            workspaceDefaultRigId={workspace?.defaultRigId ?? null}
            catalogRecovery={{
              error: fixedResourceCatalogError,
              refreshing: personalResourceCatalogRefreshPending,
              onRetry: () => void refreshPersonalResourceCatalogs(),
            }}
            selectedChannelId={selectedChannelId}
            selectionHistory={selectionHistory}
          />
        </>
      }
    >
      {githubAppConnect.element}
      <ChannelCreateDialog
        open={projectDialogOpen}
        name={projectNameDraft}
        busy={channelsQuery.mutating}
        audience={
          projectAudienceOffered
            ? { value: projectAudienceDraft, onChange: setProjectAudienceDraft }
            : undefined
        }
        onNameChange={setProjectNameDraft}
        onOpenChange={(open) => {
          setProjectDialogOpen(open);
          if (!open) {
            setProjectNameDraft("");
            setProjectAudienceDraft("workspace");
          }
        }}
        onSubmit={() => void createProject()}
      />
    </NewChatLayout>
  );
  return createElement(
    LightboxProvider,
    null,
    // In a split, the pane's header first, as every pane's (nothing otherwise).
    <PaneTitleHeader key="pane-header">
      <span className={PANE_TITLE_CLASS}>New session</span>
    </PaneTitleHeader>,
    // One route-level lightbox for whichever view shows.
    pendingFirstMessageView ?? newChatForm,
  );
}

function SessionsIndexRouteContent({
  workspaceId,
  launch,
}: {
  workspaceId: string;
  launch: ComposerLaunchSearch;
}) {
  const uiEvents = useUiEventTarget("window");
  const context = useAppContext();
  const api = useAppApi();
  const page = usePage();
  // The macOS window bar names the page; the hero keeps its greeting.
  useWindowBarTitle("New session");
  const starters = useSessionUiFeature("starters");
  const hostStarters = useAppHost().starters;
  const addCredits = useSessionUiFeature("addCredits");
  const showPurchasePrompts = useShowPurchasePrompts();
  // Without the chat list, the new-chat page shows no other chats either: no
  // recent chats and no project picker that files the chat among them.
  const chatList = useSessionUiFeature("chatList");
  const setup = useNewChatContext({ workspaceId, launch, context });
  const placement = useNewChatResources({ setup, workspaceId, context });
  const choices = useNewChatChoices({ setup, placement, workspaceId, context });
  const draftState = useNewChatDraft({ setup, placement, choices, workspaceId, uiEvents, context });
  const readiness = useNewChatReadiness({
    setup,
    placement,
    choices,
    draftState,
    workspaceId,
    context,
    showPurchasePrompts,
  });
  const submission = useNewChatSubmit({
    setup,
    placement,
    choices,
    draftState,
    readiness,
    workspaceId,
    launch,
    context,
    api,
    page,
    showPurchasePrompts,
  });
  const launchLink = useNewChatLaunch({
    setup,
    choices,
    draftState,
    readiness,
    submission,
    workspaceId,
    launch,
    context,
    page,
  });
  const parts = useNewChatParts({
    setup,
    placement,
    choices,
    draftState,
    readiness,
    launchLink,
    workspaceId,
    context,
    starters,
    hostStarters,
    addCredits,
    showPurchasePrompts,
  });
  return (
    <NewChatView
      setup={setup}
      placement={placement}
      choices={choices}
      draftState={draftState}
      readiness={readiness}
      submission={submission}
      launchLink={launchLink}
      parts={parts}
      workspaceId={workspaceId}
      context={context}
      starters={starters}
      hostStarters={hostStarters}
      chatList={chatList}
    />
  );
}

/**
 * Send was refused as a draft conflict. Only a draft that really moved on
 * since this Send saved it was changed somewhere else (another tab, window or
 * device); otherwise nothing is known to have changed it.
 */
function draftConflictDuringSendText(changedElsewhere: boolean): string {
  return changedElsewhere
    ? "Your message is saved, but this draft kept changing in another tab or window. Check it and send again."
    : "Your message is saved, but it couldn't be sent. Check the draft and send again.";
}

/** A draft that didn't save: the message is kept, then what to do. */
function draftSaveFailureText(draft: { conflict: Error | null; error: Error | null }): string {
  if (draft.conflict || !draft.error) return "Your message is still here. Try again.";
  return `Your message is still here. ${userErrorText(draft.error)}`;
}

/** A failed pre-send draft save: a brief outage shows the updating notice instead of a toast. */
function reportDraftSaveFailure(draft: {
  conflict: Error | null;
  currentError: () => Error | null;
}): void {
  const error = draft.currentError();
  if (isTransientServiceFailure(error)) return;
  toast.error("Couldn't save the draft", {
    description: draftSaveFailureText({ conflict: draft.conflict, error }),
  });
}

// ── Recent sessions — the quiet main-canvas browser the rail can't be (D4.2) ──
// A calm section below the composer: the most recent sessions as compact rows
// (status, title, provider mark + catalog model label, relative time). Reuses
// the rail's session list + the workspace model catalog so labels/marks match
// the model picker — never raw wire ids as the primary display.
function RecentSessions({
  workspaceId,
  onShownChange,
}: {
  workspaceId: string;
  /** Whether the list shows any chat (on a phone it then replaces the heading). */
  onShownChange?: ((shown: boolean) => void) | undefined;
}) {
  const { workspaceSessionListEvent } = useOpenGeni();
  const subjectId = useAppContext().accessContext.subjectId;
  const hintsAvailable =
    workspaceSessionListEvent?.workspaceId === workspaceId && workspaceSessionListEvent.available;
  const { sessions, pinned, refresh, error } = useWorkspaceSessions({
    limit: 12,
    // Top-level conversations: sub-agents open from their parent and would
    // otherwise fill this short page in a workspace that runs many of them.
    parentSessionId: null,
    pollIntervalMs: hintsAvailable ? undefined : 30_000,
  });
  useSessionListHintRefresh(refresh, error);
  const modelCatalog = useWorkspaceModelCatalog(workspaceId);
  // The chats the person opened here lead (kept across reloads, so the pane
  // of an app that reopens often still shows them); then pins, which are
  // server-authoritative, then running and recency rows.
  const directoryVersion = useChatDirectoryVersion(subjectId);
  const opened = useMemo<OpenedChat[]>(() => {
    void directoryVersion;
    const directory = readChatDirectory(subjectId, workspaceId);
    return directory.recent.flatMap((id) => {
      const record = directory.rows.get(id);
      return record && record.workspaceId === workspaceId && !record.archived
        ? [{ id, title: record.title, openedAt: record.updatedAt }]
        : [];
    });
  }, [directoryVersion, subjectId, workspaceId]);
  const recent = useMemo(
    () => recentSessionsWithOpened(t, sessions, pinned, opened, 6),
    [opened, pinned, sessions],
  );
  const shown = recent.length > 0;
  useLayoutEffect(() => {
    onShownChange?.(shown);
  }, [onShownChange, shown]);
  useLayoutEffect(() => () => onShownChange?.(false), [onShownChange]);

  if (recent.length === 0) {
    return null;
  }

  return (
    <section data-recent-chats="">
      <h2 className="mb-1.5 px-0.5 text-og-2xs font-semibold uppercase tracking-wider text-og-fg">
        Recent chats
      </h2>
      {/* flex-col, not grid: a grid auto track grows to a nowrap row's full
          min-content width, defeating truncate and overflowing the page. */}
      <ul className="flex min-w-0 flex-col divide-y divide-og-border/60">
        {recent.map((entry) =>
          entry.kind === "session" ? (
            <RecentSessionRow
              key={entry.session.id}
              workspaceId={workspaceId}
              session={entry.session}
              catalogRows={modelCatalog.rows}
            />
          ) : (
            <OpenedChatRow key={entry.chat.id} workspaceId={workspaceId} chat={entry.chat} />
          ),
        )}
      </ul>
    </section>
  );
}

/**
 * A chat opened here that the current page of the list doesn't hold: its
 * title and when it was opened. Its status isn't known here, so the row keeps
 * the dot's place without claiming one.
 */
function OpenedChatRow({ workspaceId, chat }: { workspaceId: string; chat: OpenedChat }) {
  return (
    <li className="min-w-0">
      <Link
        to="/workspaces/$workspaceId/sessions/$sessionId"
        params={{ workspaceId, sessionId: chat.id }}
        className="group flex items-center gap-3 rounded-og-md px-1 py-2.5 transition-colors hover:bg-og-hover"
      >
        <span aria-hidden className="inline-block size-2 shrink-0" />
        <span className="min-w-0 flex-1">
          <span className="block truncate text-sm text-og-fg group-hover:text-og-fg">
            {chat.title}
          </span>
        </span>
        <span className="shrink-0 text-og-2xs tabular-nums text-og-fg-subtle">
          {chat.openedAt > 0 ? relativeTimeLabel(t, new Date(chat.openedAt).toISOString()) : null}
        </span>
      </Link>
    </li>
  );
}

function RecentSessionRow({
  workspaceId,
  session,
  catalogRows,
}: {
  workspaceId: string;
  session: Session;
  catalogRows: readonly PickerModelRow[];
}) {
  const title = sessionDisplayTitle(session);
  const model = recentSessionModelPresentation(session.model, catalogRows);
  const repo = sessionRepoLabel(session);
  const metaBits = [model.label, repo].filter(Boolean);
  const status = recentSessionStatus(session);
  return (
    <li className="min-w-0">
      <Link
        to="/workspaces/$workspaceId/sessions/$sessionId"
        params={{ workspaceId, sessionId: session.id }}
        className="group flex items-center gap-3 rounded-og-md px-1 py-2.5 transition-colors hover:bg-og-hover"
      >
        <StatusDot tone={status.tone} pulse={status.pulse} />
        <span className="min-w-0 flex-1">
          <span className="block truncate text-sm text-og-fg group-hover:text-og-fg">{title}</span>
          {metaBits.length > 0 ? (
            <span className="mt-0.5 flex min-w-0 items-center gap-1.5 text-og-2xs text-og-fg-subtle">
              <ModelMark
                model={{ id: session.model, logoUrl: model.logoUrl }}
                className="size-3 text-og-fg-muted"
                fallback={
                  <BillingClassMark
                    billingClass={model.billingClass}
                    className="size-3"
                    aria-label=""
                  />
                }
              />
              <span className="truncate">{metaBits.join(" · ")}</span>
            </span>
          ) : null}
        </span>
        <span className="shrink-0 text-og-2xs tabular-nums text-og-fg-subtle">
          {relativeTimeLabel(t, session.updatedAt)}
        </span>
      </Link>
    </li>
  );
}

/** The accounts notice below the new-chat composer explains these itself. */
const NEW_SESSION_EXPLAINED_BLOCKERS = ["accounts", "account_choice"] as const;

/** Keep model policy adjacent to voice/send in the bottom action row. */
function SessionModelControl({
  hasImageAttachments,
  modelCatalog,
  policyError,
  disabled,
  workspaceId,
  onPolicyChosen,
}: {
  hasImageAttachments: boolean;
  modelCatalog: WorkspaceModelCatalogState;
  policyError: string | null;
  disabled: boolean;
  workspaceId: string;
  /** The person picked a model, reasoning level, or speed. */
  onPolicyChosen: () => void;
}) {
  const context = useAppContext();
  const { simplified } = useSimplifiedInterface();
  // The simplified interface has one model policy (see
  // lib/simplified-interface-model), so there is nothing to pick.
  if (simplified) return null;
  return (
    <ModelPicker
      composer
      hasImageAttachments={hasImageAttachments}
      onOpenChange={(open) => {
        if (open) void modelCatalog.refresh();
      }}
      rows={modelCatalog.rows}
      model={context.model}
      keepVisible={
        modelCatalog.defaultSelection ? [modelCatalog.defaultSelection.model] : undefined
      }
      effort={context.reasoningEffort}
      latencyMode={context.latencyMode}
      disabled={disabled}
      loading={modelCatalog.loading}
      error={modelCatalog.error ?? policyError}
      menuSide="top"
      connectModelsHref={`/workspaces/${encodeURIComponent(workspaceId)}/settings?section=models`}
      claudeSubscriptionAvailable={context.clientConfig.claudeSubscriptionEnabled === true}
      antigravitySubscriptionAvailable={
        context.clientConfig.antigravitySubscriptionEnabled === true &&
        canConnectAntigravity(context.accessContext, workspaceId)
      }
      onModelChange={(model) => {
        onPolicyChosen();
        context.setModel(model);
      }}
      onEffortChange={(effort) => {
        onPolicyChosen();
        context.setReasoningEffort(effort);
      }}
      onLatencyModeChange={(latencyMode) => {
        onPolicyChosen();
        context.setLatencyMode(latencyMode);
      }}
    />
  );
}

/** When the new-chat repository menu last re-read each workspace's repositories. */
const repositoryMenuOpenReads = new Map<string, number>();

function workspaceRepositoryPickerProps(
  context: ReturnType<typeof useAppContext>,
  workspaceId: string,
  disabled: boolean,
  onConnectWorkspaceApp: () => void,
): RepositoryContextPickerProps {
  const githubSettingsUrl = `/workspaces/${encodeURIComponent(workspaceId)}/plugins?open=integration:github`;
  return {
    setupMode:
      context.githubStatus?.setupMode ??
      (context.clientConfig.productAccessMode === "managed" ? "platform" : "operator"),
    configured: context.githubStatus?.configured === true,
    status: context.githubStatus?.status ?? ("disabled" as const),
    installUrl: context.githubStatus?.installUrl ?? null,
    linkUrl: context.githubStatus?.linkUrl ?? null,
    installations: context.githubStatus?.installations ?? [],
    repositories: context.githubRepos,
    personalGitHubStatus: context.personalGitHubStatus,
    personalGitHubRepositories: context.personalGitHubRepositories,
    selectedPersonalGitHubRepoIds: context.selectedPersonalGitHubRepoIds,
    selectedPersonalGitHubRepoRefs: context.selectedPersonalGitHubRepoRefs,
    personalGitHubBusy: context.personalGitHubBusy,
    personalGitHubManageUrl: `${githubSettingsUrl}&github=personal`,
    githubSettingsUrl,
    groups: context.repositoryGroups,
    selectedRepoIds: context.selectedRepoIds,
    selectedRepoRefs: context.selectedRepoRefs,
    manualRepos: context.manualRepos,
    manualOpen: context.manualReposOpen,
    org: context.githubOrg,
    pending: context.busy || disabled,
    repoBusy: context.repoBusy,
    githubLoadFailed: context.githubStatusFailed && !context.githubCatalogReady,
    githubUpdateFailed: context.githubStatusFailed && context.githubCatalogReady,
    githubAppBusy: context.githubAppBusy,
    onRefresh: async () => {
      await Promise.all([
        context.refreshGitHub(workspaceId, undefined, { sync: true, userInitiated: true }),
        context.refreshPersonalGitHub(workspaceId, undefined, { userInitiated: true }),
      ]);
    },
    // Opening the menu re-reads the workspace's App repositories, which the
    // server keeps in line with GitHub (a repository just added there shows up).
    onOpenRefresh: async () => {
      if (context.repoBusy || context.githubStatus?.status !== "bound") return;
      const now = Date.now();
      if (
        now - (repositoryMenuOpenReads.get(workspaceId) ?? 0) <
        REPOSITORY_OPEN_REFRESH_COOLDOWN_MS
      )
        return;
      repositoryMenuOpenReads.set(workspaceId, now);
      await context.refreshGitHub(workspaceId);
    },
    onConnectPersonalGitHub: () => void context.connectPersonalGitHub(workspaceId),
    onTogglePersonalGitHubRepo: (repository) =>
      void context.togglePersonalGitHubRepository(workspaceId, repository),
    // Only All my repositories can use a repository found past the listed ones.
    ...(context.personalGitHubSelection?.allRepositoriesAccess &&
    context.personalGitHubStatus?.allRepositoriesAvailable !== false
      ? {
          onSearchPersonalGitHubRepositories: (query: string) =>
            context.searchPersonalGitHubRepositories(workspaceId, query),
        }
      : {}),
    onPersonalGitHubRefChange: (repositoryId: string, ref: string) =>
      context.setSelectedPersonalGitHubRepoRefs((current) => ({
        ...current,
        [repositoryId]: ref,
      })),
    onToggleRepo: context.toggleGitHubRepository,
    onRefChange: (repoId: number, ref: string) =>
      context.setSelectedRepoRefs((current) => ({ ...current, [repoId]: ref })),
    onLoadGitHubBranches: async (repository) => {
      const acceptedTransition = context.captureWorkspaceInvocation(workspaceId);
      if (!acceptedTransition) throw new Error("The workspace changed; refresh and try again.");
      const { listGitHubRepositoryBranches } = await import("@opengeni/sdk/github-repositories");
      const response = await listGitHubRepositoryBranches(
        context.client,
        workspaceId,
        repository.installationId,
        repository.id,
        { limit: 100 },
      );
      if (!context.ownsWorkspaceInvocation(workspaceId, acceptedTransition)) {
        throw new Error("The workspace changed; refresh and try again.");
      }
      return response.branches;
    },
    onLoadPersonalGitHubBranches: async (repository) => {
      const acceptedTransition = context.captureWorkspaceInvocation(workspaceId);
      if (!acceptedTransition) throw new Error("The workspace changed; refresh and try again.");
      const connectionId = context.personalGitHubStatus?.connection?.id;
      if (!connectionId) throw new Error("Connect your GitHub identity to load branches.");
      const { listPersonalGitHubRepositoryBranches } =
        await import("@opengeni/sdk/github-repositories");
      const response = await listPersonalGitHubRepositoryBranches(
        context.client,
        workspaceId,
        connectionId,
        repository.repositoryId,
        { limit: 100 },
      );
      if (!context.ownsWorkspaceInvocation(workspaceId, acceptedTransition)) {
        throw new Error("The workspace changed; refresh and try again.");
      }
      return response.branches;
    },
    onManualOpenChange: context.setManualReposOpen,
    onManualAdd: context.addManualRepository,
    onManualUpdate: (id: number, patch: Partial<RepoDraft>) =>
      context.setManualRepos((current) =>
        current.map((repo) => (repo.id === id ? { ...repo, ...patch } : repo)),
      ),
    onManualRemove: (id: number) =>
      context.setManualRepos((current) => current.filter((repo) => repo.id !== id)),
    onManualAttach: async (repository) => {
      const acceptedTransition = context.captureWorkspaceInvocation(workspaceId);
      if (!acceptedTransition) throw new Error("The workspace changed; try again.");
      const assertCurrent = () => {
        if (!context.ownsWorkspaceInvocation(workspaceId, acceptedTransition)) {
          throw new Error("The workspace changed; try again.");
        }
      };
      assertCurrent();
      return await attachManualRepository({
        repository,
        workspaceRepositories: context.githubRepos,
        personalRepositories: context.personalGitHubRepositories,
        selectWorkspaceRepository: (matched, ref) => {
          assertCurrent();
          context.setSelectedRepoIds((current) => {
            const next = new Set(current);
            next.add(matched.id);
            return next;
          });
          context.setSelectedRepoRefs((current) => ({
            ...current,
            [matched.id]: ref,
          }));
          context.setSelectedPersonalGitHubRepoIds(
            (current) =>
              new Set(
                [...current].filter(
                  (id) =>
                    context.personalGitHubRepositories
                      .find((candidate) => candidate.repositoryId === id)
                      ?.fullName.toLowerCase() !== matched.fullName.toLowerCase(),
                ),
              ),
          );
        },
        selectPersonalRepository: async (matched, ref) => {
          if (!(await context.ensurePersonalGitHubAuthority(workspaceId))) {
            throw new Error("Your GitHub identity could not be authorized for this workspace.");
          }
          assertCurrent();
          context.setSelectedRepoIds(
            (current) =>
              new Set(
                [...current].filter(
                  (id) =>
                    context.githubRepos
                      .find((candidate) => candidate.id === id)
                      ?.fullName.toLowerCase() !== matched.fullName.toLowerCase(),
                ),
              ),
          );
          context.setSelectedPersonalGitHubRepoIds((current) =>
            new Set(current).add(matched.repositoryId),
          );
          context.setSelectedPersonalGitHubRepoRefs((current) => ({
            ...current,
            [matched.repositoryId]: ref,
          }));
        },
        verifyPublicGitHubRepository: async (request) => {
          const { verifyPublicGitHubRepositoryRef } =
            await import("@opengeni/sdk/github-repositories");
          const verified = await verifyPublicGitHubRepositoryRef(
            context.client,
            workspaceId,
            request,
          );
          assertCurrent();
          return verified;
        },
        attach: (attached) => {
          assertCurrent();
          context.setManualRepos((current) =>
            current.map((candidate) => (candidate.id === attached.id ? attached : candidate)),
          );
        },
        remove: (id) => {
          assertCurrent();
          context.setManualRepos((current) => current.filter((candidate) => candidate.id !== id));
        },
      });
    },
    validationError: context.repositoryValidationError,
    onOrgChange: context.setGithubOrg,
    onStartGitHubApp: () => void context.startGitHubAppManifestFlow(workspaceId),
    onConnectWorkspaceApp,
  };
}

function WorkspaceRepositoryMenuBody({
  workspaceId,
  disabled,
  leading,
  catalogRefresh,
  onConnectWorkspaceApp,
}: {
  workspaceId: string;
  disabled: boolean;
  leading?: ReactNode | undefined;
  catalogRefresh: ReturnType<typeof useRepositoryCatalogRefresh>;
  onConnectWorkspaceApp: () => void;
}) {
  const context = useAppContext();
  return (
    <RepositoryContextMenuBody
      {...workspaceRepositoryPickerProps(context, workspaceId, disabled, onConnectWorkspaceApp)}
      {...catalogRefresh}
      {...(leading ? { leading } : {})}
    />
  );
}

// ── The promoted top-level compute target (the parent that gates the band) ────

type NewSessionPersonalResourceAccess = {
  names: string[];
  visibility: "private" | "workspace";
};

type FixedResourceCatalogRecovery = {
  error: boolean;
  refreshing: boolean;
  onRetry: () => void;
};

function ComputeTargetControl(props: {
  workspaceId: string;
  defaultSandboxBackend?: SandboxBackend | undefined;
  draft: SessionDraft;
  onChange: (draft: SessionDraft) => void;
  onComputeChange: (draft: SessionDraft) => void;
  disabled: boolean;
  personalResourceAccess: NewSessionPersonalResourceAccess;
  fleet: ReturnType<typeof useWorkspaceMachines>;
  machines: MachineView[];
  rigs: Rig[];
  workspaceDefaultRigId: string | null;
  catalogRecovery: FixedResourceCatalogRecovery;
  selectedChannelId: string | null;
  selectionHistory: NewSessionSelectionHistory;
}) {
  const { draft, onChange } = props;
  const { fleet, machines } = props;
  const selfhostedPrimary = props.defaultSandboxBackend === "selfhosted";
  // Managed-primary deployments keep Connected Machine opt-in and hide the
  // chooser when the fleet is empty. Selfhosted-primary deployments always show
  // the required machine path, including its honest unavailable state.
  const machineAvailabilityKey = machines
    .map((machine) => `${machine.sandboxId}:${machine.state}`)
    .join("\u0000");

  const selectedMachineSandboxId =
    draft.compute.kind === "machine" ? draft.compute.sandboxId : null;

  // A named machine stays selected when it disconnects or is removed. The
  // unavailable notice and submission gate require an explicit replacement.
  useEffect(() => {
    if (
      selfhostedPrimary &&
      draft.compute.kind === "machine" &&
      selectedMachineSandboxId === null &&
      !fleet.loading
    ) {
      const firstSelectableId = resolveSelectableMachineSandboxId(machines, null);
      if (firstSelectableId)
        onChange({
          ...draft,
          compute: {
            kind: "machine",
            sandboxId: firstSelectableId,
            folder: rememberedMachineFolder(
              props.selectionHistory,
              props.selectedChannelId,
              firstSelectableId,
            ),
          },
        });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selfhostedPrimary, fleet.loading, machineAvailabilityKey, selectedMachineSandboxId]);

  // A 404 means Connected Machines are off here, not a failure.
  const fleetLoadFailed =
    fleet.error != null && !(fleet.error instanceof OpenGeniApiError && fleet.error.status === 404);
  const attention = runsOnAttention({
    draft,
    machines,
    fleetLoadFailed,
    fleetLoading: fleet.loading,
  });

  // Where it runs is chosen with the Runs on chip above the message. Only what needs attention
  // shows under the composer: why Send waits on where it runs (with a retry
  // for a failed machine load), a catalog that couldn't be verified, and the
  // personal resources this chat will use.
  return (
    <>
      {attention ? (
        <div className="mt-3">
          <RunsOnNotice
            attention={attention}
            machines={machines}
            disabled={props.disabled}
            onRetryMachines={() => void fleet.refresh()}
            connectAction={
              <Button asChild variant="outline" size="sm">
                <Link
                  to="/workspaces/$workspaceId/machines"
                  params={{ workspaceId: props.workspaceId }}
                >
                  Connect a machine
                </Link>
              </Button>
            }
          />
        </div>
      ) : null}
      {props.catalogRecovery.error ? (
        <div role="alert" className="mt-3">
          <Notice
            tone="failed"
            title="Couldn’t verify the selected Sandbox Environment"
            action={
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={props.disabled || props.catalogRecovery.refreshing}
                onClick={props.catalogRecovery.onRetry}
              >
                Try again
              </Button>
            }
          >
            Try again to reload your available resources before starting this session.
          </Notice>
        </div>
      ) : null}
      <div className="mt-3">
        <PersonalResourceAccessInline access={props.personalResourceAccess} />
      </div>
    </>
  );
}

function PersonalResourceAccessInline(props: {
  access: NewSessionPersonalResourceAccess;
  embedded?: boolean | undefined;
}) {
  if (props.access.names.length === 0) return null;
  const content = (
    <p className="text-og-2xs text-og-fg-subtle">
      {props.access.names.join(", ")} will be available for your work in this session.
      {props.access.visibility === "workspace"
        ? " Results are visible to people who can access this chat."
        : null}
    </p>
  );
  return props.embedded ? (
    <div className="border-t border-og-border/70 px-3 py-2.5">{content}</div>
  ) : (
    <div className="px-0.5">{content}</div>
  );
}

/** One quiet line on the new-chat page of a Personal workspace: its chats are private. */
function PrivateWorkspaceNote() {
  return (
    <p className="mt-3 flex items-center gap-1.5 px-0.5 text-xs text-og-fg-muted">
      <LockIcon aria-hidden="true" className="size-3.5 shrink-0" />
      Private: only you can see chats here.
    </p>
  );
}
