import {
  EMPTY_FINAL_REPLY_NOTICE,
  type SessionEvent,
  turnCompletedWithEmptyFinalReply,
} from "@opengeni/sdk";
import { parseAllowanceExhaustedRefusal } from "@opengeni/sdk/allowance-refusal";
import { SESSION_USAGE_LIMIT_SEGMENT } from "@opengeni/sdk/session-usage-limits";
import { isAgentActivityEvent, type prescanTurnAnchors } from "@opengeni/sdk/timeline-order";
import { presentFailure } from "../../lib/format";
import type { OpenGeniText } from "../../messages/runtime";
import { sessionStatusChangeIsArchive } from "../../session-status-model";
import { presentTurnFailureText } from "../compaction-copy";
import { startupPhaseTitle } from "../platform-activity-presentation";
import type { AgentMessageItem, NoticeItem, SessionStatusItem, TimelineItem } from "../types";
import {
  type PendingWaitOutcome,
  type TimelineBuild,
  allowanceNotice,
  clearUnscopedTerminalTracking,
  closeStreamingTail,
  endApprovalWaits,
  finalizeOpen,
  firstFailedStartupStep,
  rememberPresentationWait,
  resolvePresentationWait,
  settleStartupPhase,
  takeAgentResponse,
  takePendingWaitOutcome,
} from "./build-state";
import { stripOpaqueCitationTokens } from "./messages";
import { ATTENTION_STATUSES, isSessionStatus } from "./session-status";
import { hasTurnActivity, turnEndItem, turnFailedInTimeline } from "./settled-turns";
import {
  ALLOWANCE_TURN_END_TEXT,
  creditExhaustionPayloadText,
  isCreditExhaustionPayload,
  sessionUsageLimitNotice,
} from "./usage-limits";
import { elapsedDurationMs, stringValue } from "./values";

/** A turn that starts running. */
export function onTurnStarted(
  timeline: TimelineBuild,
  event: SessionEvent,
  turnId: string | null,
): void {
  if (turnId) clearUnscopedTerminalTracking(timeline);
  if (!turnId) return;
  const queuedAt = timeline.queuedAtByTurn.get(turnId);
  if (!queuedAt) return;
  // Recovery starts the same logical turn again. Queue latency belongs to
  // the first admission only, so consume the queued timestamp after its
  // first projection instead of manufacturing another queue span.
  timeline.queuedAtByTurn.delete(turnId);
  const queueStart =
    timeline.previousTurnEndedAt &&
    Date.parse(timeline.previousTurnEndedAt) > Date.parse(queuedAt) &&
    Date.parse(timeline.previousTurnEndedAt) <= Date.parse(event.occurredAt)
      ? timeline.previousTurnEndedAt
      : queuedAt;
  closeStreamingTail(timeline);
  settleStartupPhase(
    timeline,
    "queue",
    "complete",
    elapsedDurationMs(queueStart, event.occurredAt),
    null,
    0,
    queueStart,
    `${turnId}-queue`,
  );
}

