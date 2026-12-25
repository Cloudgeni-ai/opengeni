import { OpenGeniSessionUsageLimitReachedError } from "@opengeni/sdk/browser";
import { SESSION_USAGE_LIMIT_GOAL_PAUSED_REASON } from "@opengeni/sdk/session-usage-limits";
import { useEffect, useMemo, useState } from "react";
import { authNeededPresentation } from "../../../auth-needed-presentation";
import { isSessionUsageLimitSubmissionError } from "../../../lib/format";
import { useSessionStartupTimeline } from "../../../lib/session-startup-timeline";
import { type TimelineItem, conversationTimeline } from "../../../session";
import { sessionTurnKeepsRunControl } from "../../../session-status-model";
import { pendingConnectionCard } from "../../../timeline/pending-connection-card";
import { useStoppingLatch } from "../../../timeline/stopping";
import { SessionUsageLimitNotice } from "../../../usage";
import type { AppContextValue } from "../../app-context";
import {
  admissionControlNeedsRefresh,
  admissionRecheckControl,
} from "../../components/session/session-admission-notice";
import { composerLaunchSearchAfterPolicyApply } from "../../lib/composer-launch";
import {
  ComposerSendBlockerNotice,
  composerSendBlockerNotice,
} from "../../lib/composer-send-blocking";
import { t } from "../../lib/console-text";
import type { NavigateFunction } from "../../lib/navigation";
import { updateLocalSessionDeliveryAttention } from "../../lib/session-attention";
import {
  lineageHasRunningSession,
  sessionUsageLimitCapability,
  usageLimitRefusalFromState,
  useSessionUsageLimit,
} from "../../lib/session-usage-limit";
import type { PaneLaunch } from "./pane-launch";
import type { PaneModelChoice } from "./pane-model-choice";
import type { SessionChatPaneProps } from "./pane-search";
import type { PaneSending } from "./pane-sending";
import type { PaneTools } from "./pane-tools";

