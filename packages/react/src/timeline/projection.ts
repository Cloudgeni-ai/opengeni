import type { SessionEvent } from "@opengeni/sdk";
import { orderTimelineEvents, prescanTurnAnchors } from "@opengeni/sdk/timeline-order";
import fleetDecisionItem from "./fleet-decision-projection";
import type { OpenGeniText } from "../messages/runtime";
import {
  type BuildTimelineOptions,
  TimelineBuild,
  allowanceNotice,
  closeStreamingTail,
  recordStartupFailureDetail,
  resolveCapacityWaits,
  settleStartupPhase,
} from "./projection/build-state";
import {
  onCompactionSkipped,
  onCompactionStarted,
  onContextCompacted,
} from "./projection/compaction";
import {
  noteStartupAttempt,
  onBoxTerminated,
  onModelRequest,
  onSandboxOperation,
  onSandboxOutput,
  onSandboxRecoverySelected,
  startupLifecycleWaitReason,
  startupPhaseFromPayload,
} from "./projection/machine-work";
import {
  onGoalEvent,
  onInstructionRecovered,
  onKnowledgeEvent,
  onMemoryEvent,
} from "./projection/memory-and-goals";
import {
  onAgentMessageCompleted,
  onAgentMessageDelta,
  onHumanInputResponse,
  onReasoningDelta,
  onSystemUpdateCancelled,
  onSystemUpdateDelivered,
  onSystemUpdateSettled,
  onUserMessage,
  stripOpaqueCitationTokens,
} from "./projection/messages";
import { onDecisionCard } from "./projection/decision-cards";
import { withoutQuietReplies } from "./projection/quiet-runs";
import {
  dropRepeatedAccessRequests,
  markFinishedAuthCards,
  markRepeatedAccessRequests,
  markRepeatedCapabilityRequests,
} from "./projection/repeated-cards";
import { onToolCallCreated, onToolCallOutput } from "./projection/tool-calls";
import {
  noteTurnProgress,
  onRecoveryRequested,
  onStatusChanged,
  onTurnCancelled,
  onTurnCompleted,
  onTurnFailed,
  onTurnStarted,
  rememberPendingWaitOutcome,
} from "./projection/turn-progress";
import { asRecord, numberOrNull, stringValue } from "./projection/values";
import {
  onAccountSwitched,
  onApprovalDecision,
  onAuthNeeded,
  onCapacityWaiting,
  onCardRequired,
  onRequiresAction,
} from "./projection/waits";
import type { StartupPhaseItem, TimelineItem, TurnStepsItem } from "./types";

export { toolDisplayName, mcpToolLeaf, toolMatchesLeaf } from "./tool-display-name";
/* --- helpers ---------------------------------------------------------------- */
export { isTurnExecutionEvidence } from "@opengeni/sdk/timeline-order";
export type { BuildTimelineOptions } from "./projection/build-state";
export { type GroupTimelineOptions, groupTimeline } from "./projection/grouping";
export { isTimelineUserQuestion, timelineQuestionPlacement } from "./projection/human-input";
export { stripOpaqueCitationTokens } from "./projection/messages";
export {
  type TimelinePauseSpan,
  type TimelineLivePause,
  timelineLivePause,
  timelinePauseSpans,
} from "./projection/pauses";
export { automationRunOutcomesOnly } from "./projection/quiet-runs";
export { sessionStatusFromEvents } from "./projection/session-status";
export { creditExhaustedFromEvents, creditRefusalFromEvents } from "./projection/usage-limits";
export { extractSessionRef } from "./projection/workers";

