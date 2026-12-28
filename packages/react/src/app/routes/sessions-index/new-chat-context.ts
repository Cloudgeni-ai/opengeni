import {
  currentAgentLearningToolSelection,
  resolveWorkspaceAgentDefaults,
  resolveWorkspaceSessionToolDefaults,
} from "@opengeni/contracts";
import type { NewSessionSelectionHistory } from "@opengeni/sdk";
import { lazy, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useChannels } from "../../../hooks/use-channels";
import type { AppContextValue } from "../../app-context";
import { useConnectionAccounts } from "../../components/capabilities/use-connection-accounts";
import { useGitHubAppConnectLauncher } from "../../components/github-app-connect-launcher";
import type { ProjectAudience } from "../../components/rail/channel-create-dialog";
import {
  type AgentCapabilityDraft,
  capabilityAvailability,
  draftFromRequest,
  requestFromDraft,
  workspaceAgentDefaultsDraft,
} from "../../lib/agent-capabilities";
import { useAgents } from "../../lib/agents";
import { type ComposerLaunchSearch, composerLaunchAgentId } from "../../lib/composer-launch";
import { isPersonalWorkspace } from "../../lib/managed-self-context";
import { useNavigate } from "../../lib/navigation";
import { hasWorkspacePermission } from "../../lib/permissions";
import { type SessionDraft, emptySessionDraft } from "../../lib/session-create";
import {
  clientFirstPartyMcpToolPolicy,
  firstPartySessionToolOptionsFor,
} from "../../lib/session-tools";
import { useRepositoryCatalogRefresh } from "../../lib/use-follow-up-repositories";
import { useWorkspaceModelCatalog } from "../../lib/use-workspace-model-catalog";
import { initialNewSessionProjectLaunchIntent } from "../sessions-index-hydration";

export const useCommitSynchronousEffect =
  typeof window === "undefined" ? useEffect : useLayoutEffect;

export const EmptyCreditsNotice = lazy(() =>
  import("../../components/credit-required-prompt").then((module) => ({
    default: module.EmptyCreditsNotice,
  })),
);

export const CreditTopupPrompt = lazy(() =>
  import("../../components/credit-required-prompt").then((module) => ({
    default: module.CreditRequiredPrompt,
  })),
);

export type AgentSuggestionsView =
  typeof import("../../components/agents/new-session-agent-suggestions").NewSessionAgentSuggestions;

export const loadAgentSuggestions = () =>
  import("../../components/agents/new-session-agent-suggestions").then(
    (module) => module.NewSessionAgentSuggestions,
  );

/** The workspace's tools, models, projects and agents a new chat can start from. */
export function useNewChatContext({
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
      // Old names in a saved list become today's, as the server reads it.
      configuredToolDefaults?.firstPartyMcpTools
        ? currentAgentLearningToolSelection(configuredToolDefaults.firstPartyMcpTools).filter(
            (tool) => firstPartyMcpToolPolicy.allowed.includes(tool),
          )
        : firstPartyMcpToolPolicy.default,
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

export type NewChatContext = ReturnType<typeof useNewChatContext>;
