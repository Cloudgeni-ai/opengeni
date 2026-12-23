import type { NewSessionDraft, NewSessionSelectionHistory } from "@opengeni/sdk";
import { useCallback, useEffect, useMemo } from "react";
import { newChatSavedDraftStatus, usePasteChips } from "../../../hooks/use-file-attachments";
import { userErrorText } from "../../../ui/api-error";
import { type AppContextValue, useLatestCallback } from "../../app-context";
import { useDraftAttachments } from "../../components/Composer";
import { agentAvatar } from "../../lib/agent-avatar";
import {
  defaultConnectorSelection,
  newSessionConnectorCustomizeState,
} from "../../lib/composer-connectors";
import {
  type CreateComposerFocusIntent,
  FOCUS_CREATE_COMPOSER_EVENT,
} from "../../lib/create-composer-focus";
import { isMachineComputeSelectable } from "../../lib/machine-selectability";
import {
  fitToolPolicyToAgentCapabilities,
  isSessionDraftComputeReady,
  newChatVisibilityFromDraft,
  newSessionDraftOptionsFromSessionDraft,
  sessionDraftFromNewSessionDraftOptions,
} from "../../lib/session-create";
import {
  newSessionDraftToolPolicy,
  rehydrateRepositoryResources,
  repositorySelectionFromResources,
  selectableSessionMcpServerIds,
} from "../../lib/session-tools";
import { toast } from "../../lib/toast";
import { isTransientServiceFailure } from "../../lib/transient-retry";
import { type NewSessionDraftEditable, useNewSessionDraft } from "../../lib/use-new-session-draft";
import { initialWorkspaceMachineCompute } from "../../lib/workspace-default-machine";
import {
  hydratedNewSessionProjectProvenancePresent,
  nextFocusedNewSessionProjectLaunchIntent,
  resolveHydratedNewSessionProjectSelection,
} from "../sessions-index-hydration";
import type { NewChatChoices } from "./new-chat-choices";
import type { NewChatContext } from "./new-chat-context";
import type { NewChatResources } from "./new-chat-resources";

/** Keeping the unsent message and choices, here and on the person's other devices. */
export function useNewChatDraft({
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

export type NewChatDraft = ReturnType<typeof useNewChatDraft>;

/**
 * Send was refused as a draft conflict. Only a draft that really moved on
 * since this Send saved it was changed somewhere else (another tab, window or
 * device); otherwise nothing is known to have changed it.
 */
export function draftConflictDuringSendText(changedElsewhere: boolean): string {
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
export function reportDraftSaveFailure(draft: {
  conflict: Error | null;
  currentError: () => Error | null;
}): void {
  const error = draft.currentError();
  if (isTransientServiceFailure(error)) return;
  toast.error("Couldn't save the draft", {
    description: draftSaveFailureText({ conflict: draft.conflict, error }),
  });
}
