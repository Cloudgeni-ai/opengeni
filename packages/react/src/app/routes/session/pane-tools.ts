import { stableJson } from "@opengeni/contracts";
import { useCallback, useMemo, useRef, useState } from "react";
import { pasteUploadsGate, usePasteChips } from "../../../hooks/use-file-attachments";
import type { MachineView } from "../../../machines";
import { uploadScopeForSession, useFileAttachments } from "../../../session";
import {
  sessionAdmissionReason,
  sessionAdmissionShowsMachineAccess,
} from "../../../session-admission-model";
import type { AppContextValue } from "../../app-context";
import type { ChatSendContext } from "../../components/capabilities/session-github-repositories";
import { useConnectionAccounts } from "../../components/capabilities/use-connection-accounts";
import type { SessionToolSelection } from "../../components/pickers";
import { useSessionRunsOn } from "../../components/session/sandbox-switcher";
import { currentSessionMachineAccess } from "../../components/session/session-machine-access-notice";
import { isPersonalWorkspace } from "../../lib/managed-self-context";
import { isPersonalMachine, moveChatToMachine } from "../../lib/move-chat-to-machine";
import { hasWorkspacePermission } from "../../lib/permissions";
import { personalMachineUseIntent } from "../../lib/personal-resource-attachments";
import {
  clientFirstPartyMcpToolPolicy,
  firstPartySessionToolOptionsFor,
  sessionPolicyPickerIds,
} from "../../lib/session-tools";
import { useFollowUpRepositories } from "../../lib/use-follow-up-repositories";
import type { SessionChatPaneProps } from "./pane-search";