/** The chat's own status. */
export function onStatusChanged(
  timeline: TimelineBuild,
  event: SessionEvent,
  payload: Record<string, unknown>,
  turnId: string | null,
): void {
  const status = payload.status;
  if (!isSessionStatus(status)) {
    return;
  }
  const blocked = status === "requires_action" && payload.code === "admission_blocked";
  const archived = sessionStatusChangeIsArchive(payload);
  if (!blocked && timeline.openAdmissionBlocks.length > 0) {
    for (const open of timeline.openAdmissionBlocks) open.resolvedAt = event.occurredAt;
    timeline.openAdmissionBlocks = [];
  }
  if (status === "running") resolvePresentationWait(timeline, event, turnId);
  // Only attention-worthy statuses earn a timeline divider. queued /
  // running / idle are machinery telemetry: the header pill carries the
  // live status, the shimmer says "running", and the turn chip's duration
  // facet says how long — a stale "idle · 27s" row is pure noise,
  // especially in historical traces.
  if (!ATTENTION_STATUSES.has(status)) {
    return;
  }
  const previous = [...timeline.items]
    .reverse()
    .find((item): item is SessionStatusItem => item.kind === "session-status");
  if (
    previous?.status === status &&
    !previous.resolvedAt &&
    Boolean(previous.blocked) === blocked &&
    Boolean(previous.archived) === archived
  ) {
    return;
  }
  const item: SessionStatusItem = {
    kind: "session-status",
    id: event.id,
    status,
    occurredAt: event.occurredAt,
    ...(blocked ? { blocked: true as const } : {}),
    ...(archived ? { archived: true as const } : {}),
  };
  if (blocked) {
    timeline.openAdmissionBlocks.push(item);
    timeline.items.push(item);
  } else if (status === "requires_action") rememberPresentationWait(timeline, item, turnId);
  else {
    // A turn's own failure already settles its work row as failed, and
    // the reason is shown in one place (see `presentedFailureEventIds`).
    // The status change that follows it is the same fact again, and a
    // Retry that reopens the turn continues that same work row, so it
    // gets neither a "failed" divider nor a "work resumed" one.
    if (
      status === "failed" &&
      // A pre-claim status without a turn has no other row to stand on.
      turnFailedInTimeline(
        timeline.items,
        payload.code === "pre_claim_failure" ? turnId : (turnId ?? timeline.presentationTurnId),
      )
    )
      return;
    timeline.items.push(item);
    if (status === "failed") {
      const key = turnId ?? timeline.presentationTurnId;
      const failures = timeline.presentationFailures.get(key) ?? [];
      failures.push(item);
      timeline.presentationFailures.set(key, failures);
    }
  }
}

/** A turn that is tried again. */
export function onRecoveryRequested(
  timeline: TimelineBuild,
  event: SessionEvent,
  turnId: string | null,
): void {
  // Recovery requests are durable control-plane evidence, not a user
  // message or proof that recovery succeeded. Live state already exposes
  // a genuinely recovering session; keep the raw event in Debug/audit.
  if (turnId) {
    timeline.startupRecoveryRevisionByTurn.set(
      turnId,
      (timeline.startupRecoveryRevisionByTurn.get(turnId) ?? 0) + 1,
    );
    if (
      !event.duplicateOfEventId &&
      (!event.turnAssociation || event.turnAssociation === "current")
    ) {
      // Human Retry reopens the existing logical turn, unlike a new
      // prompt. Keep failure evidence, but do not let its old settlement
      // close the recovered turn's work surface.
      for (const item of timeline.items) {
        if (item.kind === "turn-end" && item.turnId === turnId && item.outcome === "failed") {
          item.resumedAt ??= event.occurredAt;
        }
      }
      for (const item of timeline.presentationFailures.get(turnId) ?? []) {
        item.resolvedAt = event.occurredAt;
      }
      timeline.presentationFailures.delete(turnId);
      for (const notice of timeline.noWorkFailureNotices.get(turnId) ?? []) {
        notice.retriedAttempt = true;
      }
      timeline.noWorkFailureNotices.delete(turnId);
    }
  }
}

