import type { SessionEvent } from "@opengeni/sdk";
import {
  allowanceExhaustedMessage,
  parseAllowanceExhaustedRefusal,
} from "@opengeni/sdk/allowance-refusal";
import type { ToolOutputReader } from "../../hooks/tool-output-reads";
import { presentFailure } from "../../lib/format";
import type { OpenGeniText } from "../../messages/runtime";
import type {
  AgentMessageItem,
  NoticeItem,
  SessionStatusItem,
  StartupPhase,
  StartupPhaseItem,
  TimelineItem,
  ToolCallItem,
  TurnStepsItem,
  UserMessageItem,
  WorkerItem,
} from "../types";
import { humanInputRequestsById } from "./human-input";
import { endsCapacityWait } from "./session-status";
import { elapsedDurationMs, failedAt, stringValue } from "./values";

export type PendingWaitOutcome = { id: string; reason: string; occurredAt: string };

type TrackedAgentResponse = { item: AgentMessageItem; completed: boolean };

export type BuildTimelineOptions = {
  partialStart?: boolean;
  showPurchasePrompts?: boolean;
  /** Say when OpenAI blocked an answer. Off by default: embedding products name no provider. */
  nameProviderBlocks?: boolean | undefined;
  /**
   * Turns whose steps are not all loaded, keyed by turn id. Each becomes a
   * `turn-steps` item placed at the turn's start (its `turn.started`, or its
   * first event), so the readable grouping gives the turn an expandable work
   * row even when none of its steps are in the browser.
   */
  turnSteps?: ReadonlyMap<string, Pick<TurnStepsItem, "state" | "load" | "retain">>;
  /**
   * Exact reads of tool outputs a step page delivered as previews, by output
   * event. A previewed tool row carries its read's state and loader in
   * `outputPreview`; without a reader it is still marked as a preview.
   */
  toolOutputs?: ToolOutputReader | undefined;
};