/** Files, repositories, tools and the machine a message is sent with. */
export function usePaneTools({
  props,
  context,
}: {
  props: SessionChatPaneProps;
  context: AppContextValue;
}) {
  // Workspace-scoped: the provider (mounted on the workspace route) supplies
  // the workspaceId, so the hook needs no positional argument.
  const attachments = useFileAttachments({
    scope: uploadScopeForSession(props.session),
    // A paste still uploading when the person opens another chat comes back here.
    draftKey: props.session.id,
    // It uploads again only once this visit has confirmed who can see the chat.
    pasteUploadsReady: pasteUploadsGate(props.pasteScopeCurrent, props.pasteScopeReadFailed),
  });
  const composerAttachments = usePasteChips(attachments, props.pasteScopeCurrent);
  const repositories = useFollowUpRepositories(props.session, props.onConnectGitHubApp);
  const firstPartyToolOptions = firstPartySessionToolOptionsFor(
    clientFirstPartyMcpToolPolicy(context.clientConfig).allowed,
  );
  const selectableSessionMcpServers = context.toolMcpServers;
  const selectableToolIds = useMemo(
    () => selectableSessionMcpServers.map((server) => server.id),
    [selectableSessionMcpServers],
  );
  const policyToolIds = useMemo(
    () => sessionPolicyPickerIds(props.session, selectableToolIds, context.workspaceDefaultToolIds),
    [context.workspaceDefaultToolIds, props.session, selectableToolIds],
  );
  const [durableToolSelection, setDurableToolSelection] = useState<SessionToolSelection>(() => ({
    mcpServerIds: new Set(policyToolIds),
    firstPartyToolIds: new Set(props.session.firstPartyMcpTools),
  }));
  const [durableToolsSnapshot, setDurableToolsSnapshot] = useState(props.session);
  const durableToolsSaveInFlight = useRef(false);
  const [durableToolsHydrated, setDurableToolsHydrated] = useState(false);
  const durableToolsSessionId = useRef(props.session.id);
  const [durableToolsSaving, setDurableToolsSaving] = useState(false);
  const [durableToolsError, setDurableToolsError] = useState<string | null>(null);
  const [connectorCustomizingOverride, setConnectorCustomizingOverride] = useState<boolean | null>(
    null,
  );
  // "+" > Runs on: the compute this chat runs on and the machines it can move to.
  const runsOn = useSessionRunsOn(props.session.id, props.session.sandboxBackend);
  const machineAccess = currentSessionMachineAccess(
    runsOn.fleet.sessionMachineAccess,
    props.session.activeSandboxId,
  );
  // The chat is shared with other people in the workspace, so the owner of
  // the personal machine it runs on gets a heads-up that they see the work on
  // it. A Personal workspace has nobody else in it.
  const sharedChat =
    props.session.tenancy?.visibility === "workspace" &&
    !isPersonalWorkspace(
      context.workspaces.find((candidate) => candidate.id === props.session.workspaceId) ?? null,
      context.managedSelfContext,
    );
  // While the owner is asked to allow the machine, the blocked-message notice
  // says the workspace will see the work, so the heads-up would repeat it.
  const ownerAskedToAllow =
    machineAccess?.isOwner === true &&
    sessionAdmissionShowsMachineAccess(sessionAdmissionReason(props.session), machineAccess);
  const showMachineAccess =
    machineAccess !== null && (!machineAccess.isOwner || (sharedChat && !ownerAskedToAllow));
  const connectionAccounts = useConnectionAccounts(
    context.client,
    {
      id: props.session.id,
      workspaceId: props.session.workspaceId,
      selectedIds: [...durableToolSelection.mcpServerIds],
    },
    context.workspaceCapabilityCatalog,
    context.accessContext === null
      ? null
      : hasWorkspacePermission(
          context.accessContext,
          props.session.workspaceId,
          "connections:read",
        ),
  );
  // A conversation card's human attach is an ordinary Send. It reads the
  // composer's policy, control and account choices at click time.
  const chatSendContext = useRef<ChatSendContext>({
    blocked: null,
    awaitingHuman: false,
    extras: {},
  });
  const readChatSendContext = useCallback(() => chatSendContext.current, []);
  // "+" > Runs on: moving onto the person's own machine is their consent to use
  // it here, so it goes through the same move as the machine card (repoint, then
  // a message that carries that consent). Other machines only repoint.
  const runsOnAttach = runsOn.fleet.attach;
  const runsOnPreviousSandboxId = runsOn.fleet.activeSandboxId;
  // While the chat runs on the person's own machine (only its owner sees it in
  // their list), each message renews their consent for this chat, so a chat
  // whose move message never landed recovers on the next ordinary Send. The
  // session's own pointer must agree, so a move the agent or another tab made
  // since the last machine poll doesn't send consent for a machine it left.
  const runsOnActiveMachineConsent =
    runsOn.activeMachine &&
    isPersonalMachine(runsOn.activeMachine) &&
    runsOn.activeMachine.sandboxId === props.session.activeSandboxId
      ? personalMachineUseIntent(props.session.tenancy)
      : undefined;
  const runsOnCanMessage =
    context.accessContext === null ||
    context.accessContext === undefined ||
    hasWorkspacePermission(context.accessContext, props.session.workspaceId, "sessions:control");
  const reloadSessionAfterMachineChange = props.onReloadSession;
  // A saved message approved for another of the person's machines already
  // carries that machine's consent, so moving the chat back only repoints it
  // (no "use this machine" message); the notice rechecks and re-reads right after.
  const moveSavedMessage = runsOnAttach;
  const moveRunsOn = useCallback(
    async (machine: MachineView): Promise<string | null> => {
      if (!isPersonalMachine(machine)) {
        if (!(await runsOnAttach(machine.sandboxId)))
          return "The machine change could not be confirmed. Try refreshing the machine list.";
        await reloadSessionAfterMachineChange();
        return null;
      }
      const result = await moveChatToMachine({
        machine,
        chat: readChatSendContext(),
        canMessage: runsOnCanMessage,
        previousSandboxId: runsOnPreviousSandboxId,
        attach: runsOnAttach,
        sendMessage: (message) =>
          context.client.sendMessage(props.session.workspaceId, props.session.id, message),
      });
      if (result.moved) await reloadSessionAfterMachineChange();
      return result.moved
        ? null
        : (result.reason ??
            "The machine change could not be confirmed. Refresh the machine list and try again.");
    },
    [
      context.client,
      props.session.id,
      props.session.workspaceId,
      reloadSessionAfterMachineChange,
      readChatSendContext,
      runsOnAttach,
      runsOnCanMessage,
      runsOnPreviousSandboxId,
    ],
  );
  // Session reads return a new resources array; keep the identity while the
  // contents match so timeline renderers keyed on it do not reset.
  const sessionResourcesKey = stableJson(props.session.resources);
  // eslint-disable-next-line react-hooks/exhaustive-deps -- keyed by content
  const stableSessionResources = useMemo(() => props.session.resources, [sessionResourcesKey]);
  // Every message's renderer holds this, so it stays the same function and
  // calls the newest reads; a new one would redraw the whole conversation.
  const afterSetupReads = useRef({ reload: props.onReloadSession, accounts: connectionAccounts });
  afterSetupReads.current = { reload: props.onReloadSession, accounts: connectionAccounts };
  const afterConnectionSetup = useCallback(async () => {
    await afterSetupReads.current.reload();
    await afterSetupReads.current.accounts.refresh();
  }, []);

  return {
    attachments,
    composerAttachments,
    repositories,
    firstPartyToolOptions,
    selectableSessionMcpServers,
    selectableToolIds,
    durableToolSelection,
    setDurableToolSelection,
    durableToolsSnapshot,
    setDurableToolsSnapshot,
    durableToolsSaveInFlight,
    durableToolsHydrated,
    setDurableToolsHydrated,
    durableToolsSessionId,
    durableToolsSaving,
    setDurableToolsSaving,
    durableToolsError,
    setDurableToolsError,
    connectorCustomizingOverride,
    setConnectorCustomizingOverride,
    runsOn,
    machineAccess,
    sharedChat,
    showMachineAccess,
    connectionAccounts,
    chatSendContext,
    readChatSendContext,
    runsOnActiveMachineConsent,
    runsOnCanMessage,
    moveSavedMessage,
    moveRunsOn,
    stableSessionResources,
    afterConnectionSetup,
  };
}

export type PaneTools = ReturnType<typeof usePaneTools>;