/** A turn that finished. */
export function onTurnCompleted(
  timeline: TimelineBuild,
  event: SessionEvent,
  payload: Record<string, unknown>,
  turnId: string | null,
): void {
  timeline.steerBubblesAwaitingHandover = [];
  // A standalone manual compaction uses the turn ledger for fencing and
  // recovery, but it is maintenance rather than a conversational turn.
  // The dedicated context-compaction landmark is the complete UI truth;
  // adding a generic turn chip would falsely make it look like an
  // extra agent response.
  if (payload.maintenance === "context_compaction") {
    finalizeOpen(timeline, turnId, "complete", event.occurredAt);
    takeAgentResponse(timeline, turnId);
    takePendingWaitOutcome(timeline, turnId);
    // Its startup rows (including the expected "compact first" model
    // preparation stop) are part of that same maintenance. Left behind,
    // they would form a work row no turn-end ever settles.
    if (turnId) {
      for (let index = timeline.items.length - 1; index >= 0; index -= 1) {
        const item = timeline.items[index]!;
        if (item.kind === "startup-phase" && item.turnId === turnId)
          timeline.items.splice(index, 1);
      }
    }
    return;
  }
  // Credit exhaustion arrives as a NOMINALLY completed turn (`detail:
  // "insufficient Opengeni credits"`, `segmentLimit: "budget_exhausted"`)
  // — the engine ended the segment early, it did not finish the work.
  // Rendering it as a clean "complete" turn is a lie that leaves the
  // session looking healthy while every future turn silently dies, so it
  // projects exactly like a failed turn plus an explicit notice.
  const allowance = parseAllowanceExhaustedRefusal(payload);
  // The task's own usage limit refused the next model request. That is a
  // person's setting doing its job, not a failure or a billing problem:
  // the turn settles complete and one calm row says what stopped it.
  if (payload.segmentLimit === SESSION_USAGE_LIMIT_SEGMENT) {
    finalizeOpen(timeline, turnId, "complete", event.occurredAt);
    takeAgentResponse(timeline, turnId);
    takePendingWaitOutcome(timeline, turnId);
    timeline.items.push(turnEndItem(event, "complete", null));
    timeline.items.push(sessionUsageLimitNotice(timeline.t, event, payload));
    return;
  }
  if (allowance) {
    finalizeOpen(timeline, turnId, "complete", event.occurredAt);
    takeAgentResponse(timeline, turnId);
    takePendingWaitOutcome(timeline, turnId);
    timeline.items.push(turnEndItem(event, "failed", ALLOWANCE_TURN_END_TEXT(timeline.t)));
    allowanceNotice(timeline, event, turnId);
    return;
  }
  if (isCreditExhaustionPayload(payload)) {
    finalizeOpen(timeline, turnId, "complete", event.occurredAt);
    takeAgentResponse(timeline, turnId);
    takePendingWaitOutcome(timeline, turnId);
    const creditText = creditExhaustionPayloadText(
      timeline.t,
      payload,
      timeline.options.showPurchasePrompts,
    );
    timeline.items.push(turnEndItem(event, "failed", creditText));
    timeline.items.push({
      kind: "notice",
      id: event.id,
      tone: "failed",
      text: creditText,
      occurredAt: event.occurredAt,
    });
    return;
  }
  const latestAgentResponse = takeAgentResponse(timeline, turnId);
  const finalOutput = stringValue(payload.output);
  const visibleFinalOutput = stripOpaqueCitationTokens(finalOutput).trim();
  const visibleTrackedResponse = stripOpaqueCitationTokens(
    latestAgentResponse?.item.text ?? "",
  ).trim();
  const finalOutputMirrorsCommentary =
    latestAgentResponse?.item.phase === "commentary" &&
    visibleTrackedResponse === visibleFinalOutput;
  const hasAuthoritativeFinalOutput = Boolean(visibleFinalOutput) && !finalOutputMirrorsCommentary;
  const pendingWaitOutcome = takePendingWaitOutcome(timeline, turnId);
  if (hasAuthoritativeFinalOutput) {
    // The final message normally lands as its own completion before
    // `turn.completed` (older workers commit a copy with it), but legacy or
    // partially compacted ledgers may retain only the terminal output
    // receipt. Keep that authoritative response visible instead of
    // leaving it trapped in raw audit data.
    if (
      latestAgentResponse &&
      !latestAgentResponse.completed &&
      finalOutput.startsWith(latestAgentResponse.item.text)
    ) {
      latestAgentResponse.item.text = finalOutput;
      latestAgentResponse.item.streaming = false;
      if (
        latestAgentResponse.item.startedAt === undefined &&
        latestAgentResponse.item.occurredAt !== event.occurredAt
      ) {
        latestAgentResponse.item.startedAt = latestAgentResponse.item.occurredAt;
      }
      latestAgentResponse.item.occurredAt = event.occurredAt;
      const responseIndex = timeline.items.indexOf(latestAgentResponse.item);
      if (responseIndex >= 0 && responseIndex < timeline.items.length - 1) {
        timeline.items.splice(responseIndex, 1);
        timeline.items.push(latestAgentResponse.item);
      }
    } else if (visibleTrackedResponse !== visibleFinalOutput) {
      timeline.items.push({
        kind: "agent-message",
        id: `${event.id}-output-message`,
        turnId,
        text: finalOutput,
        streaming: false,
        occurredAt: event.occurredAt,
      });
    }
  }
  finalizeOpen(timeline, turnId, "complete", event.occurredAt);
  const completedTurn = turnEndItem(event, "complete", null);
  timeline.items.push(completedTurn);
  if (turnCompletedWithEmptyFinalReply(payload)) {
    timeline.items.push({
      kind: "notice",
      id: `${event.id}-empty-final-reply`,
      tone: "input",
      text: EMPTY_FINAL_REPLY_NOTICE,
      recordedOutcome: true,
      occurredAt: event.occurredAt,
    });
  }
  const hasCompletedFinalResponse =
    latestAgentResponse?.completed === true &&
    latestAgentResponse.item.phase !== "commentary" &&
    Boolean(visibleTrackedResponse);
  if (!hasAuthoritativeFinalOutput && pendingWaitOutcome) {
    // Preserve existing prose, including delta-only streams, when a
    // trailing wait yields without a terminal output receipt.
    completedTurn.preserveWaitResponse = true;
  }
  if (!hasAuthoritativeFinalOutput && !hasCompletedFinalResponse && pendingWaitOutcome) {
    const notice: NoticeItem = {
      kind: "notice",
      id: `${pendingWaitOutcome.id}-visible-outcome`,
      tone: "waiting",
      text: waitingOutcomeText(timeline.t, pendingWaitOutcome.reason),
      recordedOutcome: true,
      ...(timeline.pendingWorkerSessions.size > 0
        ? { waitingAgents: timeline.pendingWorkerSessions.size }
        : {}),
      occurredAt: pendingWaitOutcome.occurredAt,
    };
    timeline.items.push(notice);
    timeline.openWaitNotice = notice;
  }
}