/** What building a timeline carries from one event to the next: the items so far, the open turn, and the waits, calls and messages later events still change. */
export class TimelineBuild {
  readonly t: OpenGeniText;
  readonly options: BuildTimelineOptions;
  readonly items: TimelineItem[] = [];
  // Calls remain in insertion order while message bubbles can move. Keep the
  // two existing lookup rules separate: creation merges only tool rows, while
  // an output correlates to the latest tool or worker with that exact id.
  readonly toolCallsById = new Map<string, ToolCallItem>();
  readonly callsById = new Map<string, ToolCallItem | WorkerItem>();
  readonly allowanceNotices = new Set<string>();
  // One "not saved" notice per turn for the same refused change, however
  // often the agent retried it.
  readonly learningRefusalNotices = new Set<string>();
  readonly cardRequiredNotices = new Set<string>();
  // The title each decision card was last asked with, until it is answered or
  // taken back.
  readonly decisionCardTitles = new Map<string, string>();
  // A bounded replay can begin halfway through a message (including inside an
  // interactive fence). Never parse that suffix as a complete Markdown source.
  // Keep the raw events available for pagination; a completed receipt restores
  // the authoritative message without requiring an unbounded history fetch.
  completeHistoryPrefix: boolean;
  readonly knownMessagePrefixTurns = new Set<string | null>();
  readonly incompleteMessageKeys = new Set<string>();
  readonly pendingWaitOutcomeByTurn = new Map<string | null, PendingWaitOutcome>();
  readonly latestAgentResponseByTurn = new Map<string | null, TrackedAgentResponse>();
  readonly identifiedMessages = new Map<string, AgentMessageItem>();
  // Messages drawn from streamed text that no completion has settled yet. A
  // Steer that cuts the answer short leaves its unfinished text here.
  readonly unsettledStreamedMessages = new Set<AgentMessageItem>();
  // Each turn's latest text streamed without a message id. Some models name a
  // message only when it completes.
  readonly unidentifiedStreamedMessages = new Map<string | null, AgentMessageItem>();
  // Steer bubbles drawn while a turn still ran, with that turn. The turn's
  // answer was written before them, so its handover keeps that answer above
  // them. A Steer accepted while no turn ran starts its own turn: everything
  // after it was written after it, so it waits for no handover.
  steerBubblesAwaitingHandover: Array<{ bubble: UserMessageItem; turnId: string }> = [];
  // The turn running at this point of the history. A bounded replay can begin
  // inside a turn, so that turn's own activity also counts as running, unless
  // its end is already in view (late receipts follow some ends).
  runningTurnId: string | null = null;
  readonly endedTurnIds = new Set<string>();
  readonly humanInputRequests: Map<string, Record<string, unknown>>;
  readonly humanInputToolCallIds: Set<string>;
  // Delegated workers that have not reported back yet, so a recorded agent wait
  // can say how many agents it is waiting for. Only a session's own workers
  // report back, so a message to any other session is never awaited. Best
  // effort: a bounded replay only knows the spawns and results inside its window.
  readonly workerSessions = new Set<string>();
  readonly pendingWorkerSessions = new Set<string>();
  openWaitNotice: NoticeItem | null = null;
  // Tool results update the original tool row in place, and running lifecycle
  // receipts have no row. Carry resume evidence on the attention landmarks so
  // grouping cannot mistake historical approval for a live wait.
  readonly presentationWaits = new Map<string | null, Array<NoticeItem | SessionStatusItem>>();
  // Admission blocks hold the whole session, not one turn; any later status
  // (a recheck, a new message, a pause) ends them.
  openAdmissionBlocks: SessionStatusItem[] = [];
  readonly presentationFailures = new Map<string | null, SessionStatusItem[]>();
  // Failure notices of turns that failed before any work, by turn. A Retry
  // turns them into quiet "retried" steps, like a failed attempt with work.
  readonly noWorkFailureNotices = new Map<string, NoticeItem[]>();
  presentationTurnId: string | null = null;
  // Open approval waits by the question they ask, so the person's answer is
  // on the wait the moment it is recorded, before work resumes. A restarted
  // worker can ask the same question again before it is answered: a question
  // names every wait still open when it was asked again, oldest first, and an
  // answer is on all of them.
  readonly approvalWaitsByKey = new Map<
    string,
    Array<{ notice: NoticeItem; turnId: string | null }>
  >();
  // Every recorded answer by question. A worker can ask a question again after
  // it was answered but before the answer was applied; the answer is known
  // then, and no new decision will be recorded.
  readonly approvalDecisions = new Map<
    string,
    Pick<
      NonNullable<NoticeItem["approvalActions"]>[number],
      "decision" | "declinedSaying" | "facts"
    >
  >();
  // Each turn's latest approval wait, for a decision that names none of its
  // actions, with the one approval id an older request may carry instead.
  readonly latestApprovalWaitByTurn = new Map<
    string | null,
    { notice: NoticeItem; approvalId: string }
  >();
  // How each approval was first worded: a later wait that asks again about
  // the ones still open may carry no display of its own, or other words, and
  // history keeps the question the person first saw.
  readonly approvalWordingById = new Map<
    string,
    Pick<NonNullable<NoticeItem["approvalActions"]>[number], "title" | "facts">
  >();
  // Live model-capacity waits. Later lifecycle evidence that the turn is no
  // longer blocked (resume, a non-waiting status, its settlement) resolves
  // them, so a recovered wait never lingers as a warning.
  openCapacityWaits: NoticeItem[] = [];
  readonly queuedAtByTurn = new Map<string, string>();
  // When the session's previous turn ended. A prompt queued behind running
  // work waits for that turn by the person's choice, so its queue span starts
  // only once the session was free to run it.
  previousTurnEndedAt: string | null = null;
  readonly startupRecoveryRevisionByTurn = new Map<string, number>();
  readonly startupPhases = new Map<string, readonly [StartupPhaseItem, string | null, number]>();
  startupEvent!: SessionEvent;
  startupTurnId: string | null = null;
  startupAttemptId: string | null = null;
  startupRecoveryRevision = 0;