export function buildTimeline(
  t: OpenGeniText,
  events: SessionEvent[],
  options: BuildTimelineOptions = {},
): TimelineItem[] {
  const timeline = new TimelineBuild(t, events, options);

  const prescan = prescanTurnAnchors(events);
  const ordered = orderTimelineEvents(events, prescan);

  const turnStepsByAnchor = turnStepsAnchors(ordered, timeline.options.turnSteps);
  let pendingTurnSteps: TurnStepsItem | null = null;
  for (const event of ordered) {
    // A turn's steps marker follows its anchor event, before anything later.
    if (pendingTurnSteps) {
      timeline.items.push(pendingTurnSteps);
      pendingTurnSteps = null;
    }
    pendingTurnSteps = turnStepsByAnchor.get(event.id) ?? null;
    const payload = asRecord(event.payload);
    const turnId = event.turnId ?? null;
    resolveCapacityWaits(timeline, event, payload);
    noteTurnProgress(timeline, event, payload, turnId);
    noteStartupAttempt(timeline, event, payload, turnId);
    const setupPhase = event.type.startsWith("rig.setup.")
      ? "rig"
      : event.type.startsWith("turn.startup.phase.")
        ? startupPhaseFromPayload(payload.phase)
        : null;
    const setupStatus = event.type.endsWith(".started")
      ? "running"
      : event.type.endsWith(".failed")
        ? "failed"
        : event.type.endsWith(".completed") || event.type === "rig.setup.skipped"
          ? "complete"
          : null;
    if (setupPhase && setupStatus) {
      closeStreamingTail(timeline);
      let blockedReason: StartupPhaseItem["blockedReason"];
      if (setupPhase === "model_preparation" && setupStatus === "failed") {
        blockedReason = startupLifecycleWaitReason(payload);
        // Older preparation events omit the typed lifecycle fields. The
        // sandbox span can supply them only inside the same turn attempt.
        const sandbox = timeline.startupPhases.get(`${timeline.startupTurnId}:sandbox`);
        const sameAttempt =
          sandbox?.[1] || timeline.startupAttemptId
            ? Boolean(timeline.startupAttemptId && sandbox?.[1] === timeline.startupAttemptId)
            : sandbox?.[2] === timeline.startupRecoveryRevision;
        if (
          !blockedReason &&
          payload.expectedTransition === undefined &&
          payload.failureCode === undefined &&
          payload.failureStage === undefined &&
          payload.failureCategory === undefined &&
          payload.error === undefined &&
          timeline.startupTurnId &&
          sameAttempt &&
          sandbox?.[0].status === "cancelled"
        ) {
          blockedReason = sandbox[0].blockedReason;
        }
      }
      settleStartupPhase(
        timeline,
        setupPhase,
        blockedReason ? "cancelled" : setupStatus,
        numberOrNull(payload.durationMs),
        event.type === "rig.setup.skipped" ? "skipped" : null,
        0,
        undefined,
        undefined,
        blockedReason,
      );
      recordStartupFailureDetail(timeline, setupPhase, payload);
      const rigName = setupPhase === "rig" ? stringValue(payload.rigName)?.trim() : undefined;
      if (rigName) {
        const rigItem = timeline.startupPhases.get(`${timeline.startupTurnId}:rig`)?.[0];
        if (rigItem) rigItem.subject = rigName;
      }
      continue;
    }

    if (
      event.turnId &&
      (event.type === "turn.completed" ||
        event.type === "turn.failed" ||
        event.type === "turn.cancelled" ||
        event.type === "turn.superseded")
    ) {
      timeline.previousTurnEndedAt = event.occurredAt;
    }

    switch (event.type) {
      case "user.message":
        onUserMessage(timeline, event, payload, turnId);
        break;

      case "user.humanInputResponse":
        onHumanInputResponse(timeline, event, payload);
        break;

      case "system.update.settled":
        onSystemUpdateSettled(timeline, event, payload);
        break;

      case "system.update.cancelled":
        onSystemUpdateCancelled(timeline, event, payload);
        break;

      case "system.update.delivered":
        onSystemUpdateDelivered(timeline, event, payload, turnId);
        break;

      case "agent.message.delta":
        onAgentMessageDelta(timeline, event, payload, turnId);
        break;

      case "agent.message.completed":
        onAgentMessageCompleted(timeline, event, payload, turnId);
        break;

      case "agent.reasoning.delta":
        onReasoningDelta(timeline, event, turnId);
        break;

      case "agent.toolCall.created":
        onToolCallCreated(timeline, event, payload, turnId);
        break;

      case "agent.toolCall.output":
        onToolCallOutput(timeline, event, payload, turnId);
        break;

      case "turn.queued": {
        const queuedTurnId = turnId ?? (typeof payload.turnId === "string" ? payload.turnId : null);
        if (queuedTurnId) {
          timeline.queuedAtByTurn.set(queuedTurnId, event.occurredAt);
        }
        break;
      }

      case "turn.started":
        onTurnStarted(timeline, event, turnId);
        break;

      case "sandbox.operation.started":
      case "sandbox.operation.completed":
      case "sandbox.operation.failed":
        onSandboxOperation(timeline, event, payload, turnId);
        break;

      case "agent.model.request":
        onModelRequest(timeline, payload);
        break;

      case "sandbox.command.output.delta":
        onSandboxOutput(timeline, payload);
        break;

      case "session.status.changed":
        onStatusChanged(timeline, event, payload, turnId);
        break;

      case "sandbox.card_required":
        onCardRequired(timeline, event, turnId);
        break;

      case "sandbox.recovery.selected":
        onSandboxRecoverySelected(timeline, event, payload);
        break;

      case "sandbox.box.terminated":
        onBoxTerminated(timeline, event, payload);
        break;

      case "subscription.account.switched":
        onAccountSwitched(timeline, event, payload);
        break;

      case "codex.capacity.waiting":
      case "turn.capacity_waiting":
        onCapacityWaiting(timeline, event, payload, turnId);
        break;

      case "session.requiresAction":
        onRequiresAction(timeline, event, payload, turnId);
        break;

      case "user.approvalDecision":
        onApprovalDecision(timeline, event, payload, turnId);
        break;

      case "session.context.compaction.requested":
      case "session.context.compaction.started":
        onCompactionStarted(timeline, event, payload, turnId);
        break;

      case "session.context.compacted":
        onContextCompacted(timeline, event, payload, turnId);
        break;

      case "session.context.compaction.skipped":
        onCompactionSkipped(timeline, event, payload, turnId);
        break;

      case "turn.recovery.requested":
        onRecoveryRequested(timeline, event, turnId);
        break;

      case "turn.event.rejected_late": {
        // Attempt-fence rejections prove stale callbacks did not alter current
        // truth. They are useful diagnostics but never actionable chat content,
        // regardless of the rejected event type. Debug/audit retains the event.
        break;
      }

      case "tool.auth_needed":
      case "credential.auth_needed":
        onAuthNeeded(timeline, event, payload, turnId);
        break;

      case "usage.exhausted": {
        allowanceNotice(timeline, event, turnId);
        break;
      }

      case "turn.completed":
        onTurnCompleted(timeline, event, payload, turnId);
        break;

      case "turn.failed":
        onTurnFailed(timeline, event, payload, turnId);
        break;

      case "turn.superseded":
      case "turn.cancelled":
        onTurnCancelled(timeline, prescan, event, payload, turnId);
        break;

      case "instruction.confirmation.recovered":
        onInstructionRecovered(timeline, event, payload);
        break;
      case "knowledge.confirmation.recovered":
      case "knowledge.source.prepared":
      case "knowledge.source.failed":
        onKnowledgeEvent(timeline, event, payload, turnId);
        break;

      case "session.card.posted":
      case "session.card.withdrawn":
        onDecisionCard(timeline, event, payload);
        break;

      case "memory.saved":
      case "memory.corrected":
        onMemoryEvent(timeline, event, payload, turnId);
        break;

      case "codex.fleet.decision": {
        const decision = fleetDecisionItem(event, payload);
        if (decision) {
          closeStreamingTail(timeline);
          timeline.items.push(decision);
        }
        break;
      }

      case "goal.set":
      case "goal.updated":
      case "goal.completed":
      case "goal.paused":
      case "goal.resumed":
      case "goal.cleared":
      case "goal.held":
      case "goal.continuation":
        onGoalEvent(timeline, event, payload, turnId);
        break;

      case "session.wait.started": {
        if (payload.actor === "agent") {
          rememberPendingWaitOutcome(timeline.pendingWaitOutcomeByTurn, event, payload, turnId);
        }
        break;
      }

      default:
        break;
    }
  }
  if (pendingTurnSteps) timeline.items.push(pendingTurnSteps);
  markRepeatedCapabilityRequests(timeline.items);
  markRepeatedAccessRequests(timeline.items);
  markFinishedAuthCards(timeline.items);
  dropRepeatedAccessRequests(timeline.items);

  const sourceEventsById = new Map(events.map((event) => [event.id, event]));
  for (const item of timeline.items) {
    const source = sourceEventsById.get(item.id);
    const canonical = "annotationSource" in item ? item.annotationSource : undefined;
    item.sourceEvents = [
      ...(source ? [{ eventId: source.id, sequence: source.sequence }] : []),
      ...(canonical && canonical.eventId !== source?.id
        ? [{ eventId: canonical.eventId, sequence: canonical.sequence }]
        : []),
    ];
    if (item.kind === "agent-message") {
      item.text = stripOpaqueCitationTokens(item.text);
    } else if (item.kind === "worker-completion") {
      // A worker's final answer, shown in the manager's chat.
      item.text = stripOpaqueCitationTokens(item.text);
      if (item.evidence) item.evidence = stripOpaqueCitationTokens(item.evidence);
    }
  }
  return withoutQuietReplies(timeline.items);
}