/**
 * Whether this turn did any work. In a chat opened again its steps are not
 * loaded yet; those count, so its end reads as it did for someone watching.
 */
function turnDidWork(timeline: TimelineBuild, turnId: string | null): boolean {
  const steps = turnId === null ? undefined : timeline.options.turnSteps?.get(turnId);
  return (
    (steps !== undefined && steps.state !== "complete") || hasTurnActivity(timeline.items, turnId)
  );
}

/** A turn that failed. */
export function onTurnFailed(
  timeline: TimelineBuild,
  event: SessionEvent,
  payload: Record<string, unknown>,
  turnId: string | null,
): void {
  timeline.steerBubblesAwaitingHandover = [];
  endApprovalWaits(timeline, event, turnId);
  takeAgentResponse(timeline, turnId);
  takePendingWaitOutcome(timeline, turnId);
  const hadActivity = turnDidWork(timeline, turnId);
  // Credit death can hide behind fields `presentFailure` doesn't read
  // (detail/segmentLimit), so classify the whole payload before falling
  // back to the generic error/message extraction.
  const allowance = parseAllowanceExhaustedRefusal(payload);
  const creditExhausted = !allowance && isCreditExhaustionPayload(payload);
  const presented =
    allowance || creditExhausted
      ? null
      : presentFailure(timeline.t, payload, timeline.options.showPurchasePrompts);
  const failureText = allowance
    ? ALLOWANCE_TURN_END_TEXT(timeline.t)
    : creditExhausted
      ? creditExhaustionPayloadText(timeline.t, payload, timeline.options.showPurchasePrompts)
      : (presented?.reason ?? null);
  // The TURN failed — the in-flight items did not. Chip doctrine: red is
  // spent once, on the turn-level outcome. Items caught mid-flight read
  // as calm "interrupted" (same as turn.cancelled); an item that itself
  // failed keeps its own failed status from its output event.
  finalizeOpen(timeline, turnId, "cancelled", event.occurredAt);
  // Diagnostic text (an unclassified error or operator text) is not
  // written for people: name the outcome instead, in the words of the
  // startup step this attempt failed at when there is one ("Sandbox
  // didn't start"), and keep the recorded text behind Details. A
  // compaction failure does the same with its own title.
  const failedStep = presented?.diagnostic ? firstFailedStartupStep(timeline, turnId) : null;
  const failure = allowance
    ? null
    : presentTurnFailureText(
        timeline.t,
        failureText,
        presented?.diagnostic
          ? failedStep
            ? startupPhaseTitle(timeline.t, failedStep.phase, "failed", failedStep.outcome)
            : timeline.t("timeline.projection.theTurnStoppedUnexpectedly")
          : null,
      );
  const end = turnEndItem(event, "failed", failure?.summary ?? failureText, failure?.detail);
  timeline.items.push(end);
  // A "failed" status recorded just before this event repeats it.
  {
    const key = turnId ?? timeline.presentationTurnId;
    for (const status of timeline.presentationFailures.get(key) ?? []) {
      const index = timeline.items.indexOf(status);
      if (index >= 0 && !status.resolvedAt) timeline.items.splice(index, 1);
    }
    timeline.presentationFailures.delete(key);
  }
  // The turn's own failed compaction landmark is the one place that
  // shows a compaction failure's recorded text: it receives it, and no
  // separate notice repeats it.
  // Retry reopens the same logical turn, so only a landmark from this
  // attempt (after the turn's previous settlement) can own this failure.
  let landmarkIndex = -1;
  if (failure?.compaction && turnId !== null) {
    // Skip the turn-end just pushed for this failure.
    for (let index = timeline.items.length - 2; index >= 0; index -= 1) {
      const item = timeline.items[index];
      if (item?.kind === "turn-end" && item.turnId === turnId) break;
      if (
        item?.kind === "context-compaction" &&
        item.turnId === turnId &&
        item.phase === "skipped" &&
        item.skipReason === "summarization_failed"
      ) {
        landmarkIndex = index;
        break;
      }
    }
  }
  const landmark = landmarkIndex >= 0 ? timeline.items[landmarkIndex] : undefined;
  if (landmark?.kind === "context-compaction" && failure?.detail !== undefined) {
    timeline.items[landmarkIndex] = { ...landmark, failureDetail: failure.detail };
  }
  if (allowance) {
    allowanceNotice(timeline, event, turnId);
    end.ownRow = "usage-limit";
  } else if (!hadActivity && !landmark) {
    const notice: NoticeItem = {
      kind: "notice",
      id: event.id,
      tone: "failed",
      text: failure?.summary ?? timeline.t("timeline.projection.theTurnFailed"),
      ...(failure?.detail
        ? { details: { label: timeline.t("timeline.projection.details"), value: failure.detail } }
        : {}),
      occurredAt: event.occurredAt,
    };
    timeline.items.push(notice);
    end.ownRow = "notice";
    if (turnId !== null)
      timeline.noWorkFailureNotices.set(turnId, [
        ...(timeline.noWorkFailureNotices.get(turnId) ?? []),
        notice,
      ]);
  } else if (landmark) end.ownRow = "landmark";
}