  constructor(t: OpenGeniText, events: SessionEvent[], options: BuildTimelineOptions) {
    this.t = t;
    this.options = options;
    this.completeHistoryPrefix = options.partialStart !== true;
    this.humanInputRequests = humanInputRequestsById(events);
    this.humanInputToolCallIds = new Set(
      [...this.humanInputRequests.values()]
        .map((request) => stringValue(request.toolCallId))
        .filter(Boolean),
    );
  }
}

export function allowanceNotice(
  timeline: TimelineBuild,
  event: SessionEvent,
  turnId: string | null,
) {
  const refusal = parseAllowanceExhaustedRefusal(event.payload);
  if (!refusal) return null;
  const text = allowanceExhaustedMessage(refusal);
  const key = JSON.stringify([
    turnId,
    event.turnAttemptId,
    timeline.startupRecoveryRevisionByTurn.get(turnId ?? "") ?? 0,
    refusal.scope,
    refusal.subjectId,
    refusal.resetsAt,
  ]);
  if (!timeline.allowanceNotices.has(key)) {
    timeline.allowanceNotices.add(key);
    timeline.items.push({
      kind: "notice",
      id: `${event.id}-allowance`,
      tone: "failed",
      text,
      // The canonical sentence replaces upstream prose, so a host renderer
      // reading `message` never shows a wrapper's private wording.
      allowance: { ...refusal, message: text },
      occurredAt: event.occurredAt,
    });
  }
  return text;
}

export function rememberPresentationWait(
  timeline: TimelineBuild,
  item: NoticeItem | SessionStatusItem,
  turnId: string | null,
) {
  const key = turnId ?? timeline.presentationTurnId;
  const waits = timeline.presentationWaits.get(key) ?? [];
  waits.push(item);
  timeline.presentationWaits.set(key, waits);
  timeline.items.push(item);
}

export function resolvePresentationWait(
  timeline: TimelineBuild,
  event: SessionEvent,
  turnId: string | null,
) {
  if (event.duplicateOfEventId || (event.turnAssociation && event.turnAssociation !== "current"))
    return;
  const key = turnId ?? timeline.presentationTurnId;
  for (const item of timeline.presentationWaits.get(key) ?? []) item.resolvedAt = event.occurredAt;
  timeline.presentationWaits.delete(key);
}

/**
 * An approval wait whose every action has an answer is over. The rest of
 * the turn's waits end with it only once none of them still asks about an
 * action without an answer: a newer wait can ask more than this one did.
 */
export function resolveAnsweredApprovalWait(
  timeline: TimelineBuild,
  event: SessionEvent,
  notice: NoticeItem,
  turnId: string | null,
) {
  if (event.duplicateOfEventId || (event.turnAssociation && event.turnAssociation !== "current"))
    return;
  notice.resolvedAt = event.occurredAt;
  const key = turnId ?? timeline.presentationTurnId;
  const rest = (timeline.presentationWaits.get(key) ?? []).filter((wait) => wait !== notice);
  const stillAsking = rest.some(
    (wait) =>
      wait.kind === "notice" &&
      !wait.resolvedAt &&
      wait.approvalActions?.some((action) => action.decision === undefined),
  );
  if (stillAsking) timeline.presentationWaits.set(key, rest);
  else resolvePresentationWait(timeline, event, key);
}

/** A turn that ends while it waits for approval ends that wait unanswered. */
export function endApprovalWaits(
  timeline: TimelineBuild,
  event: SessionEvent,
  turnId: string | null,
) {
  if (event.duplicateOfEventId || (event.turnAssociation && event.turnAssociation !== "current"))
    return;
  const key = turnId ?? timeline.presentationTurnId;
  const waits = timeline.presentationWaits.get(key);
  if (!waits) return;
  const rest = waits.filter((wait) => {
    if (wait.kind !== "notice" || !wait.approval) return true;
    wait.resolvedAt ??= event.occurredAt;
    return false;
  });
  if (rest.length > 0) timeline.presentationWaits.set(key, rest);
  else timeline.presentationWaits.delete(key);
}

/**
 * An approval is one question: its id, asked in one turn (call ids repeat
 * across turns), in one MCP question round (a server can ask again about
 * the same call). The server keys its answers the same way.
 */
export function approvalKey(turnId: string | null, id: string, round: number | undefined) {
  return `${turnId ?? ""}\u0000${id}\u0000${round ?? ""}`;
}