/** Sends shown at once, and the usage limit that refused one. */
export function usePaneDelivery({
  tools,
  launchSetup,
  sending,
  modelChoice,
  props,
  context,
  navigate,
  terminal,
}: {
  tools: PaneTools;
  launchSetup: PaneLaunch;
  sending: PaneSending;
  modelChoice: PaneModelChoice;
  props: SessionChatPaneProps;
  context: AppContextValue;
  navigate: NavigateFunction;
  terminal: boolean;
}) {
  const { repositories, connectionAccounts } = tools;
  const {
    launchModel,
    launchEffort,
    launchLatency,
    launchRealtime,
    launchKey,
    appliedLaunchKeyRef,
  } = launchSetup;
  const { composer } = sending;
  const {
    composerDraftLoading,
    setComposerModel,
    setComposerReasoningEffort,
    setComposerLatencyMode,
    hasComposerPolicy,
    modelPickerDisabled,
    model,
    chooseCoveredModel,
    canControlSession,
    visibleSendBlocker,
  } = modelChoice;

  const sendBlockerNotice = composerSendBlockerNotice(visibleSendBlocker) ? (
    <ComposerSendBlockerNotice
      blocker={visibleSendBlocker}
      className="px-2 pt-2"
      // While the picker is locked (sending, draft loading) the fix can't
      // apply, so the line shows no action rather than one that does nothing.
      onAction={
        modelPickerDisabled && visibleSendBlocker === "policy"
          ? undefined
          : (action) => {
              if (action === "fix_model_settings") chooseCoveredModel(model);
              else if (visibleSendBlocker === "accounts") return connectionAccounts.refresh();
            }
      }
    />
  ) : null;

  useEffect(() => {
    if (
      !launchKey ||
      appliedLaunchKeyRef.current === launchKey ||
      composerDraftLoading ||
      !hasComposerPolicy
    ) {
      return;
    }
    const hasPolicy = Boolean(launchModel || launchEffort || launchLatency);
    appliedLaunchKeyRef.current = launchKey;
    if (!hasPolicy) return;
    if (launchModel) setComposerModel(launchModel);
    if (launchEffort) setComposerReasoningEffort(launchEffort);
    if (launchLatency) setComposerLatencyMode(launchLatency);
    void navigate({
      to: "/workspaces/$workspaceId/sessions/$sessionId",
      params: {
        workspaceId: props.session.workspaceId,
        sessionId: props.session.id,
      },
      search: composerLaunchSearchAfterPolicyApply({
        model: launchModel,
        effort: launchEffort,
        latency: launchLatency,
        realtime: launchRealtime,
      }),
      replace: true,
    });
  }, [
    composerDraftLoading,
    hasComposerPolicy,
    launchEffort,
    launchKey,
    launchLatency,
    launchModel,
    launchRealtime,
    navigate,
    props.session.id,
    props.session.workspaceId,
    setComposerLatencyMode,
    setComposerModel,
    setComposerReasoningEffort,
    appliedLaunchKeyRef,
  ]);
  const acceptedClientEventIds = useMemo(
    () =>
      new Set(
        props.events
          .filter((event) => event.type === "user.message" && event.clientEventId)
          .map((event) => event.clientEventId as string),
      ),
    [props.events],
  );
  const {
    optimisticMessages,
    retryOptimisticMessage,
    restoreOptimisticMessage,
    removeOptimisticMessage,
  } = composer;
  const failedOptimisticMessageCount = (optimisticMessages ?? []).filter(
    (message) => message.state === "failed" && !acceptedClientEventIds.has(message.clientEventId),
  ).length;
  useEffect(() => {
    updateLocalSessionDeliveryAttention({
      workspaceId: props.session.workspaceId,
      sessionId: props.session.id,
      failedMessageCount: failedOptimisticMessageCount,
    });
  }, [failedOptimisticMessageCount, props.session.id, props.session.workspaceId]);

  // The task's usage limit: one live read shared with the Settings tab, and the
  // calm composer notice near and at the limit. Enforcement is server-side;
  // this only keeps the view fresh.
  const usageLimitCapability = sessionUsageLimitCapability(context.clientConfig);
  const usageLimitTreeActive =
    props.session.status === "running" || lineageHasRunningSession(props.agentNodes);
  const usageLimit = useSessionUsageLimit({
    client: context.client,
    workspaceId: props.session.workspaceId,
    sessionId: props.session.id,
    initial: props.session.usageLimit,
    enabled: usageLimitCapability !== "absent",
    live: {
      events: props.events,
      active: usageLimitTreeActive,
      watch: props.agentNodes.length > 0,
      connectionState: props.connectionState,
    },
  });
  // A Send refused at the limit keeps its message (as a failed bubble with
  // Restore, never Retry). Reread the limit; until that answers, show reached.
  const refusedUsageLimitSendIds = (optimisticMessages ?? [])
    .filter(
      (message) =>
        message.state === "failed" &&
        message.error !== undefined &&
        !acceptedClientEventIds.has(message.clientEventId) &&
        isSessionUsageLimitSubmissionError(new Error(message.error)),
    )
    .map((message) => message.clientEventId)
    .join(",");
  const composerUsageLimitError =
    composer.error instanceof OpenGeniSessionUsageLimitReachedError ? composer.error : null;
  const [usageLimitRefusalPending, setUsageLimitRefusalPending] = useState(false);
  const refreshUsageLimit = usageLimit.refresh;
  useEffect(() => {
    if (!refusedUsageLimitSendIds && !composerUsageLimitError) return;
    setUsageLimitRefusalPending(true);
    void refreshUsageLimit().finally(() => setUsageLimitRefusalPending(false));
  }, [composerUsageLimitError, refreshUsageLimit, refusedUsageLimitSendIds]);
  const usageLimitRefusal = usageLimitRefusalFromState({
    pending: usageLimitRefusalPending,
    error: composerUsageLimitError,
    usage: usageLimit.usage,
  });
  const usageLimitChild =
    Boolean(props.session.parentSessionId) || usageLimit.usage?.inherited === true;
  const usageLimitRootId = usageLimit.usage?.rootSessionId ?? null;
  const usageLimitNotice =
    usageLimitCapability !== "absent" && !terminal ? (
      <SessionUsageLimitNotice
        usage={usageLimit.usage}
        stale={usageLimit.error !== null && usageLimit.usage !== null}
        refusal={usageLimitRefusal}
        onChangeLimit={!usageLimitChild && canControlSession ? props.onOpenUsageLimit : undefined}
        mainTaskHref={
          usageLimitChild && usageLimitRootId
            ? `/workspaces/${props.session.workspaceId}/sessions/${usageLimitRootId}`
            : undefined
        }
        goalPaused={props.goal.goal?.pausedReason === SESSION_USAGE_LIMIT_GOAL_PAUSED_REASON}
        dismissStorageKey={`opengeni:${props.session.workspaceId}`}
      />
    ) : null;
  // Stop shows on the live row at once ("Stopping") until the run ends.
  const timelineStopping = useStoppingLatch(
    Boolean(composer.stopping),
    sessionTurnKeepsRunControl(props.session.status),
    composer.error !== null,
  );
  const timelineWithOptimisticSends = useMemo<TimelineItem[]>(() => {
    return conversationTimeline(
      props.timeline,
      {
        queue: props.queue.queue,
        snapshot: props.queue.snapshot,
        acceptedSteers: props.queue.acceptedSteers,
      },
      {
        optimisticMessages,
        retryOptimisticMessage,
        restoreOptimisticMessage,
        removeOptimisticMessage,
      },
    );
  }, [
    optimisticMessages,
    removeOptimisticMessage,
    props.queue.acceptedSteers,
    props.queue.queue,
    props.queue.snapshot,
    props.timeline,
    retryOptimisticMessage,
    restoreOptimisticMessage,
  ]);
  const repositoryPickerProps = repositories.pickerProps(terminal || composer.sending);
  const admissionControl = admissionRecheckControl(
    props.admissionSessionControl,
    props.queue.effectiveControl,
    composer.effectiveControl,
  );
  const admissionRefreshRequired = admissionControlNeedsRefresh(
    admissionControl,
    props.admissionSessionControl,
    props.queue.effectiveControl,
    composer.effectiveControl,
  );
  const timelineWithStartup = useSessionStartupTimeline(timelineWithOptimisticSends, {
    session: { ...props.session, effectiveControl: admissionControl },
    events: props.events,
    optimisticMessages,
    hasNewer: props.hasNewer,
    queue: props.queue.snapshot,
  });
  // The connection card the agent ended waiting on stays in view above the
  // composer, where approvals are, until it is done or the person writes.
  const pinnedConnectionCard = useMemo(
    () =>
      props.session.status === "idle" && !props.hasNewer
        ? pendingConnectionCard(
            timelineWithStartup,
            (item) =>
              !authNeededPresentation(t, item).unavailable &&
              (item.authoritySource !== "host" || Boolean(item.authorizationUrl)),
          )
        : null,
    [props.hasNewer, props.session.status, timelineWithStartup],
  );

  return {
    sendBlockerNotice,
    acceptedClientEventIds,
    optimisticMessages,
    failedOptimisticMessageCount,
    usageLimitTreeActive,
    usageLimitNotice,
    timelineStopping,
    repositoryPickerProps,
    admissionControl,
    admissionRefreshRequired,
    timelineWithStartup,
    pinnedConnectionCard,
  };
}

export type PaneDelivery = ReturnType<typeof usePaneDelivery>;