/** A turn that was stopped or replaced. */
export function onTurnCancelled(
  timeline: TimelineBuild,
  prescan: ReturnType<typeof prescanTurnAnchors>,
  event: SessionEvent,
  payload: Record<string, unknown>,
  turnId: string | null,
): void {
  // Only an explicit batch receipt proves a supersession never ran:
  // a partial history may omit a real handover's earlier execution.
  if (event.type === "turn.superseded" && payload.beforeAttempt === true) {
    return;
  }
  // A withdrawn queued turn must not manufacture an empty response.
  if (event.type === "turn.cancelled" && turnId && !prescan.startedTurnIds.has(turnId)) {
    return;
  }
  // Cancelled or replaced (a Steer while it waited): its approvals were
  // never answered for it.
  endApprovalWaits(timeline, event, turnId);
  // The turn handed over to a Steer at a safe boundary: its next model
  // step, right after a context compaction, or while it only waited (an
  // approval, a question or capacity; those supersessions name their
  // target). No running work was stopped: the agent reads the message
  // next and carries on, so the turn closes quietly instead of as
  // interrupted. Only the API hard interrupt stops a live attempt.
  const steerReplacedWait =
    (payload.reason === "steer" || payload.reason === "agent_steer") &&
    (typeof payload.targetTurnId === "string" || typeof payload.targetUpdateId === "string");
  if (
    event.type === "turn.superseded" &&
    (payload.atModelStep === true || payload.deferredUntilCompaction === true || steerReplacedWait)
  ) {
    takeAgentResponse(timeline, turnId);
    takePendingWaitOutcome(timeline, turnId);
    // A Steer cut the model's answer short. Its unfinished streamed text
    // stays visible, after the messages that did finish (their
    // completions arrive only when the cut request ends). When those
    // deltas are absent (an archived history) the recorded cut-off text
    // stands in, as a plain progress note rather than an error. Either
    // way the answer stays above the Steer's own bubble, which was drawn
    // while this request still streamed: a late completion must not
    // carry finished text below it either.
    const cutOffText = stringValue(payload.cutOffText);
    // Only the Steers drawn while this turn ran; a history without a
    // turn id cannot tell, so it keeps every waiting Steer.
    const handoverBubbles = timeline.steerBubblesAwaitingHandover
      .filter((awaiting) => turnId === null || awaiting.turnId === turnId)
      .map((awaiting) => awaiting.bubble);
    const steerBoundary = Math.min(
      ...handoverBubbles
        .map((bubble) => timeline.items.indexOf(bubble))
        .filter((index) => index >= 0),
      timeline.items.length,
    );
    const isTurnMessage = (item: TimelineItem): item is AgentMessageItem =>
      item.kind === "agent-message" && item.turnId === turnId;
    // Finished messages a late completion moved below the Steer go
    // back above it, in their order; unfinished ones follow them.
    const settledBelow = timeline.items
      .slice(steerBoundary)
      .filter(
        (item): item is AgentMessageItem =>
          isTurnMessage(item) && !timeline.unsettledStreamedMessages.has(item),
      );
    const unsettled = cutOffText
      ? timeline.items.filter(
          (item): item is AgentMessageItem =>
            isTurnMessage(item) && timeline.unsettledStreamedMessages.has(item),
        )
      : [];
    const moved: AgentMessageItem[] = [...settledBelow, ...unsettled];
    if (cutOffText && unsettled.length === 0) {
      closeStreamingTail(timeline);
      moved.push({
        kind: "agent-message",
        id: `${event.id}:cut-off`,
        turnId,
        text: cutOffText,
        phase: "commentary",
        streaming: false,
        occurredAt: event.occurredAt,
      });
    }
    if (moved.length > 0) {
      let insertAt = timeline.items.length;
      for (const item of moved) {
        const index = timeline.items.indexOf(item);
        if (index < 0) continue;
        timeline.items.splice(index, 1);
        timeline.unsettledStreamedMessages.delete(item);
      }
      if (handoverBubbles.length > 0) {
        const bubbleIndexes = handoverBubbles
          .map((bubble) => timeline.items.indexOf(bubble))
          .filter((index) => index >= 0);
        if (bubbleIndexes.length > 0) insertAt = Math.min(...bubbleIndexes);
      } else {
        // No Steer bubble in view (an API-only history): keep the text
        // right after this turn's other work.
        for (let index = timeline.items.length - 1; index >= 0; index -= 1) {
          const item = timeline.items[index]!;
          if ("turnId" in item && item.turnId === turnId) {
            insertAt = index + 1;
            break;
          }
        }
      }
      timeline.items.splice(insertAt, 0, ...moved);
    }
    timeline.steerBubblesAwaitingHandover = [];
    // A call still waiting for approval or an answer never ran.
    finalizeOpen(timeline, turnId, steerReplacedWait ? "cancelled" : "complete", event.occurredAt);
    timeline.items.push({ ...turnEndItem(event, "complete", null), handedOver: true });
    return;
  }
  timeline.steerBubblesAwaitingHandover = [];
  takeAgentResponse(timeline, turnId);
  takePendingWaitOutcome(timeline, turnId);
  const hadActivity = turnDidWork(timeline, turnId);
  // Stop says so calmly, where it happened.
  const stopped = event.type === "turn.cancelled" && payload.reason === "stopped";
  finalizeOpen(timeline, turnId, "cancelled", event.occurredAt);
  timeline.items.push({
    ...turnEndItem(event, "cancelled", null),
    ...(stopped ? { stopped: true as const } : {}),
  });
  // A stopped turn says so in its own header; only a turn stopped
  // before it did anything needs a line of its own.
  if (!hadActivity) {
    timeline.items.push({
      kind: "notice",
      id: event.id,
      tone: "cancelled",
      text: stopped
        ? timeline.t("timeline.projection.stopped")
        : timeline.t("timeline.projection.interrupted"),
      occurredAt: event.occurredAt,
    });
  }
}

