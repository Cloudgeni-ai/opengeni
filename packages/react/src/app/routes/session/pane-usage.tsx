import { type Dispatch, type SetStateAction, useEffect, useMemo, useRef, useState } from "react";
import { sessionDisplayStatus } from "../../../session-status-model";
import { userErrorText } from "../../../ui/api-error";
import type { AppContextValue } from "../../app-context";
import {
  stopOwnLoginsHere,
  turnOnOwnLoginsHere,
} from "../../components/capabilities/own-login-turned-on";
import {
  OwnLoginsSharedHeadsUp,
  ownLoginLogoResolver,
  ownLoginsInUse,
} from "../../components/capabilities/own-logins-shared-heads-up";
import {
  type CodexUsageChoice,
  CodexUsageNotice,
  ModelSwitchHeadsUp,
} from "../../components/session/codex-usage-notice";
import { OwnAccountWaitNotice } from "../../components/session/own-account-wait-notice";
import { PinnedAccountWaitNotice } from "../../components/session/pinned-account-wait-notice";
import {
  CONTEXT_CHECKPOINT_EVENT_TYPES,
  codexUsageContinueAtResetAction,
  codexUsageContinuesAtReset,
  codexUsageResetText,
  codexUsageResetsAt,
  latestCheckpointIsCompaction,
  modelSwitchHeadsUpText,
  needsModelSwitchHeadsUp,
} from "../../lib/codex-model-switch";
import { isPersonalWorkspace } from "../../lib/managed-self-context";
import { othersWaitingTurn } from "../../lib/own-account-wait";
import { pinnedAccountWait } from "../../lib/pinned-account-wait";
import { sessionTimelineEmptyStateCopy } from "../../lib/session-empty-state";
import { isCodexProductModel } from "../../lib/session-model";
import { subscriptionAccountProvider } from "../../lib/subscription-provider";
import {
  latestTurnFailedOnUsageLimit,
  turnFailedOnCodexUsage,
  unavailableModelName,
} from "../../lib/unavailable-session-model";
import {
  currentCapacityWait,
  usageLimitHeadline,
  usageLimitWait,
  waitEventProvider,
} from "../../lib/usage-limit-wait";
import { useCodexUsageModelSwitch } from "../../lib/use-codex-usage-model-switch";
import type { PaneDelivery } from "./pane-delivery";
import type { PaneModelChoice } from "./pane-model-choice";
import type { SessionChatPaneProps } from "./pane-search";
import type { PaneSending } from "./pane-sending";
import type { PaneTools } from "./pane-tools";

