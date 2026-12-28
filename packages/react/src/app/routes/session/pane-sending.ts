import { resolveWorkspaceBusySend } from "@opengeni/contracts";
import { type Dispatch, type SetStateAction, useCallback, useMemo } from "react";
import { useQueuedPromptRecall } from "../../../hooks/use-queued-prompt-recall";
import { isModelUnavailableSubmissionError } from "../../../lib/format";
import {
  useComposerWithStreamState,
  withConnectionWait,
} from "../../../lib/use-calm-service-failure";
import { useComposer } from "../../../session";
import { promptSendDestination, sessionAdmissionBlocked } from "../../../session-status-model";
import type { AppContextValue } from "../../app-context";
import { sessionReadOnlyArchive } from "../../components/session/session-retention";
import { useBrowserAccountBridgeBlocker } from "../../lib/browser-account-bridge";
import { isTerminalSessionStatus } from "../../lib/events";
import { isPersonalWorkspace } from "../../lib/managed-self-context";
import { type CreditRefusalRecord, creditRefusalRecord } from "../../lib/model-access";
import { useAccessRecheck } from "../../lib/composer-send-blocking";
import {
  hasAccountPermission,
  hasWorkspacePermission,
  lacksWorkspacePermission,
} from "../../lib/permissions";
import { personalMachineUseIntent } from "../../lib/personal-resource-attachments";
import { useShowPurchasePrompts } from "../../lib/purchase-presentation";
import { type SessionSendState, useSessionSendGate } from "../../lib/session-composer-readiness";
import { noteTurnFailureAction } from "../../lib/turn-failure-actions";
import {
  useFixedRigScope,
  usePersonalResourceAttachment,
} from "../../lib/use-personal-resource-attachment";
import type { WorkspaceModelCatalogState } from "../../lib/use-workspace-model-catalog";
import { refusedModelId } from "./pane-model-choice";
import type { SessionChatPaneProps } from "./pane-search";
import type { PaneTools } from "./pane-tools";
import { withHostMessageContext } from "./route-session";