/** Which turn runs now, which wait ended and how far back the messages are complete. */
export function noteTurnProgress(
  timeline: TimelineBuild,
  event: SessionEvent,
  payload: Record<string, unknown>,
  turnId: string | null,
): void {
  if (
    turnId &&
    (event.type === "turn.started" ||
      (timeline.presentationTurnId === null && isAgentActivityEvent(event.type)))
  ) {
    timeline.presentationTurnId = turnId;
  }
  if (
    turnId &&
    !event.duplicateOfEventId &&
    (!event.turnAssociation || event.turnAssociation === "current")
  ) {
    if (event.type === "turn.started") {
      timeline.runningTurnId = turnId;
      timeline.endedTurnIds.delete(turnId);
      // Only one turn runs at a time: a Steer drawn during another turn
      // can no longer be handed over by it.
      timeline.steerBubblesAwaitingHandover = timeline.steerBubblesAwaitingHandover.filter(
        (awaiting) => awaiting.turnId === turnId,
      );
    } else if (
      event.type === "turn.completed" ||
      event.type === "turn.failed" ||
      event.type === "turn.cancelled" ||
      event.type === "turn.superseded"
    ) {
      timeline.endedTurnIds.add(turnId);
      if (timeline.runningTurnId === turnId) timeline.runningTurnId = null;
    } else if (
      timeline.runningTurnId === null &&
      isAgentActivityEvent(event.type) &&
      !timeline.endedTurnIds.has(turnId)
    ) {
      timeline.runningTurnId = turnId;
    }
  }
  if (
    timeline.openWaitNotice &&
    (event.type === "user.message" ||
      event.type === "system.update.delivered" ||
      event.type === "turn.started" ||
      event.type === "session.control.paused" ||
      (event.type === "session.status.changed" &&
        (payload.status === "cancelled" || payload.status === "failed")))
  ) {
    // New input, a pause, or the end of the session ends a recorded wait; the
    // notice keeps its wait span.
    timeline.openWaitNotice.waitEndedAt = event.occurredAt;
    timeline.openWaitNotice = null;
  }
  if (event.type === "session.created") {
    timeline.completeHistoryPrefix = true;
  } else if (
    event.type === "turn.started" ||
    (event.type === "user.message" &&
      payload.delivery !== "steer" &&
      payload.routing !== "accepted_for_steering")
  ) {
    // Accepted Steer is visible before its replacement turn starts. It says
    // nothing about the prefix of a still-streaming message from the old turn.
    timeline.knownMessagePrefixTurns.add(turnId);
  }
}