/** Waiting for a usage limit, continuing after it and switching account or model. */
export function usePaneUsage({
  tools,
  sending,
  modelChoice,
  delivery,
  props,
  context,
  readOnlyArchive,
  terminal,
  setModelPickerSession,
}: {
  tools: PaneTools;
  sending: PaneSending;
  modelChoice: PaneModelChoice;
  delivery: PaneDelivery;
  props: SessionChatPaneProps;
  context: AppContextValue;
  readOnlyArchive: {
    state: "archived" | "archiving";
    archivedAt: string | null;
    restoring?: true | undefined;
  } | null;
  terminal: boolean;
  setModelPickerSession: Dispatch<SetStateAction<string | null>>;
}) {
  const { connectionAccounts, readChatSendContext } = tools;
  const { workspace, composer } = sending;
  const {
    failureTurnId,
    retryHasRetainedTurn,
    retryFailedSession,
    model,
    reasoningEffort,
    latencyMode,
    selectedPolicyRow,
  } = modelChoice;
  const { admissionControl, timelineWithStartup, pinnedConnectionCard } = delivery;

  const timelineItems = useMemo(
    () =>
      pinnedConnectionCard
        ? timelineWithStartup.filter((item) => item !== pinnedConnectionCard)
        : timelineWithStartup,
    [pinnedConnectionCard, timelineWithStartup],
  );
  const timelineEmptyStateCopy = sessionTimelineEmptyStateCopy(
    sessionDisplayStatus(props.session),
    readOnlyArchive === null &&
      (props.queue.effectiveControl ?? props.session.effectiveControl).state === "paused",
  );

  // Slash-command palette context: the operator controls (/goal, /clear,
  // /compact, /help) act on THIS session. Permissions come from the workspace
  // grant so the palette hides commands the operator can't run.
  const workspacePermissions = useMemo(
    () =>
      context.accessContext.workspaceGrants.find(
        (grant) => grant.workspaceId === props.session.workspaceId,
      )?.permissions ?? [],
    [context.accessContext.workspaceGrants, props.session.workspaceId],
  );
  const canControl = workspacePermissions.includes("sessions:control");
  // The active turn may wait for another provider than the chat's model: an
  // earlier or scheduled run keeps the model it started with.
  const capacityWait = useMemo(
    () => currentCapacityWait(props.session, props.events),
    [props.session, props.events],
  );
  const usageWait = useMemo(
    () => usageLimitWait(props.session, props.events),
    [props.session, props.events],
  );
  // A ChatGPT/Codex plan out of usage blocks this chat's Codex model. The
  // chat can wait for the reset, or switch to any model in place (a Codex
  // remote compaction chat rebuilds its context for it) and carry on.
  const codexUsageBlocked =
    isCodexProductModel(props.session.model) &&
    (props.session.status === "waiting_capacity"
      ? capacityWait !== null && waitEventProvider(capacityWait) === "codex"
      : props.session.status === "failed"
        ? turnFailedOnCodexUsage(
            { code: props.failure?.failureCode, turnId: failureTurnId },
            props.events,
          )
        : props.session.status === "idle" && latestTurnFailedOnUsageLimit(props.events));
  const codexUsageChoices = codexUsageBlocked && canControl;
  const codexUsageResetsAtValue = useMemo(
    () => (codexUsageChoices ? codexUsageResetsAt(props.events) : null),
    [codexUsageChoices, props.events],
  );
  const [usageContinuationState, setUsageContinuation] = useState<{
    sessionId: string;
    pending: boolean;
    error: string | null;
  } | null>(null);
  // One continuation at a time, even for two calls within one render.
  const usageContinuationInFlight = useRef(false);
  const usageContinuation =
    usageContinuationState?.sessionId === props.session.id ? usageContinuationState : null;
  // Whether Codex already compacted this remote_v2 chat. Another model then
  // rebuilds its earlier messages from a summary, which the switch line says.
  const remoteV2Chat = props.session.codexCompactionMode === "remote_v2";
  const loadedCheckpointIsCompaction = useMemo(
    () => (remoteV2Chat ? latestCheckpointIsCompaction(props.events) : null),
    [remoteV2Chat, props.events],
  );
  const [fetchedCodexCompaction, setFetchedCodexCompaction] = useState<{
    sessionId: string;
    compacted: boolean;
  } | null>(null);
  useEffect(() => {
    // The loaded page may start after the latest checkpoint: read the newest ones.
    if (!remoteV2Chat || loadedCheckpointIsCompaction !== null) return;
    let stale = false;
    const sessionId = props.session.id;
    context.client
      .listEvents(props.session.workspaceId, sessionId, {
        includeTypes: CONTEXT_CHECKPOINT_EVENT_TYPES,
        // Newest first: only the latest checkpoint matters.
        direction: "before",
        limit: 20,
        payloadMode: "none",
      })
      .then((events) => {
        if (!stale)
          setFetchedCodexCompaction({
            sessionId,
            compacted: latestCheckpointIsCompaction(events) === true,
          });
      })
      .catch(() => undefined);
    return () => {
      stale = true;
    };
  }, [
    context.client,
    loadedCheckpointIsCompaction,
    props.session.id,
    props.session.workspaceId,
    remoteV2Chat,
  ]);
  const codexCompacted =
    loadedCheckpointIsCompaction ??
    (fetchedCodexCompaction?.sessionId === props.session.id && fetchedCodexCompaction.compacted);
  const switchHeadsUp = (target: string | null | undefined, label: string) =>
    needsModelSwitchHeadsUp({
      codexCompactionMode: props.session.codexCompactionMode,
      codexCompacted,
      model: target,
    })
      ? modelSwitchHeadsUpText(label)
      : null;
  // Run the blocked work on `policy`: the chat's own Codex model to continue
  // at the reset (its turn parks until then), or the model the person picked.
  // A paused chat is resumed first, so the work isn't held back. `steer`
  // replaces the active turn even when a pause released its wait.
  const continueAfterUsageLimit = async (
    policy: Parameters<typeof retryFailedSession>[1],
    options: { resumeFirst?: boolean; steer?: boolean } = {},
  ) => {
    if (usageContinuationInFlight.current) return;
    usageContinuationInFlight.current = true;
    const sessionId = props.session.id;
    setUsageContinuation({ sessionId, pending: true, error: null });
    let error: string | null = null;
    try {
      // A failed resume stops here (the server would hold the work) and
      // shows its error in the notice.
      if (options.resumeFirst)
        await context.client.resumeSession(props.session.workspaceId, sessionId, {
          clientEventId: crypto.randomUUID(),
          // Never undo a pause made after this page last read the control.
          expectedControlEtag: admissionControl.controlEtag,
        });
      if (
        props.session.status === "failed" &&
        props.failure?.failureEventId &&
        retryHasRetainedTurn
      ) {
        // Retry runs the failed turn again on that model.
        await retryFailedSession(props.failure.failureEventId, policy);
      } else {
        // A turn waiting for Codex is replaced by this message (a Steer);
        // after a usage-limit failure, or a failed turn that cannot be
        // retried, it is the next message.
        const chat = readChatSendContext();
        if (chat.blocked) error = chat.blocked;
        else {
          const message = {
            text: "Continue",
            ...chat.extras,
            ...policy,
            clientEventId: crypto.randomUUID(),
          };
          if (props.session.status === "waiting_capacity" || options.steer)
            await context.client.steerMessage(props.session.workspaceId, sessionId, message);
          else await context.client.sendMessage(props.session.workspaceId, sessionId, message);
        }
      }
    } catch (failure) {
      error = userErrorText(failure, "Try again.");
    } finally {
      usageContinuationInFlight.current = false;
      setUsageContinuation({ sessionId, pending: false, error });
      await Promise.allSettled([props.onReloadSession(), props.queue.refresh()]);
    }
  };
  // A Codex turn refused for usage waits for capacity and continues at the
  // reset by default; switching that off pauses the chat, so it waits for the
  // person. A chat the limit stopped instead (failed or idle) is not waiting:
  // switching it on runs the work again on Codex, which waits for the reset.
  const usagePaused = admissionControl.state === "paused";
  const continueAtReset = codexUsageContinuesAtReset({
    status: props.session.status,
    paused: usagePaused,
  });
  const setContinueAtReset = (next: boolean) => {
    const action = codexUsageContinueAtResetAction({
      status: props.session.status,
      paused: usagePaused,
      next,
    });
    if (action === "pause") void composer.pause();
    else if (action === "resume") void composer.resume();
    else if (action === "run_on_codex" || action === "resume_and_run_on_codex")
      void continueAfterUsageLimit(
        {
          model: props.session.model,
          reasoningEffort: props.session.reasoningEffort,
          latencyMode: props.session.latencyMode,
        },
        { resumeFirst: action === "resume_and_run_on_codex" },
      );
  };
  // Picking another model in the picker continues the blocked chat with it.
  const usageModelSwitch = useCodexUsageModelSwitch({
    sessionId: props.session.id,
    sessionModel: props.session.model,
    composerModel: model,
    enabled: codexUsageChoices,
    closePicker: () => setModelPickerSession(null),
    onContinue: (picked) =>
      void continueAfterUsageLimit(
        { model: picked, reasoningEffort, latencyMode },
        // A Steer resumes a paused waiting chat itself; resuming first would
        // wake its Codex wait for nothing.
        { resumeFirst: usagePaused && props.session.status !== "waiting_capacity" },
      ),
  });
  // A wait with no reset in sight keeps the server's own wait message; the
  // picker still continues a Codex wait with another model.
  const waiting = props.session.status === "waiting_capacity";
  const codexUsageChoice: CodexUsageChoice | undefined =
    canControl && (waiting ? usageWait : codexUsageChoices)
      ? {
          headline: usageWait
            ? usageLimitHeadline(
                usageWait,
                subscriptionAccountProvider(model, selectedPolicyRow?.catalog),
              )
            : usageLimitHeadline({ provider: "codex", scheduled: false }, "codex"),
          resetText: codexUsageResetText(usageWait ? usageWait.resetsAt : codexUsageResetsAtValue),
          continueAtReset,
          pending: usageContinuation?.pending || composer.pausing || composer.resuming,
          error: usageContinuation?.error,
          onContinueAtResetChange: setContinueAtReset,
        }
      : undefined;
  // A failed chat shows these choices in its failure banner.
  const codexUsageNotice =
    codexUsageChoice && props.session.status !== "failed" && !terminal ? (
      <CodexUsageNotice choice={codexUsageChoice} />
    ) : null;
  // A turn waiting on the account a person pinned this chat to: name the
  // account and offer automatic account choice, the change that lets it
  // continue elsewhere (a model switch would not: the pin holds).
  const pinnedWait = useMemo(
    () => (terminal ? null : pinnedAccountWait(props.session, props.events)),
    [terminal, props.session, props.events],
  );
  const pinnedAccountWaitNotice = pinnedWait ? (
    <PinnedAccountWaitNotice
      workspaceId={props.session.workspaceId}
      sessionId={props.session.id}
      wait={pinnedWait}
      events={props.events}
      canChoose={workspacePermissions.includes("sessions:control")}
    />
  ) : null;
  // A turn someone else started (meeting notes, another person) waits for
  // Codex usage in the viewer's Personal workspace. Their own account serves
  // only turns they send (D-53, D-56), so the notice offers continuing
  // themselves; a Steer takes over the wait, also after a pause released it.
  const othersWait = useMemo(
    () =>
      !terminal &&
      isCodexProductModel(props.session.model) &&
      workspacePermissions.includes("sessions:control") &&
      isPersonalWorkspace(workspace, context.managedSelfContext)
        ? othersWaitingTurn(props.session, props.events, {
            viewerSubjectId: context.accessContext.subjectId,
            paused: usagePaused,
          })
        : null,
    [
      terminal,
      props.session,
      props.events,
      workspacePermissions,
      workspace,
      context.managedSelfContext,
      context.accessContext.subjectId,
      usagePaused,
    ],
  );
  const ownAccountWaitNotice = othersWait ? (
    <OwnAccountWaitNotice
      workspaceId={props.session.workspaceId}
      sessionId={props.session.id}
      model={props.session.model}
      startedBy={othersWait.startedBy}
      events={props.events}
      pending={usageContinuation?.pending}
      error={usageContinuation?.error}
      onContinue={() =>
        void continueAfterUsageLimit(
          {
            model: props.session.model,
            reasoningEffort: props.session.reasoningEffort,
            latencyMode: props.session.latencyMode,
          },
          { steer: true },
        )
      }
    />
  ) : null;
  // The chosen model is about to rebuild a chat Codex compacted.
  const chosenModelHeadsUp = !terminal
    ? switchHeadsUp(model, selectedPolicyRow?.label ?? unavailableModelName(model))
    : null;
  const modelSwitchHeadsUp = chosenModelHeadsUp ? (
    <ModelSwitchHeadsUp text={chosenModelHeadsUp} className="px-3.5 pt-2.5 md:px-4" />
  ) : null;
  // Your own logins in a chat shared with the workspace (D-54): one quiet line
  // for you only, never a gate. A Personal workspace has nobody else. It stays
  // mounted while none are on, so one turned off here can go back on.
  const ownLoginsApply =
    !terminal &&
    props.session.tenancy?.visibility === "workspace" &&
    !isPersonalWorkspace(workspace, context.managedSelfContext);
  const ownLoginsHeadsUp = ownLoginsApply ? (
    <OwnLoginsSharedHeadsUp
      key={props.session.id}
      // While the accounts can't be read, the line keeps what it last knew.
      logins={
        connectionAccounts.loading || connectionAccounts.error
          ? null
          : ownLoginsInUse(
              // Only the connectors this chat uses.
              connectionAccounts.accountGroups,
              connectionAccounts.accountChoices,
              context.accessContext.subjectId,
            )
      }
      className="px-3.5 pt-2.5 md:px-4"
      logoFor={ownLoginLogoResolver(props.connectionLogos)}
      onChange={async (login, on) => {
        try {
          if (on)
            await turnOnOwnLoginsHere(context.client, props.session.workspaceId, login.accounts);
          else await stopOwnLoginsHere(context.client, props.session.workspaceId, login.accounts);
        } finally {
          // Some connections may have changed even when one failed.
          await connectionAccounts.refresh();
        }
      }}
    />
  ) : null;

  return {
    timelineItems,
    timelineEmptyStateCopy,
    workspacePermissions,
    usageModelSwitch,
    codexUsageChoice,
    codexUsageNotice,
    pinnedAccountWaitNotice,
    ownAccountWaitNotice,
    modelSwitchHeadsUp,
    ownLoginsHeadsUp,
  };
}

export type PaneUsage = ReturnType<typeof usePaneUsage>;