/**
 * Whether an item clusters into an activity block. A `switch` (not a stringly-
 * typed set) so adding an {@link ActivityItem} kind is a compile-time prompt to
 * decide its grouping, and it narrows `item` to a work item with no cast.
 * Assistant prose stays outside activity clusters.
 */
/** Each marked turn's anchor: its `turn.started`, else its first event. */
function turnStepsAnchors(
  ordered: readonly SessionEvent[],
  turnSteps: BuildTimelineOptions["turnSteps"],
): Map<string, TurnStepsItem> {
  const anchors = new Map<string, TurnStepsItem>();
  if (!turnSteps || turnSteps.size === 0) return anchors;
  const chosen = new Map<string, SessionEvent>();
  for (const event of ordered) {
    const turnId = event.turnId;
    if (!turnId || !turnSteps.has(turnId)) continue;
    const current = chosen.get(turnId);
    if (!current || (event.type === "turn.started" && current.type !== "turn.started")) {
      chosen.set(turnId, event);
    }
  }
  for (const [turnId, anchor] of chosen) {
    const marker = turnSteps.get(turnId)!;
    anchors.set(anchor.id, {
      kind: "turn-steps",
      id: `turn-steps-${turnId}`,
      turnId,
      occurredAt: anchor.occurredAt,
      state: marker.state,
      load: marker.load,
      retain: marker.retain,
    });
  }
  return anchors;
}