export function rememberPendingWaitOutcome(
  pending: Map<string | null, PendingWaitOutcome>,
  event: SessionEvent,
  payload: Record<string, unknown>,
  eventTurnId: string | null,
): void {
  const reason = stringValue(payload.reason).trim();
  if (!reason) return;
  const turnId =
    eventTurnId || stringValue(payload.waitTurnId) || stringValue(payload.turnId) || null;
  pending.set(turnId, { id: event.id, reason, occurredAt: event.occurredAt });
}

function waitingOutcomeText(t: OpenGeniText, reason: string): string {
  return /^waiting\b/i.test(reason) ? reason : t("timeline.projection.waitingReason", { reason });
}

/**
 * Agent-owned goal mutations already have an in-cluster tool row. Suppress the
 * breakaway landmark for those only. Empty wait turns retain the durable hold
 * reason and surface it after the folded steps. `goal.completed` has no actor
 * field today and is only emitted by the agent tool, so it is always
 * suppressed. API / system / create-session / continuation landmarks stay
 * visible.
 */
export function shouldSuppressAgentGoalLandmark(
  type: string,
  payload: Record<string, unknown>,
): boolean {
  if (type === "goal.completed") {
    return true;
  }
  if (
    type === "goal.set" ||
    type === "goal.updated" ||
    type === "goal.paused" ||
    type === "goal.held"
  ) {
    return payload.actor === "agent";
  }
  return false;
}