/** The composer and what may hold a message back. */
export function usePaneSending({
  tools,
  props,
  context,
  hostMessageContext,
  modelCatalog,
  terminal,
  setModelPickerSession,
  setRefusedModel,
  setCreditRefusal,
}: {
  tools: PaneTools;
  props: SessionChatPaneProps;
  context: AppContextValue;
  hostMessageContext: (() => string | undefined) | undefined;
  modelCatalog: WorkspaceModelCatalogState;
  terminal: boolean;
  setModelPickerSession: Dispatch<SetStateAction<string | null>>;
  setRefusedModel: Dispatch<SetStateAction<{ sessionId: string; model: string } | null>>;
  setCreditRefusal: Dispatch<SetStateAction<CreditRefusalRecord<{ sessionId: string }> | null>>;
}) {
  const {
    attachments,
    repositories,
    durableToolsSaveInFlight,
    durableToolsHydrated,
    durableToolsSaving,
    machineAccess,
    connectionAccounts,
    chatSendContext,
    runsOnActiveMachineConsent,
  } = tools;

  // Send's guard; whether the model choice can run is worked out below from
  // the composer's own policy (see useSessionSendGate).
  const sendGate = useSessionSendGate();
  const workspace =
    context.workspaces.find((candidate) => candidate.id === props.session.workspaceId) ?? null;
  const loadSkillReview = useCallback(
    (reference: NonNullable<import("@opengeni/sdk").HumanInputQuestion["skillReview"]>) =>
      context.client.readWorkspaceSkill(
        props.session.workspaceId,
        reference.skillId,
        reference.revisionId,
      ),
    // A browser-account switch must discard the previous actor's loaded preview
    // even when the SDK client instance and workspace remain unchanged.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [context.client, props.session.workspaceId, context.accessContext.subjectId],
  );
  const fixedResourceCatalogEnabled = props.session.sandboxBackend !== "selfhosted";
  const fixedRigScope = useFixedRigScope(
    context.client,
    workspace?.id ?? null,
    props.session.rigId,
    fixedResourceCatalogEnabled &&
      hasWorkspacePermission(context.accessContext, props.session.workspaceId, "rigs:use"),
  );
  const personalAttachment = usePersonalResourceAttachment({
    client: context.client,
    authMode: context.clientConfig.auth.mode,
    authSession: context.authSession,
    accessSubjectId: context.accessContext.subjectId,
    accessContext: context.accessContext,
    managedSelfContext: context.managedSelfContext,
    workspace,
    session: props.session,
    enabled: props.session.sandboxBackend !== "selfhosted",
    fixed: {
      rigId: props.session.rigId,
      rigScope: fixedRigScope,
      connectedMachine: null,
    },
    personalWorkspaceTarget: isPersonalWorkspace(workspace, context.managedSelfContext),
    onReloadSession: props.onReloadSession,
  });
  // Someone who may only read the chat sees that before they type.
  const cannotSend = lacksWorkspacePermission(
    context.accessContext,
    props.session.workspaceId,
    "sessions:control",
  );
  useAccessRecheck(cannotSend && !terminal, context.refreshPrincipalAccess);
  const sendState: SessionSendState = {
    noPermission: cannotSend,
    uploadPending: attachments.hasUnresolved,
    repositoryError: repositories.error,
    personalDecision:
      personalAttachment.requiresDecision || connectionAccounts.requiresAccountChoice,
    machineAccessDenied: machineAccess !== null && !machineAccess.isOwner,
    loading:
      durableToolsSaving ||
      durableToolsSaveInFlight.current ||
      !durableToolsHydrated ||
      personalAttachment.loading ||
      personalAttachment.refreshing ||
      connectionAccounts.loading,
    loadFailed:
      connectionAccounts.error === null
        ? false
        : connectionAccounts.accessDenied
          ? "denied"
          : connectionAccounts.unavailable
            ? "reconnecting"
            : "failed",
  };
  const composerSendBlocker = () => sendGate.blocker(sendState);
  const workspaceAccountId = context.workspaces.find(
    (candidate) => candidate.id === props.session.workspaceId,
  )?.accountId;
  const showPurchasePrompts = useShowPurchasePrompts();
  const canBuyCredits =
    showPurchasePrompts &&
    context.clientConfig.billingMode === "stripe" &&
    Boolean(workspaceAccountId) &&
    hasAccountPermission(context.accessContext, workspaceAccountId ?? "", "billing:manage");
  const composer = useComposer(props.session.id, {
    canBuyCredits,
    events: props.events,
    sendExtras: () => ({
      ...withHostMessageContext(hostMessageContext, props.messageContext),
      resources: [...attachments.readyResources, ...repositories.pendingResources],
      connectionAccounts: [
        ...connectionAccounts.selections,
        ...(repositories.pendingResources.some(
          (resource) =>
            resource.kind === "repository" && resource.connectionType === "github_personal",
        ) && context.personalGitHubAuthority
          ? [context.personalGitHubAuthority]
          : []),
      ],
      ...(personalAttachment.intent
        ? { personalResourceAttachment: personalAttachment.intent }
        : runsOnActiveMachineConsent
          ? { personalResourceAttachment: runsOnActiveMachineConsent }
          : {}),
    }),
    sendBlocked: () => composerSendBlocker() !== null,
    effectiveControl: props.queue.effectiveControl ?? props.session.effectiveControl,
    sendDestination: () =>
      promptSendDestination({
        status: props.session.status,
        activeTurnId: props.session.activeTurnId,
        queuedPrompts: props.queue.queue.length,
        admissionBlock: props.session.admissionBlock,
      }),
    busySend: resolveWorkspaceBusySend(workspace?.settings),
    ...(props.initialDraft ? { initialDraft: props.initialDraft } : {}),
    // The console always offers the other choice beside Send.
    offerQueue: true,
    // The console shows sub-chats and commands, so a Stop that would also
    // end them says how many and asks first.
    confirmStopBeyondReply: true,
    // Send and Steer are acknowledged locally: the message leaves the box
    // when it is shown. Clear only resources captured in that immutable
    // operation; later additions belong to the next draft, while retry keeps
    // the original resource refs in the failed bubble.
    onSubmitted: (_text, input) => {
      noteTurnFailureAction("send_message");
      attachments.removeReadyFiles(
        (input.resources ?? []).flatMap((resource) =>
          resource.kind === "file" ? [resource.fileId] : [],
        ),
      );
      repositories.commitSent(input.resources ?? []);
    },
    // Recovered sends do not pass through onSubmitted. Keep the host-owned
    // upload/repository queue in sync once those inputs are accepted too;
    // the immutable input snapshot preserves later additions.
    onSent: (_text, input) => {
      setCreditRefusal(null);
      attachments.removeReadyFiles(
        (input.resources ?? []).flatMap((resource) =>
          resource.kind === "file" ? [resource.fileId] : [],
        ),
      );
      repositories.commitSent(input.resources ?? []);
      personalAttachment.onAccepted(input);
    },
    onDeliveryError: (error, input, delivery) => {
      personalAttachment.onDeliveryError(error, input, delivery);
      connectionAccounts.onSelectionError(error);
      // Retrying cannot help: re-read the catalog so the composer offers a
      // replacement, and open the picker so the next step is visible.
      if (isModelUnavailableSubmissionError(error)) {
        const refused = refusedModelId(error, input);
        if (refused) setRefusedModel({ sessionId: props.session.id, model: refused });
        void modelCatalog.refresh();
        setModelPickerSession(props.session.id);
      }
      // Re-read funding so the notice and picker name what the credit covers now.
      const refusal = creditRefusalRecord(
        error,
        { sessionId: props.session.id },
        refusedModelId(error, input) ?? props.session.model,
      );
      if (refusal) {
        setCreditRefusal(refusal);
        void modelCatalog.refresh();
      }
    },
    // An account that stopped working since the chat loaded: send again once
    // without it, never with another account in its place.
    reviseRefusedAccounts: (error, input) =>
      connectionAccounts.reviseRefusedAccounts(error, input.connectionAccounts),
  });
  // A dropped event stream, or the chat's accounts read failing the same way,
  // shows the composer's one connection line while it reconnects; it says
  // "updating" only when Opengeni signals an update.
  const accountsReconnecting = sendState.loadFailed === "reconnecting";
  const accountsMaintenance = connectionAccounts.maintenance;
  const composerWithAccounts = useMemo(
    () =>
      withConnectionWait(composer, [
        { unavailable: accountsReconnecting, maintenance: accountsMaintenance },
      ]),
    [accountsMaintenance, accountsReconnecting, composer],
  );
  const composerView = useComposerWithStreamState(
    composerWithAccounts,
    props.connectionState,
    props.initialLoading,
    props.serviceUpdating,
  );
  const queuedRecall = useQueuedPromptRecall({
    queue: props.queue,
    composer,
    subjectId: context.accessContext.subjectId,
    enabled: !terminal,
  });
  useBrowserAccountBridgeBlocker(`session-composer:${props.session.id}`, () => {
    if (attachments.hasUnresolved) {
      return {
        id: "ignored",
        label: "A file upload is not settled",
        detail: "Wait for the upload or remove it before changing accounts.",
      };
    }
    if (composer.sending || composer.draftSaving || durableToolsSaving) {
      return {
        id: "ignored",
        label: "A session mutation is still running",
        detail: "Wait for the current save or send to finish.",
      };
    }
    return composer.hasDraftContent()
      ? {
          id: "ignored",
          label: "This session has an unsent draft",
          detail: "Continuing clears the account-bound composer state.",
        }
      : null;
  });
  chatSendContext.current = {
    blocked: sessionReadOnlyArchive(props.session)
      ? "This chat is archived. Continue in a new chat to use a repository."
      : isTerminalSessionStatus(props.session.status)
        ? "This chat has ended. Start a new chat to use a repository."
        : connectionAccounts.requiresAccountChoice
          ? "Choose an account for this chat's connected tools in the composer first."
          : personalAttachment.requiresDecision
            ? "Finish the personal access choice in the composer first."
            : null,
    awaitingHuman:
      props.session.status === "requires_action" && !sessionAdmissionBlocked(props.session),
    // Moving the chat onto the person's own machine turns it on in this workspace.
    personalMachineIntent: personalMachineUseIntent(props.session.tenancy, "always"),
    extras: {
      ...(composer.sendPolicy ?? {}),
      ...((props.queue.effectiveControl ?? props.session.effectiveControl)?.controlEtag
        ? {
            controlEtag: (props.queue.effectiveControl ?? props.session.effectiveControl)!
              .controlEtag,
          }
        : {}),
      ...(connectionAccounts.selections.length > 0
        ? { connectionAccounts: connectionAccounts.selections }
        : {}),
    },
  };

  return {
    sendGate,
    workspace,
    loadSkillReview,
    personalAttachment,
    sendState,
    /** The message box and its controls are off: the chat ended or the person may only read it. */
    composerLocked: terminal || cannotSend,
    composerSendBlocker,
    workspaceAccountId,
    showPurchasePrompts,
    canBuyCredits,
    composer,
    composerView,
    queuedRecall,
  };
}

export type PaneSending = ReturnType<typeof usePaneSending>;
