import { type ReactNode, useEffect, useState } from "react";
import type { AppContextValue } from "../../app-context";
import { ConsoleComposer } from "../../components/Composer";
import {
  featuredReadyMade,
  newSessionHoldsHeading,
  newSessionSuggestsAgents,
  useReadyMadeOffers,
} from "../../components/agents/agent-setup-offers";
import { ComposerAgentChip } from "../../components/agents/composer-agent-chip";
import {
  RunsOnMenuBody,
  VisibilityMenuBody,
  hasRunsOnChoices,
  hasVisibilityChoice,
  runsOnSummary,
  visibilitySummary,
} from "../../components/session/new-session-settings-menu";
import {
  type SessionSetupSetting,
  runsOnSetupIcon,
  visibilitySetupIcon,
} from "../../components/session/new-session-setup-strip";
import { PendingFirstMessageView } from "../../components/session/pending-first-message";
import { useEmbedded } from "../../lib/app-host";
import { AGENT_ONLY_ME_CHAT } from "../../lib/composer-agent";
import { modelUsesCredits } from "../../lib/model-policy";
import { hasAccountPermission, hasWorkspacePermission } from "../../lib/permissions";
import type { NewChatChoices } from "./new-chat-choices";
import {
  type AgentSuggestionsView,
  type NewChatContext,
  loadAgentSuggestions,
} from "./new-chat-context";
import type { NewChatDraft } from "./new-chat-draft";
import type { NewChatLaunch } from "./new-chat-launch";
import type { NewChatReadiness } from "./new-chat-readiness";
import type { NewChatResources } from "./new-chat-resources";

/** The setup rows and suggestions around the composer. */
export function useNewChatParts({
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
  const { attachments, newSessionDraft, cannotStart } = draftState;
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
  const setupDisabled = busy || newSessionDraft.loading || cannotStart;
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

export type NewChatParts = ReturnType<typeof useNewChatParts>;