export function resolveCapacityWaits(
  timeline: TimelineBuild,
  event: SessionEvent,
  payload: Record<string, unknown>,
) {
  if (timeline.openCapacityWaits.length === 0 || !endsCapacityWait(event, payload)) return;
  const eventTurnId = event.turnId ?? null;
  timeline.openCapacityWaits = timeline.openCapacityWaits.filter((item) => {
    const waitTurnId = item.capacityWait?.turnId ?? null;
    // Status changes are session-wide; a turn settlement ends only its own wait
    // (a queued follow-up being cancelled does not unblock the waiting turn).
    const ends =
      event.type === "session.status.changed" ||
      eventTurnId === null ||
      waitTurnId === null ||
      eventTurnId === waitTurnId;
    if (ends) item.resolvedAt = event.occurredAt;
    return !ends;
  });
}

export function settleStartupPhase(
  timeline: TimelineBuild,
  phase: StartupPhase,
  status: StartupPhaseItem["status"],
  duration: number | null,
  outcome: StartupPhaseItem["outcome"],
  mode = 0,
  explicitStartedAt?: string,
  explicitId?: string,
  blockedReason?: StartupPhaseItem["blockedReason"],
): void {
  const key = `${timeline.startupTurnId}:${phase}`;
  const priorState = timeline.startupPhases.get(key);
  const prior = priorState?.[0];
  const comparedByAttempt = priorState?.[1] && timeline.startupAttemptId;
  const sameAttempt = comparedByAttempt
    ? priorState[1] === timeline.startupAttemptId
    : (priorState?.[2] ?? 0) === timeline.startupRecoveryRevision;
  const open = prior?.status === "running" && sameAttempt ? prior : undefined;
  const replacesPriorAttempt =
    prior !== undefined &&
    (comparedByAttempt ? !sameAttempt : timeline.startupRecoveryRevision > (priorState?.[2] ?? 0));
  // A later activity attempt may replay preparation that the logical turn had
  // already completed before the worker moved. Keep that first successful
  // landmark; only an abandoned or failed attempt needs replacement.
  if (replacesPriorAttempt && prior.status === "complete") return;
  if (mode === 2 && prior && !replacesPriorAttempt) return;
  if (mode === 1 && !open) return;
  if (!replacesPriorAttempt && status !== "running" && open) {
    open.status = status;
    open.completedAt = timeline.startupEvent.occurredAt;
    open.durationMs =
      duration === null
        ? elapsedDurationMs(open.startedAt, timeline.startupEvent.occurredAt)
        : Math.max(0, duration);
    open.outcome = outcome ?? open.outcome;
    open.blockedReason = blockedReason;
    return;
  }
  const running = status === "running";
  const durationMs = running || duration === null ? null : Math.max(0, duration);
  const completedEpoch = Date.parse(timeline.startupEvent.occurredAt);
  const startedAt =
    explicitStartedAt ??
    (!running && durationMs !== null && Number.isFinite(completedEpoch)
      ? new Date(completedEpoch - durationMs).toISOString()
      : timeline.startupEvent.occurredAt);
  if (replacesPriorAttempt) {
    Object.assign(prior, {
      id: explicitId ?? timeline.startupEvent.id,
      status,
      startedAt,
      completedAt: running ? null : timeline.startupEvent.occurredAt,
      durationMs,
      outcome,
      blockedReason,
      detail: undefined,
      subject: undefined,
      occurredAt: startedAt,
    } satisfies Partial<StartupPhaseItem>);
    timeline.startupPhases.set(key, [
      prior,
      timeline.startupAttemptId,
      timeline.startupRecoveryRevision,
    ]);
    return;
  }
  const item: StartupPhaseItem = {
    kind: "startup-phase",
    id: explicitId ?? timeline.startupEvent.id,
    turnId: timeline.startupTurnId,
    phase,
    status,
    startedAt,
    completedAt: running ? null : timeline.startupEvent.occurredAt,
    durationMs,
    outcome,
    blockedReason,
    occurredAt: startedAt,
  };
  timeline.items.push(item);
  timeline.startupPhases.set(key, [
    item,
    timeline.startupAttemptId,
    timeline.startupRecoveryRevision,
  ]);
}

