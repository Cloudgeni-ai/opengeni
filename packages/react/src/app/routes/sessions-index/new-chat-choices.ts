import { useCallback, useEffect, useRef, useState } from "react";
import {
  newChatAgentAudience,
  newChatPasteUploadsGate,
  newChatProjectAudience,
} from "../../../hooks/use-file-attachments";
import { type AppContextValue, useLatestCallback } from "../../app-context";
import type { SessionToolSelection } from "../../components/pickers";
import type { PendingFirstMessage } from "../../components/session/pending-first-message";
import { useComposerAgent } from "../../lib/composer-agent";
import {
  addsConnectorOutsideDefaults,
  changedConnectorExclusions,
  defaultConnectorSelection,
} from "../../lib/composer-connectors";
import type { NewSessionCreateFailure } from "../../lib/composer-send-blocking";
import type { CreditRefusalRecord } from "../../lib/model-access";
import {
  useDeselectMissingProject,
  useOnlyMeProjectAudience,
} from "../../lib/only-me-project-audience";
import type { SessionDraft } from "../../lib/session-create";
import {
  NO_SESSION_USAGE_LIMIT,
  type SessionUsageLimitDraft,
  sessionUsageLimitCapability,
} from "../../lib/session-usage-limit";
import { toast } from "../../lib/toast";
import {
  newSessionProjectSelection,
  nextNewSessionProjectLaunchIntent,
  resolveAmbientNewSessionProjectChannelId,
} from "../sessions-index-hydration";
import type { CreatedSessionRouteAuthority } from "../sessions-index-submission";
import { type NewChatContext, useCommitSynchronousEffect } from "./new-chat-context";
import type { NewChatResources } from "./new-chat-resources";

/** The connectors, project, audience and agent chosen for the new chat. */
export function useNewChatChoices({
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

export type NewChatChoices = ReturnType<typeof useNewChatChoices>;