/** A failed startup step keeps its recorded error behind Details. */
export function recordStartupFailureDetail(
  timeline: TimelineBuild,
  phase: StartupPhase,
  payload: Record<string, unknown>,
): void {
  const item = timeline.startupPhases.get(`${timeline.startupTurnId}:${phase}`)?.[0];
  if (item?.status !== "failed") return;
  const detail = presentFailure(
    timeline.t,
    payload,
    timeline.options.showPurchasePrompts,
  ).reason?.trim();
  if (detail) item.detail = detail;
}

/**
 * The first startup step the current turn attempt failed at. Later failed
 * steps (model preparation around a lazy sandbox start) only follow it.
 */
export function firstFailedStartupStep(
  timeline: TimelineBuild,
  turnId: string | null,
): StartupPhaseItem | null {
  let first: StartupPhaseItem | null = null;
  if (turnId === null) return first;
  for (const [item, attemptId, revision] of timeline.startupPhases.values()) {
    const sameAttempt =
      attemptId && timeline.startupAttemptId
        ? attemptId === timeline.startupAttemptId
        : revision === timeline.startupRecoveryRevision;
    if (item.turnId !== turnId || item.status !== "failed" || !sameAttempt) continue;
    if (!first || failedAt(item) < failedAt(first)) first = item;
  }
  return first;
}

export function last(timeline: TimelineBuild): TimelineItem | undefined {
  return timeline.items[timeline.items.length - 1];
}

export function rememberAgentResponse(
  timeline: TimelineBuild,
  turnId: string | null,
  item: AgentMessageItem,
  completed: boolean,
): void {
  timeline.latestAgentResponseByTurn.set(turnId, { item, completed });
}

export function takePendingWaitOutcome(
  timeline: TimelineBuild,
  turnId: string | null,
): PendingWaitOutcome | undefined {
  const outcome = timeline.pendingWaitOutcomeByTurn.get(turnId);
  timeline.pendingWaitOutcomeByTurn.delete(turnId);
  return outcome;
}

export function takeAgentResponse(
  timeline: TimelineBuild,
  turnId: string | null,
): TrackedAgentResponse | undefined {
  const response = timeline.latestAgentResponseByTurn.get(turnId);
  timeline.latestAgentResponseByTurn.delete(turnId);
  return response;
}

export function clearUnscopedTerminalTracking(timeline: TimelineBuild): void {
  timeline.latestAgentResponseByTurn.delete(null);
  timeline.pendingWaitOutcomeByTurn.delete(null);
}

/** A new item of a different kind ends whatever was streaming at the tail. */
export function closeStreamingTail(timeline: TimelineBuild): void {
  const open = last(timeline);
  if ((open?.kind === "agent-message" || open?.kind === "reasoning") && open.streaming) {
    open.streaming = false;
  }
}

export function finalizeOpen(
  timeline: TimelineBuild,
  turnId?: string | null,
  disposition: "complete" | "failed" | "cancelled" = "complete",
  completedAt?: string,
): void {
  for (const item of timeline.items) {
    if (
      turnId !== undefined &&
      "turnId" in item &&
      item.turnId &&
      turnId &&
      item.turnId !== turnId
    ) {
      continue;
    }
    if ((item.kind === "agent-message" || item.kind === "reasoning") && item.streaming) {
      item.streaming = false;
    }
    if ((item.kind === "tool-call" || item.kind === "worker") && item.status === "running") {
      item.status = disposition;
    }
    // A call that was still waiting for approval when its turn ended never ran.
    if (item.kind === "tool-call" && item.awaitingApproval) {
      item.status = disposition;
      delete item.awaitingApproval;
    }
    if (item.kind === "sandbox" && item.status === "running") {
      item.status = disposition;
    }
    if (item.kind === "startup-phase" && item.status === "running") {
      item.status = disposition;
      if (completedAt) {
        item.completedAt = completedAt;
        item.durationMs = elapsedDurationMs(item.startedAt, completedAt);
      }
    }
  }
}
