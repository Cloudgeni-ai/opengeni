import {
  isConnectedMachineOutcomeUnknownOutput,
  parseCustomMcpSetupRequest,
  parseMediaGenerationResult,
  parseToolDisplayMetadata,
  EMPTY_FINAL_REPLY_NOTICE,
  turnCompletedWithEmptyFinalReply,
  type HumanInputAnswer,
  type HumanInputQuestion,
  type HumanInputResponse,
  type HumanInputSecretAnswerResult,
  type HumanInputSecretSpec,
  type SessionEvent,
  type SessionStatus,
  type TimelineAnnotation,
} from "@opengeni/sdk";
import {
  isAgentActivityEvent,
  isTurnExecutionEvidence,
  orderTimelineEvents,
  prescanTurnAnchors,
} from "@opengeni/sdk/timeline-order";
import fleetDecisionItem from "./fleet-decision-projection";
import { withoutProviderTrackingInText } from "@opengeni/contracts/citation-urls";
import { withoutProviderCitationHandles } from "@opengeni/contracts/provider-citation-handles";
import { rewriteClaudeCiteTags } from "@opengeni/contracts/claude-cite-tags";
import { isNoReplyText, mayBecomeNoReplyText } from "@opengeni/contracts/no-reply";
import { isAgentWorkHumanInput } from "./agent-work-human-input";
import { sessionStatusChangeIsArchive } from "../session-status-model";
import { learningRefusalFromToolOutput } from "@opengeni/sdk/learning-refusal";
import { cardRequiredFromToolOutput } from "./card-required";
import { learningRefusalText } from "./learning-refusal-copy";
import {
  allowanceExhaustedMessage,
  parseAllowanceExhaustedRefusal,
} from "@opengeni/sdk/allowance-refusal";
import {
  parseSessionUsageLimitReachedRefusal,
  SESSION_USAGE_LIMIT_SEGMENT,
  sessionUsageLimitReachedMessage,
} from "@opengeni/sdk/session-usage-limits";
import {
  creditExhaustionText,
  creditRefusalKindFromText,
  creditRefusalStatus,
  presentFailure,
  isCreditExhaustion,
  tryParseJson,
  type CreditRefusalKind,
} from "../lib/format";
import { ACTION_CAPACITY_WAIT_CODE, capacityWaitText } from "../lib/subscription-failure-text";
import { mcpToolLeaf, toolMatchesLeaf } from "./tool-display-name";
import { invokedTool } from "./invoked-tool";
import { presentTurnFailureText } from "./compaction-copy";
import { startupPhaseTitle } from "./platform-activity-presentation";
import { parseHumanInputDelegation } from "../human-input-delegation";
import { toolOutputPreviewFact, type ToolOutputReader } from "../hooks/tool-output-reads";
import type {
  AgentMessageItem,
  ActivityItem,
  AuthNeededItem,
  ContextCompactionItem,
  GoalItem,
  HumanInputAnswerSummary,
  HumanInputItem,
  AutomationRunPresentation,
  MachineInputBatchItem,
  MachineInputMember,
  MemoryItem,
  NoticeItem,
  SandboxItem,
  StartupPhase,
  StartupPhaseItem,
  SessionStatusItem,
  TimelineGroup,
  TimelineItem,
  TurnEndItem,
  TurnStepsItem,
  ToolCallItem,
  ToolOutputPreview,
  ToolCallTruncation,
  UserMessageItem,
  WorkerItem,
} from "./types";
import { type OpenGeniText } from "../messages/runtime";

/** Folders a reduced-save notice lists by path; a longer list names kinds. */
const SAVED_WITHOUT_FOLDERS_SHOWN = 20;
export { toolDisplayName, mcpToolLeaf, toolMatchesLeaf } from "./tool-display-name";

/** Message identity only: queue placement needs the surrounding turn history. */
export function isTimelineUserQuestion(event: SessionEvent): boolean {
  return (
    event.type === "user.message" &&
    workerCompletionPayload(asRecord(event.payload).childCompletion) === null
  );
}

/* ----------------------------------------------------------------------------
   Timeline projection

   `buildTimeline` folds a session's raw event log (replayed + live, ordered by
   sequence) into renderable items: chat messages with accumulated streaming
   deltas, reasoning summaries, tool calls matched to their outputs, sandbox
   operations with command output, spawned-worker status (the manager's
   `session_create` / `session_queue_message` orchestration calls), goal
   markers, status changes, and turn failures.

   It is a pure function — same events in, same items out — so it can be
   memoized, unit-tested, and re-run incrementally as new events stream in.
   -------------------------------------------------------------------------- */

/** Tool leaves on the first-party Opengeni MCP server that operate on sessions. */
const WORKER_SPAWN_TOOL = "session_create";
const WORKER_MESSAGE_TOOL = "session_queue_message";
/** The same tool's earlier name, still in older sessions' history. */
const RETIRED_WORKER_MESSAGE_TOOL = "session_send_message";
const WORKER_FAILURE_CODE_MAX_LENGTH = 128;
const WORKER_FAILURE_MESSAGE_MAX_UTF8_BYTES = 1_024;
type PendingWaitOutcome = { id: string; reason: string; occurredAt: string };
type TrackedAgentResponse = { item: AgentMessageItem; completed: boolean };

/**
 * Tools whose durable side-effect events already own the timeline (MemoryRow).
 * Emitting a generic tool-call too is double chrome — skip the call.
 *
 * Goal tools are intentionally NOT landmark-only: an agent `goal_set` /
 * `goal_update` / `goal_complete` / `goal_pause` stays an in-cluster tool row,
 * and the matching `goal.*` session event is suppressed below when `actor` is
 * `"agent"`. That keeps mid-turn goal tools from splitting the step rail with
 * a breakaway GoalRow pill. Non-agent goal events (API, create-session,
 * system auto-pause, continuations) still render as landmarks.
 *
 * Solo `goal_continuation` machine-input batches are also suppressed: the
 * paired `goal.continuation` GoalRow already marks the tick; rendering both
 * restates the goal text. Mixed batches (continuation + other kinds) still
 * render as machine-input rows.
 */
const LANDMARK_ONLY_TOOL_LEAVES = new Set(["memory_save", "memory_correct"]);
const TIMELINE_ANNOTATION_ANSI_SEQUENCE = new RegExp("\\u001B\\[[0-?]*[ -/]*[@-~]", "g");

function safeTimelineAnnotationJson(value: unknown): string {
  try {
    return JSON.stringify(value) ?? "";
  } catch {
    return String(value ?? "");
  }
}

function timelineAnnotationToolOutputValue(value: unknown, depth = 0): string {
  if (depth > 8 || value === null || value === undefined) {
    return value == null ? "" : safeTimelineAnnotationJson(value);
  }
  if (typeof value === "string") return value;
  if (typeof value !== "object" || Array.isArray(value)) {
    return safeTimelineAnnotationJson(value);
  }
  const record = value as Record<string, unknown>;
  if (record.type === "text" && typeof record.text === "string") return record.text;
  if (Array.isArray(record.content)) {
    const text = record.content.find(
      (part) =>
        part !== null &&
        typeof part === "object" &&
        (part as { type?: unknown }).type === "text" &&
        typeof (part as { text?: unknown }).text === "string",
    ) as { text: string } | undefined;
    if (text) return text.text;
  }
  if ("structuredContent" in record) {
    return timelineAnnotationToolOutputValue(record.structuredContent, depth + 1);
  }
  if ("result" in record) return timelineAnnotationToolOutputValue(record.result, depth + 1);
  return safeTimelineAnnotationJson(value);
}

/** Browser mirror of the server's canonical annotation source projection. */
function timelineAnnotationToolOutputText(output: unknown): string | null {
  const raw = timelineAnnotationToolOutputValue(output);
  const marker = raw.indexOf("\nOutput:\n");
  const text = (
    marker >= 0
      ? raw.slice(marker + "\nOutput:\n".length)
      : raw.startsWith("Output:\n")
        ? raw.slice("Output:\n".length)
        : raw
  ).replace(TIMELINE_ANNOTATION_ANSI_SEQUENCE, "");
  return text.length > 0 ? text : null;
}

export type BuildTimelineOptions = {
  partialStart?: boolean;
  showPurchasePrompts?: boolean;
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
class TimelineBuild {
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
    NonNullable<NonNullable<NoticeItem["approvalActions"]>[number]["decision"]>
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

function allowanceNotice(timeline: TimelineBuild, event: SessionEvent, turnId: string | null) {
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

function rememberPresentationWait(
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

function resolvePresentationWait(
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
function resolveAnsweredApprovalWait(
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
function endApprovalWaits(timeline: TimelineBuild, event: SessionEvent, turnId: string | null) {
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
function approvalKey(turnId: string | null, id: string, round: number | undefined) {
  return `${turnId ?? ""}\u0000${id}\u0000${round ?? ""}`;
}

function resolveCapacityWaits(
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

function settleStartupPhase(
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
function recordStartupFailureDetail(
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
function firstFailedStartupStep(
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

function last(timeline: TimelineBuild): TimelineItem | undefined {
  return timeline.items[timeline.items.length - 1];
}

function rememberAgentResponse(
  timeline: TimelineBuild,
  turnId: string | null,
  item: AgentMessageItem,
  completed: boolean,
): void {
  timeline.latestAgentResponseByTurn.set(turnId, { item, completed });
}

function takePendingWaitOutcome(
  timeline: TimelineBuild,
  turnId: string | null,
): PendingWaitOutcome | undefined {
  const outcome = timeline.pendingWaitOutcomeByTurn.get(turnId);
  timeline.pendingWaitOutcomeByTurn.delete(turnId);
  return outcome;
}

function takeAgentResponse(
  timeline: TimelineBuild,
  turnId: string | null,
): TrackedAgentResponse | undefined {
  const response = timeline.latestAgentResponseByTurn.get(turnId);
  timeline.latestAgentResponseByTurn.delete(turnId);
  return response;
}

function clearUnscopedTerminalTracking(timeline: TimelineBuild): void {
  timeline.latestAgentResponseByTurn.delete(null);
  timeline.pendingWaitOutcomeByTurn.delete(null);
}

/** A new item of a different kind ends whatever was streaming at the tail. */
function closeStreamingTail(timeline: TimelineBuild): void {
  const open = last(timeline);
  if ((open?.kind === "agent-message" || open?.kind === "reasoning") && open.streaming) {
    open.streaming = false;
  }
}

function finalizeOpen(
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

/** A message to the agent, from the person or from another chat. */
function onUserMessage(
  timeline: TimelineBuild,
  event: SessionEvent,
  payload: Record<string, unknown>,
  turnId: string | null,
): void {
  // A steering message must not mark in-flight tools complete; it only
  // ends whatever text was streaming. Turn lifecycle events finalize.
  clearUnscopedTerminalTracking(timeline);
  closeStreamingTail(timeline);
  const childCompletion = workerCompletionPayload(payload.childCompletion);
  if (childCompletion) {
    timeline.workerSessions.add(childCompletion.childSessionId);
    timeline.pendingWorkerSessions.delete(childCompletion.childSessionId);
    timeline.items.push({
      kind: "worker-completion",
      id: event.id,
      turnId,
      occurredAt: event.occurredAt,
      childSessionId: childCompletion.childSessionId,
      childStatus: childCompletion.childStatus,
      goalStatus: childCompletion.goalStatus,
      goalText: childCompletion.goalText,
      evidence: childCompletion.evidence,
      pausedReason: childCompletion.pausedReason,
      text: stringValue(payload.text),
    });
    return;
  }
  const voiceMessage = realtimeVoiceMessage(timeline.t, payload);
  const sender = messageSender(payload.initiator);
  const humanInputDelegation = parseHumanInputDelegation(payload.modelContext);
  const userMessage: UserMessageItem = {
    kind: "user-message",
    id: event.id,
    ...(event.clientEventId ? { reconciliationKey: `user-message:${event.clientEventId}` } : {}),
    text: voiceMessage?.text ?? stringValue(payload.text),
    annotations: timelineAnnotations(payload.annotations),
    annotationSource: {
      kind: "user_message",
      eventId: event.id,
      eventType: "user.message",
      sequence: event.sequence,
      turnId,
      text: voiceMessage?.text ?? stringValue(payload.text),
    },
    ...(voiceMessage ? { presentation: voiceMessage.presentation } : {}),
    resources: resourceRefs(payload.resources),
    tools: toolRefs(payload.tools),
    ...(sender ? { sender } : {}),
    ...(humanInputDelegation ? { humanInputDelegation } : {}),
    occurredAt: event.occurredAt,
  };
  timeline.items.push(userMessage);
  if (
    timeline.runningTurnId !== null &&
    (payload.delivery === "steer" || payload.routing === "accepted_for_steering")
  ) {
    timeline.steerBubblesAwaitingHandover.push({
      bubble: userMessage,
      turnId: timeline.runningTurnId,
    });
  }
}

/** An answer to a question the agent asked. */
function onHumanInputResponse(
  timeline: TimelineBuild,
  event: SessionEvent,
  payload: Record<string, unknown>,
): void {
  // A structured answer resumes the frozen tool call rather than adding a
  // synthetic user.message to model history. Keep the original question
  // and the resolved human choice together as first-class chat history;
  // neither belongs behind the generic activity fold. An agent's answer
  // is the exception: readable turns fold it into work.
  const item = humanInputItemFromResponse(event, payload, timeline.humanInputRequests);
  if (!item) return;
  closeStreamingTail(timeline);
  timeline.items.push(item);
}

/** A background update that reached its end. */
function onSystemUpdateSettled(
  timeline: TimelineBuild,
  event: SessionEvent,
  payload: Record<string, unknown>,
): void {
  // An operator retirement is a passive historical receipt, not a new
  // prompt or model-input delivery. Reuse the existing agent-result row
  // while ordinary turn-input settlement metadata remains quiet.
  if (payload.notificationOnly !== true || payload.reason !== "operator_retirement") return;
  const members = machineInputMembers(payload.members).filter(
    (member) => member.kind === "child_terminal_result" && member.classification === "failure",
  );
  if (members.length === 0) return;
  for (const member of members) {
    timeline.workerSessions.add(member.sourceId);
    timeline.pendingWorkerSessions.delete(member.sourceId);
  }
  timeline.items.push({
    kind: "machine-input-batch",
    id: event.id,
    turnId: null,
    members,
    occurredAt: event.occurredAt,
  });
}

/** Background updates handed to the agent. */
function onSystemUpdateDelivered(
  timeline: TimelineBuild,
  event: SessionEvent,
  payload: Record<string, unknown>,
  turnId: string | null,
): void {
  const inputs = machineInputMembers(payload.members);
  for (const input of inputs) {
    if (input.kind === "child_terminal_result") {
      timeline.workerSessions.add(input.sourceId);
      timeline.pendingWorkerSessions.delete(input.sourceId);
    }
  }
  if (inputs.length === 0) return;
  // Background command receipts are agent-facing inputs, not chat messages.
  // The durable event remains available to the agent and audit history.
  const visibleInputs = inputs.filter((member) => member.kind !== "background_command_result");
  // Goal continuations already have GoalRows. A batch with no other
  // visible update must not interrupt an in-flight streaming message.
  if (
    visibleInputs.length === 0 ||
    visibleInputs.every((member) => member.kind === "goal_continuation")
  ) {
    return;
  }
  closeStreamingTail(timeline);
  timeline.items.push({
    kind: "machine-input-batch",
    id: event.id,
    turnId,
    members: visibleInputs,
    occurredAt: event.occurredAt,
  });
}

/** A piece of the agent's answer while it is written. */
function onAgentMessageDelta(
  timeline: TimelineBuild,
  event: SessionEvent,
  payload: Record<string, unknown>,
  turnId: string | null,
): void {
  const text = stringValue(payload.text);
  if (!text) {
    return;
  }
  const messageId = stringValue(payload.messageId);
  const messageKey = messageId ? JSON.stringify([turnId, messageId]) : null;
  // Responses providers declare the phase when they announce the item, so
  // a streaming progress note is known as commentary before it completes.
  const phase = assistantMessagePhase(payload.phase);
  if (
    (!timeline.completeHistoryPrefix && !timeline.knownMessagePrefixTurns.has(turnId)) ||
    (messageKey && timeline.incompleteMessageKeys.has(messageKey))
  ) {
    if (messageKey) timeline.incompleteMessageKeys.add(messageKey);
    return;
  }
  const identified = messageKey ? timeline.identifiedMessages.get(messageKey) : undefined;
  if (identified) {
    if (identified.annotationSource?.eventType !== "agent.message.completed") {
      identified.text += text;
      if (phase && !identified.phase) identified.phase = phase;
      rememberAgentResponse(timeline, turnId, identified, false);
    }
    return;
  }
  const open = last(timeline);
  if (!messageKey && open?.kind === "tool-call" && open.status === "running") {
    const previous = timeline.latestAgentResponseByTurn.get(turnId);
    const previousIndex = previous ? timeline.items.indexOf(previous.item) : -1;
    if (
      previous &&
      !previous.completed &&
      previousIndex >= 0 &&
      timeline.items
        .slice(previousIndex + 1)
        .every(
          (item) =>
            item.kind === "tool-call" && item.turnId === turnId && item.status === "running",
        )
    ) {
      // Legacy deltas have no provider message identity. Tool creation
      // alone is not a text boundary; completed output still is.
      previous.item.text += text;
      return;
    }
  }
  if (!messageKey && open?.kind === "agent-message" && open.streaming && open.turnId === turnId) {
    open.text += text;
    rememberAgentResponse(timeline, turnId, open, false);
    return;
  }
  closeStreamingTail(timeline);
  const item: AgentMessageItem = {
    kind: "agent-message",
    id: event.id,
    turnId,
    text,
    ...(phase ? { phase } : {}),
    streaming: true,
    occurredAt: event.occurredAt,
  };
  timeline.items.push(item);
  timeline.unsettledStreamedMessages.add(item);
  if (messageKey) timeline.identifiedMessages.set(messageKey, item);
  rememberAgentResponse(timeline, turnId, item, false);
}

/** The agent's finished message. */
function onAgentMessageCompleted(
  timeline: TimelineBuild,
  event: SessionEvent,
  payload: Record<string, unknown>,
  turnId: string | null,
): void {
  timeline.knownMessagePrefixTurns.add(turnId);
  const text = stringValue(payload.text);
  const messageId = stringValue(payload.messageId);
  const messageKey = messageId ? JSON.stringify([turnId, messageId]) : null;
  const phase = assistantMessagePhase(payload.phase);
  // Reconcile the most recent same-turn agent message — even when
  // activity (tool calls, reasoning) landed after its deltas — so the
  // completed text never duplicates the streamed one.
  let openIndex = messageKey
    ? timeline.items.indexOf(timeline.identifiedMessages.get(messageKey)!)
    : -1;
  for (let index = messageKey ? -1 : timeline.items.length - 1; index >= 0; index -= 1) {
    const candidate = timeline.items[index];
    if (candidate?.kind === "agent-message" && candidate.turnId === turnId) {
      openIndex = index;
      break;
    }
  }
  const candidate = openIndex >= 0 ? timeline.items[openIndex] : undefined;
  const open: AgentMessageItem | undefined =
    candidate?.kind === "agent-message" ? candidate : undefined;
  if (
    open &&
    (messageKey || open.streaming || !open.text || text === open.text || text.startsWith(open.text))
  ) {
    // Identity makes the final text authoritative even if it corrects the
    // draft; legacy receipts still require an extension match.
    if (!open.text || (text && (messageKey || text.startsWith(open.text)))) {
      open.text = text || open.text;
    }
    // A phase-less settlement mirror (the worker's final-output receipt)
    // must not erase the provider-declared phase captured by the SDK item.
    if (phase) open.phase = phase;
    // Completion time is what the footer shows ("finished at"); the
    // first-delta stamp stays as the stream's start.
    if (open.startedAt === undefined && open.occurredAt !== event.occurredAt) {
      open.startedAt = open.occurredAt;
    }
    open.streaming = false;
    open.occurredAt = event.occurredAt;
    open.annotationSource =
      text && open.text === text
        ? {
            kind: "assistant_message",
            eventId: event.id,
            eventType: "agent.message.completed",
            sequence: event.sequence,
            turnId,
            text,
          }
        : undefined;
    // The SDK can emit a hosted-tool item only after its provider-native
    // operation has completed, even though answer deltas were already
    // streamed. The completed message event is the durable ordering
    // authority, so move the reconciled row after any intervening tool
    // activity instead of leaving completed web searches below the answer.
    if (openIndex < timeline.items.length - 1) {
      timeline.items.splice(openIndex, 1);
      timeline.items.push(open);
    }
    timeline.unsettledStreamedMessages.delete(open);
    rememberAgentResponse(timeline, turnId, open, true);
    return;
  }
  if (text) {
    const item: AgentMessageItem = {
      kind: "agent-message",
      id: event.id,
      turnId,
      text,
      ...(phase ? { phase } : {}),
      streaming: false,
      occurredAt: event.occurredAt,
      annotationSource: {
        kind: "assistant_message",
        eventId: event.id,
        eventType: "agent.message.completed",
        sequence: event.sequence,
        turnId,
        text,
      },
    };
    timeline.items.push(item);
    if (messageKey) timeline.identifiedMessages.set(messageKey, item);
    rememberAgentResponse(timeline, turnId, item, true);
  }
}

/** A piece of the agent's reasoning. */
function onReasoningDelta(
  timeline: TimelineBuild,
  event: SessionEvent,
  turnId: string | null,
): void {
  const text = reasoningText(event.payload);
  if (!text) {
    return;
  }
  const open = last(timeline);
  if (open?.kind === "reasoning" && open.streaming && open.turnId === turnId) {
    open.text += reasoningDeltaJoiner(open.text, text) + text;
    return;
  }
  closeStreamingTail(timeline);
  timeline.items.push({
    kind: "reasoning",
    id: event.id,
    turnId,
    text,
    streaming: true,
    occurredAt: event.occurredAt,
  });
}

/** A tool call the agent made. */
function onToolCallCreated(
  timeline: TimelineBuild,
  event: SessionEvent,
  payload: Record<string, unknown>,
  turnId: string | null,
): void {
  const name = typeof payload.name === "string" ? payload.name : "tool";
  const display = parseToolDisplayMetadata(payload.display);
  const callId = typeof payload.id === "string" ? payload.id : null;
  const args = payload.arguments ?? null;
  closeStreamingTail(timeline);
  if (callId && timeline.humanInputToolCallIds.has(callId)) {
    // The matching session.humanInput.requested / response lifecycle owns
    // the visible chat card. Rendering the raw tool too would hide the
    // decision behind a duplicate generic "Ask" step.
    return;
  }
  // A worker started or messaged through tool_invoke is the same worker.
  const invoked = invokedTool(name, args);
  const workerName = invoked?.name ?? name;
  const workerArgs = invoked ? invoked.arguments : args;
  if (
    toolMatchesLeaf(workerName, WORKER_SPAWN_TOOL) ||
    toolMatchesLeaf(workerName, WORKER_MESSAGE_TOOL) ||
    toolMatchesLeaf(workerName, RETIRED_WORKER_MESSAGE_TOOL)
  ) {
    const spawn = toolMatchesLeaf(workerName, WORKER_SPAWN_TOOL);
    const title = spawn ? workerTitle(workerArgs) : null;
    const item: WorkerItem = {
      kind: "worker",
      id: event.id,
      turnId,
      callId,
      action: spawn ? "spawn" : "message",
      prompt: workerPrompt(workerArgs),
      ...(title ? { title } : {}),
      workerSessionId: extractSessionRef(workerArgs),
      failure: null,
      status: "running",
      occurredAt: event.occurredAt,
    };
    timeline.items.push(item);
    if (callId) timeline.callsById.set(callId, item);
    return;
  }
  if (LANDMARK_ONLY_TOOL_LEAVES.has(mcpToolLeaf(name))) {
    // Goal/memory landmarks arrive as goal.* / memory.* events.
    return;
  }
  // Live Responses `web_search_call` events and the later SDK
  // `RunToolCallItem` share the same item id. Merge so mid-stream cards
  // do not duplicate when the step finally materializes.
  if (callId) {
    const existing = timeline.toolCallsById.get(callId);
    if (existing) {
      if (display) existing.display = display;
      if (args != null) {
        existing.arguments = args;
      }
      if (payload.raw !== undefined) {
        existing.raw = mergeToolCallRaw(existing.raw, payload.raw);
      }
      existing.status = providerNativeToolStatus(existing.raw);
      return;
    }
  }
  const item: ToolCallItem = {
    kind: "tool-call",
    id: event.id,
    turnId,
    callId,
    name,
    ...(display ? { display } : {}),
    arguments: args,
    output: undefined,
    truncation: null,
    // The provider-native item drives the per-tool renderers (apply_patch
    // operation, computer_call action, web_search providerData, …).
    raw: payload.raw,
    status: providerNativeToolStatus(payload.raw),
    occurredAt: event.occurredAt,
  };
  timeline.items.push(item);
  if (callId) {
    timeline.toolCallsById.set(callId, item);
    timeline.callsById.set(callId, item);
  }
}

/** The result of a tool call. */
function onToolCallOutput(
  timeline: TimelineBuild,
  event: SessionEvent,
  payload: Record<string, unknown>,
  turnId: string | null,
): void {
  const callId = typeof payload.id === "string" ? payload.id : null;
  const target = findOpenCall(timeline.items, callId, timeline.callsById);
  if (!target) {
    return;
  }
  resolvePresentationWait(timeline, event, turnId ?? target.turnId);
  if (target.kind === "worker") {
    // A worker spawn/message that returns an error flag (or an MCP
    // isError result) settles to "failed" too, so WorkerRow surfaces it.
    target.status = isErrorOutput(payload) ? "failed" : "complete";
    target.workerSessionId = target.workerSessionId ?? extractSessionRef(payload.output);
    target.failure = target.status === "failed" ? workerFailure(payload.output) : null;
    // A spawned or re-messaged worker owes this session a result.
    if (target.status === "complete" && target.workerSessionId) {
      if (target.action === "spawn") timeline.workerSessions.add(target.workerSessionId);
      if (timeline.workerSessions.has(target.workerSessionId)) {
        timeline.pendingWorkerSessions.add(target.workerSessionId);
      }
    }
    return;
  }
  // An output carrying an explicit error flag (or an MCP isError result)
  // settles the tool to "failed" so the renderer can surface it loudly.
  const truncation = toolCallTruncation(payload);
  const previewFact = toolOutputPreviewFact(payload);
  const previewRead = previewFact
    ? timeline.options.toolOutputs?.(event.id, event.sequence, event.turnId ?? null)
    : undefined;
  // An exact read that landed replaced this event; a forged fact on an
  // exact output must not ask again.
  const outputPreview: ToolOutputPreview | null =
    previewFact && previewRead?.state !== "loaded"
      ? {
          shape: previewFact.shape,
          originalBytes: previewFact.originalBytes,
          previewBytes: previewFact.previewBytes,
          state: previewRead?.state ?? "preview",
          ...(previewRead ? { load: previewRead.load } : {}),
        }
      : null;
  target.status = isErrorOutput(payload) ? "failed" : "complete";
  delete target.awaitingApproval;
  target.output = Object.prototype.hasOwnProperty.call(payload, "output")
    ? payload.output
    : truncation && typeof payload.preview === "string"
      ? payload.preview
      : payload.output;
  target.truncation = truncation;
  target.outputPreview = outputPreview;
  const sourceText = timelineAnnotationToolOutputText(
    Object.prototype.hasOwnProperty.call(payload, "output") ? payload.output : payload.preview,
  );
  // Annotations anchor in the exact text, which a preview is not.
  if (sourceText !== null && !outputPreview) {
    target.annotationSource = {
      kind: "tool_output",
      eventId: event.id,
      eventType: "agent.toolCall.output",
      sequence: event.sequence,
      turnId,
      text: sourceText,
      label: target.name,
    };
  }
  // A refused Skill, instruction, or Knowledge change is told to the
  // person outside the folded work row, whatever the agent then says.
  const learningRefusal = learningRefusalFromToolOutput(payload.output);
  if (learningRefusal) {
    const key = JSON.stringify([
      turnId ?? target.turnId,
      learningRefusal.destination,
      learningRefusal.reason,
      learningRefusal.skillId ?? null,
    ]);
    if (!timeline.learningRefusalNotices.has(key)) {
      timeline.learningRefusalNotices.add(key);
      closeStreamingTail(timeline);
      timeline.items.push({
        kind: "notice",
        id: `${event.id}-learning-refusal`,
        tone: "failed",
        text: learningRefusalText(timeline.t, learningRefusal),
        learningRefusal,
        occurredAt: event.occurredAt,
      });
    }
  }
  // A tool refused for a missing verified card is told to the person at
  // that step, once per turn, with the way to continue.
  if (cardRequiredFromToolOutput(payload.output)) {
    const key = turnId ?? target.turnId ?? event.id;
    if (!timeline.cardRequiredNotices.has(key)) {
      timeline.cardRequiredNotices.add(key);
      closeStreamingTail(timeline);
      timeline.items.push({
        kind: "notice",
        id: `${event.id}-card-required`,
        tone: "failed",
        text: timeline.t("lib.format.sandboxUnavailableInApp"),
        cardRequired: true,
        occurredAt: event.occurredAt,
      });
    }
  }
}

/** A turn that starts running. */
function onTurnStarted(timeline: TimelineBuild, event: SessionEvent, turnId: string | null): void {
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

/** Work on the turn's machine. */
function onSandboxOperation(
  timeline: TimelineBuild,
  event: SessionEvent,
  payload: Record<string, unknown>,
  turnId: string | null,
): void {
  const name = typeof payload.name === "string" ? payload.name : "sandbox";
  const status = event.type.endsWith(".failed")
    ? payload.expectedTransition === true
      ? "cancelled"
      : "failed"
    : event.type.endsWith(".completed")
      ? "complete"
      : "running";
  const origin =
    payload.origin === "created" || payload.origin === "restored" || payload.origin === "resumed"
      ? payload.origin
      : null;
  const startupPhase = startupPhaseForSandboxOperation(name);
  if (startupPhase) {
    closeStreamingTail(timeline);
    settleStartupPhase(
      timeline,
      startupPhase,
      status,
      numberOrNull(payload.durationMs),
      origin,
      0,
      undefined,
      undefined,
      status === "cancelled"
        ? (startupLifecycleWaitReason(payload) ??
            (payload.failureCode === "rotation_in_progress" ? "rotation_in_progress" : undefined))
        : undefined,
    );
    recordStartupFailureDetail(timeline, startupPhase, payload);
    return;
  }
  // Routine per-turn platform plumbing that runs before EVERY turn to
  // guarantee box contents survive a re-warm — NOT the agent redoing work:
  //   - repository-clone: idempotent clone check + off-manifest token re-seed;
  //   - file-resource-download: idempotent `if [ ! -f ] then curl` (skips
  //     when the attached file is already on the box — see
  //     sandboxFileDownloadCommand), so an uploaded image is not re-fetched;
  //     the operation still emits every turn even when it does nothing.
  // Rendering either every turn reads as churn. Only FAILURES surface, and
  // they surface loudly — the failed event below creates its own item even
  // without a started row.
  //   - optional-repository-access: the worker's per-turn report of an
  //     automatically attached repository that sat the turn out, reported
  //     like a skipped optional clone (event payload + log, no row).
  if (
    (name === "repository-clone" ||
      name === "file-resource-download" ||
      name === "optional-repository-access") &&
    status !== "failed"
  ) {
    return;
  }
  const existing = findOpenSandbox(timeline.items, name);
  if (existing && status !== "running") {
    existing.status = status;
    if (origin) existing.origin = origin;
    const message = presentFailure(
      timeline.t,
      payload,
      timeline.options.showPurchasePrompts,
    ).reason;
    if (message) {
      existing.output = existing.output ? `${existing.output}\n${message}` : message;
    }
    return;
  }
  if (!existing) {
    closeStreamingTail(timeline);
    timeline.items.push({
      kind: "sandbox",
      id: event.id,
      turnId,
      name,
      command: typeof payload.command === "string" ? payload.command : null,
      output:
        presentFailure(timeline.t, payload, timeline.options.showPurchasePrompts).reason ?? "",
      origin,
      status,
      occurredAt: event.occurredAt,
    });
  }
}

/** A request to the model. */
function onModelRequest(timeline: TimelineBuild, payload: Record<string, unknown>): void {
  const requestPhase = typeof payload.phase === "string" ? payload.phase : null;
  const status =
    requestPhase === "started"
      ? "running"
      : requestPhase === "first_byte" || requestPhase === "first_event"
        ? "complete"
        : requestPhase === "failed" || requestPhase === "timed_out"
          ? "failed"
          : null;
  if (status) {
    if (status === "running") closeStreamingTail(timeline);
    settleStartupPhase(
      timeline,
      "provider_first_byte",
      status,
      status === "running" ? null : numberOrNull(payload.durationMs),
      null,
      status === "running" ? 2 : 1,
    );
    recordStartupFailureDetail(timeline, "provider_first_byte", payload);
  }
}

/** Output of a command on the machine. */
function onSandboxOutput(timeline: TimelineBuild, payload: Record<string, unknown>): void {
  // `chunk` is the canonical wire field; text/output are legacy shapes.
  const text =
    typeof payload.chunk === "string"
      ? payload.chunk
      : typeof payload.text === "string"
        ? payload.text
        : typeof payload.output === "string"
          ? payload.output
          : "";
  if (!text) {
    return;
  }
  // Attach to the named operation when the payload carries one;
  // otherwise the latest running operation is the best available owner.
  const open =
    (typeof payload.name === "string"
      ? findOpenSandbox(timeline.items, payload.name)
      : undefined) ??
    [...timeline.items]
      .reverse()
      .find((item): item is SandboxItem => item.kind === "sandbox" && item.status === "running");
  if (open) {
    open.output += text;
  }
}

/** The chat's own status. */
function onStatusChanged(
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

/** A machine refused because no card is on file. */
function onCardRequired(timeline: TimelineBuild, event: SessionEvent, turnId: string | null): void {
  // The lasting record of a tool refused for a missing verified card:
  // it is in the conversation whenever the chat is read, unlike the
  // refused result, which is one of the turn's steps. Once per turn,
  // shared with the result's own notice below.
  const key = turnId ?? event.id;
  if (!timeline.cardRequiredNotices.has(key)) {
    timeline.cardRequiredNotices.add(key);
    closeStreamingTail(timeline);
    timeline.items.push({
      kind: "notice",
      id: `${event.id}-card-required`,
      tone: "failed",
      text: timeline.t("lib.format.sandboxUnavailableInApp"),
      cardRequired: true,
      occurredAt: event.occurredAt,
    });
  }
}

/** How a lost machine is brought back. */
function onSandboxRecoverySelected(
  timeline: TimelineBuild,
  event: SessionEvent,
  payload: Record<string, unknown>,
): void {
  if (payload.mode === "fresh_workspace" && typeof payload.text === "string")
    timeline.items.push({
      kind: "notice",
      id: event.id,
      tone: "input",
      text: payload.text,
      occurredAt: event.occurredAt,
    });
  else if (payload.mode === "checkpoint" && typeof payload.capturedAt === "string") {
    const capturedAt = new Date(payload.capturedAt);
    if (!Number.isNaN(capturedAt.getTime()))
      timeline.items.push({
        kind: "notice",
        id: event.id,
        tone: "input",
        text: timeline.t("timeline.projection.restoredFromOlderSave", {
          time: capturedAt.toLocaleString(timeline.t.locale, {
            dateStyle: "medium",
            timeStyle: "short",
          }),
        }),
        occurredAt: event.occurredAt,
      });
  }
}

/** A machine that was stopped. */
function onBoxTerminated(
  timeline: TimelineBuild,
  event: SessionEvent,
  payload: Record<string, unknown>,
): void {
  // Most shutdowns save the workspace and say nothing. Only a shutdown
  // that could not save it, or saved it without rebuildable folders,
  // is worth telling the person.
  if (payload.drainReason === "group_end") {
    // Deleted with nothing saved, because every chat of it was archived.
    timeline.items.push({
      kind: "notice",
      id: event.id,
      tone: "input",
      text: timeline.t("timeline.projection.sandboxDeletedWhileArchived"),
      occurredAt: event.occurredAt,
    });
  } else if (payload.captureAbandoned === true) {
    const unsavedSince =
      typeof payload.unsavedSince === "string" ? new Date(payload.unsavedSince) : null;
    timeline.items.push({
      kind: "notice",
      id: event.id,
      tone: "input",
      text:
        unsavedSince && !Number.isNaN(unsavedSince.getTime())
          ? timeline.t("timeline.projection.filesChangedAfterCouldNotBeSaved", {
              time: unsavedSince.toLocaleString(timeline.t.locale, {
                dateStyle: "medium",
                timeStyle: "short",
              }),
            })
          : timeline.t("timeline.projection.filesCouldNotBeSaved"),
      occurredAt: event.occurredAt,
    });
  } else if (
    payload.persisted === true &&
    Array.isArray(payload.omittedPaths) &&
    payload.omittedPaths.length > 0
  ) {
    const paths = payload.omittedPaths.filter(
      (path): path is string => typeof path === "string" && path.length > 0,
    );
    if (paths.length > 0)
      timeline.items.push({
        kind: "notice",
        id: event.id,
        tone: "input",
        // A long list would bury the notice: past a few folders, name
        // each kind once (node_modules, .venv, ...), a short list by
        // construction.
        text: timeline.t("timeline.projection.savedWithoutRebuildableFolders", {
          folders:
            paths.length > SAVED_WITHOUT_FOLDERS_SHOWN
              ? [...new Set(paths.map((path) => path.slice(path.lastIndexOf("/") + 1)))]
                  .slice(0, SAVED_WITHOUT_FOLDERS_SHOWN)
                  .join(", ")
              : paths.join(", "),
        }),
        occurredAt: event.occurredAt,
      });
  }
}

/** A switch to another subscription account. */
function onAccountSwitched(
  timeline: TimelineBuild,
  event: SessionEvent,
  payload: Record<string, unknown>,
): void {
  // One neutral receipt, not its provider-specific compatibility alias.
  // Never expose connection ids, personal labels, or provider error text.
  const text =
    payload.reason === "return_to_preferred"
      ? timeline.t("timeline.projection.returnedToYourPreferredModel")
      : payload.reason === "failover_cross_provider"
        ? timeline.t("timeline.projection.switchedToAFallbackModel")
        : timeline.t("timeline.projection.switchedToAnotherSubscriptionAccount");
  timeline.items.push({
    kind: "notice",
    id: event.id,
    tone: "input",
    text,
    occurredAt: event.occurredAt,
  });
}

/** A turn waiting for model capacity. */
function onCapacityWaiting(
  timeline: TimelineBuild,
  event: SessionEvent,
  payload: Record<string, unknown>,
  turnId: string | null,
): void {
  const capacityWait = capacityWaitPresentation(timeline.t, payload, turnId);
  const item: NoticeItem = {
    kind: "notice",
    id: event.id,
    tone: "waiting",
    text: capacityWait.text,
    capacityWait: {
      turnId: capacityWait.turnId,
      label: capacityWait.label,
      detail: capacityWait.detail,
    },
    occurredAt: event.occurredAt,
  };
  // A re-armed wait continues the same blocked span; one live wait per turn.
  timeline.openCapacityWaits = timeline.openCapacityWaits.filter((open) => {
    if ((open.capacityWait?.turnId ?? null) !== turnId) return true;
    open.resolvedAt = event.occurredAt;
    return false;
  });
  timeline.items.push(item);
  timeline.openCapacityWaits.push(item);
}

/** A turn waiting for the person to approve something. */
function onRequiresAction(
  timeline: TimelineBuild,
  event: SessionEvent,
  payload: Record<string, unknown>,
  turnId: string | null,
): void {
  finalizeOpen(timeline, turnId, "complete", event.occurredAt);
  const askedIn = turnId ?? timeline.presentationTurnId;
  const rounds = approvalRoundsOf(payload);
  const decidedAlready = (id: string) =>
    timeline.approvalDecisions.get(approvalKey(askedIn, id, rounds.get(id)));
  // The calls named here have not run: they wait for the person.
  for (const callId of approvalCallIds(payload)) {
    const call = timeline.callsById.get(callId);
    if (
      call?.kind === "tool-call" &&
      call.status === "complete" &&
      call.output == null &&
      !decidedAlready(callId)
    ) {
      call.awaitingApproval = true;
    }
  }
  const approvalActions = approvalActionsOf(payload).map((action) => {
    const earlier = timeline.approvalWordingById.get(action.id);
    if (earlier) {
      const { facts: _later, ...rest } = action;
      return { ...rest, ...earlier };
    }
    const worded = { ...action, title: action.title ?? null };
    if (worded.title)
      timeline.approvalWordingById.set(action.id, {
        title: worded.title,
        ...(action.facts ? { facts: action.facts } : {}),
      });
    return worded;
  });
  const notice: NoticeItem = {
    kind: "notice",
    id: event.id,
    tone: "waiting",
    text: timeline.t("timeline.projection.approvalNeededTheTurnIs"),
    approval: true,
    ...(askedIn ? { approvalTurnId: askedIn } : {}),
    ...(approvalActions.length > 0 ? { approvalActions } : {}),
    occurredAt: event.occurredAt,
  };
  for (const action of approvalActions) {
    const known = decidedAlready(action.id);
    if (known) {
      action.decision = known;
      continue;
    }
    // A wait that had already ended is a separate ask, not this one again.
    const key = approvalKey(askedIn, action.id, rounds.get(action.id));
    const waits = (timeline.approvalWaitsByKey.get(key) ?? []).filter(
      (wait) => !wait.notice.resolvedAt,
    );
    waits.push({ notice, turnId });
    timeline.approvalWaitsByKey.set(key, waits);
  }
  timeline.latestApprovalWaitByTurn.set(askedIn, {
    notice,
    approvalId: stringValue(payload.approvalId),
  });
  if (
    approvalActions.length > 0 &&
    approvalActions.every((action) => action.decision !== undefined)
  ) {
    // Everything it asks was already answered: it is history at once.
    notice.resolvedAt = event.occurredAt;
    timeline.items.push(notice);
  } else {
    rememberPresentationWait(timeline, notice, turnId);
  }
}

/** The person's answer to an approval. */
function onApprovalDecision(
  timeline: TimelineBuild,
  event: SessionEvent,
  payload: Record<string, unknown>,
  turnId: string | null,
): void {
  // The person answered: the wait reads as answered at once, saying how,
  // rather than waiting for the run to resume.
  if (event.duplicateOfEventId) return;
  const approvalId = stringValue(payload.approvalId);
  if (!approvalId || (payload.decision !== "approve" && payload.decision !== "reject")) return;
  // Opengeni itself rejects a call it refused or whose approval expired;
  // that is not the person's answer and never reads as theirs.
  const automatic =
    payload.decision === "reject" &&
    (payload.refusal !== undefined || event.clientEventId?.startsWith("system:") === true);
  const decision = automatic ? "automatic_reject" : payload.decision;
  const round = typeof payload.elicitationRound === "number" ? payload.elicitationRound : undefined;
  let key = approvalKey(turnId ?? timeline.presentationTurnId, approvalId, round);
  if (!timeline.approvalWaitsByKey.has(key) && (turnId === null || round === undefined)) {
    // An older decision can lack its turn or its MCP question round: it
    // answers the latest open question with its id that matches what it
    // does carry.
    for (const asked of timeline.approvalWaitsByKey.keys()) {
      const [askedTurn, askedId, askedRound] = asked.split("\u0000");
      if (askedId !== approvalId) continue;
      if (turnId !== null && askedTurn !== turnId) continue;
      if (round !== undefined && askedRound !== String(round)) continue;
      key = asked;
    }
  }
  timeline.approvalDecisions.set(key, decision);
  // The call it names stops waiting too: an approved call runs now, a
  // rejected one never will.
  const call = timeline.callsById.get(approvalId);
  if (call?.kind === "tool-call" && call.awaitingApproval) {
    delete call.awaitingApproval;
    if (decision === "approve") call.status = "running";
    else call.approvalRejected = automatic ? "automatic" : "person";
  }
  const waits = timeline.approvalWaitsByKey.get(key);
  if (!waits) {
    // An older request lists no actions: a decision for its turn answers
    // it, unless the request named another approval. Another turn's
    // decision never does.
    const latest = timeline.latestApprovalWaitByTurn.get(turnId ?? timeline.presentationTurnId);
    if (
      latest &&
      !latest.notice.approvalActions?.length &&
      (!latest.approvalId || latest.approvalId === approvalId)
    ) {
      latest.notice.unmatchedDecision = automatic ? "automatic" : "person";
    }
    return;
  }
  timeline.approvalWaitsByKey.delete(key);
  for (const open of waits) {
    const action = open.notice.approvalActions?.find((each) => each.id === approvalId);
    if (action) action.decision = decision;
    if (open.notice.approvalActions?.every((each) => each.decision !== undefined)) {
      resolveAnsweredApprovalWait(timeline, event, open.notice, turnId ?? open.turnId);
    }
  }
}

/** Summarising earlier messages has started. */
function onCompactionStarted(
  timeline: TimelineBuild,
  event: SessionEvent,
  payload: Record<string, unknown>,
  turnId: string | null,
): void {
  closeStreamingTail(timeline);
  settleOrPushContextCompaction(timeline.items, {
    id: event.id,
    turnId,
    phase: "started",
    trigger: compactionTrigger(payload),
    estimatedTokensBefore: numberOrNull(payload.estimatedTokensBefore),
    estimatedTokensAfter: null,
    skipReason: null,
    providerRejection: null,
    implementation: typeof payload.implementation === "string" ? payload.implementation : null,
    occurredAt: event.occurredAt,
  });
}

/** Earlier messages were summarised. */
function onContextCompacted(
  timeline: TimelineBuild,
  event: SessionEvent,
  payload: Record<string, unknown>,
  turnId: string | null,
): void {
  closeStreamingTail(timeline);
  // A checkpoint that trimmed history keeps why its summary failed.
  const fallback = asRecord(payload.fallback);
  const providerMessage = compactionProviderMessage(fallback);
  settleOrPushContextCompaction(timeline.items, {
    id: event.id,
    turnId,
    phase: "compacted",
    trigger: compactionTrigger(payload),
    estimatedTokensBefore: numberOrNull(payload.estimatedTokensBefore),
    estimatedTokensAfter: numberOrNull(payload.estimatedTokensAfter),
    skipReason: null,
    providerRejection: compactionProviderRejection(fallback),
    ...(providerMessage ? { providerMessage } : {}),
    implementation: typeof payload.implementation === "string" ? payload.implementation : null,
    occurredAt: event.occurredAt,
  });
}

/** A summary that was not needed. */
function onCompactionSkipped(
  timeline: TimelineBuild,
  event: SessionEvent,
  payload: Record<string, unknown>,
  turnId: string | null,
): void {
  closeStreamingTail(timeline);
  const providerMessage = compactionProviderMessage(payload);
  settleOrPushContextCompaction(timeline.items, {
    id: event.id,
    turnId,
    phase: "skipped",
    trigger: compactionTrigger(payload),
    estimatedTokensBefore: numberOrNull(payload.estimatedTokensBefore),
    estimatedTokensAfter: null,
    skipReason: typeof payload.reason === "string" ? payload.reason : null,
    providerRejection: compactionProviderRejection(payload),
    ...(providerMessage ? { providerMessage } : {}),
    implementation: typeof payload.implementation === "string" ? payload.implementation : null,
    occurredAt: event.occurredAt,
  });
}

/** A turn that is tried again. */
function onRecoveryRequested(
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

/** A connection that needs the person to sign in. */
function onAuthNeeded(
  timeline: TimelineBuild,
  event: SessionEvent,
  payload: Record<string, unknown>,
  turnId: string | null,
): void {
  const capability = capabilityAuthorizationRequest(payload.capability);
  const setupRequest = customMcpSetupRequest(payload.setupRequest);
  if (
    event.type === "tool.auth_needed" &&
    !stringValue(payload.toolName) &&
    stringValue(payload.serverId) !== "codex_apps"
  ) {
    // Historical optional-MCP initialize/tools-list credential misses are
    // setup availability, not evidence of a concrete conversational tool
    // call. Keep the raw event in Debug/audit but do not manufacture an
    // actionable reconnect card in the transcript. Actual tools/call auth
    // failures carry a concrete toolName and remain visible.
    return;
  }
  // Keep the whole structured payload — the renderer turns it into a clean
  // inline reconnect card, and the app starts the recovery flow off the
  // connectionId/resource. Losing it to a plain-text notice was the ugly
  // "linear.app needs to be reconnected." line users complained about.
  closeStreamingTail(timeline);
  timeline.items.push({
    kind: "auth-needed",
    id: event.id,
    turnId,
    serverId: typeof payload.serverId === "string" ? payload.serverId : null,
    canonicalServerId:
      typeof payload.canonicalServerId === "string" ? payload.canonicalServerId : null,
    connectionSubjectScope:
      payload.connectionSubjectScope === "subject" || payload.connectionSubjectScope === "workspace"
        ? payload.connectionSubjectScope
        : null,
    source:
      capability || setupRequest
        ? "capability"
        : event.type === "tool.auth_needed"
          ? "tool"
          : "credential",
    providerDomain: stringValue(payload.providerDomain),
    connectionId: typeof payload.connectionId === "string" ? payload.connectionId : null,
    authoritySource: payload.authoritySource === "host" ? "host" : null,
    // The exact account reason beside a legacy-safe reason, when known.
    reason:
      payload.accountReason === "account_scope_fixed"
        ? "account_scope_fixed"
        : authNeededReason(
            payload.authoritySource === "host" && typeof payload.authorizationUrl === "string"
              ? (payload.hostReason ?? payload.reason)
              : payload.reason,
          ),
    scopes: stringList(payload.scopes),
    resource: typeof payload.resource === "string" ? payload.resource : null,
    toolName: typeof payload.toolName === "string" ? payload.toolName : null,
    authorizationUrl:
      typeof payload.authorizationUrl === "string" ? payload.authorizationUrl : null,
    capability,
    setupRequest,
    requestedSandboxId: stringValue(payload.requestedSandboxId) || null,
    ...(payload.purpose === "chrome" ? { purpose: "chrome" as const } : {}),
    occurredAt: event.occurredAt,
  });
}

/** A turn that finished. */
function onTurnCompleted(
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

/** A turn that failed. */
function onTurnFailed(
  timeline: TimelineBuild,
  event: SessionEvent,
  payload: Record<string, unknown>,
  turnId: string | null,
): void {
  timeline.steerBubblesAwaitingHandover = [];
  endApprovalWaits(timeline, event, turnId);
  takeAgentResponse(timeline, turnId);
  takePendingWaitOutcome(timeline, turnId);
  const hadActivity = hasTurnActivity(timeline.items, turnId);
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
function onTurnCancelled(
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
  const hadActivity = hasTurnActivity(timeline.items, turnId);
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

/** A confirmed instruction change found again after a restart. */
function onInstructionRecovered(
  timeline: TimelineBuild,
  event: SessionEvent,
  payload: Record<string, unknown>,
): void {
  const receipt = asRecord(payload.receipt);
  if (receipt.outcome !== "published") return;
  closeStreamingTail(timeline);
  timeline.items.push({
    kind: "notice",
    id: event.id,
    tone: "input",
    text: timeline.t("timeline.projection.yourPreviouslyApprovedWorkspaceInstruction"),
    occurredAt: event.occurredAt,
  });
}

/** Saved knowledge and its sources. */
function onKnowledgeEvent(
  timeline: TimelineBuild,
  event: SessionEvent,
  payload: Record<string, unknown>,
  turnId: string | null,
): void {
  const receipt = asRecord(payload.receipt);
  const outcome = event.type === "knowledge.source.failed" ? "failed" : receipt.outcome;
  if (
    (event.type !== "knowledge.confirmation.recovered" && typeof payload.fileId !== "string") ||
    !["published", "pending", "rejected", "archived", "failed"].includes(String(outcome))
  )
    return;
  closeStreamingTail(timeline);
  timeline.items.push({
    kind: "knowledge",
    id: event.id,
    turnId,
    fileId: typeof payload.fileId === "string" ? payload.fileId : undefined,
    filename: typeof payload.filename === "string" ? payload.filename : undefined,
    entryId: typeof receipt.entryId === "string" ? receipt.entryId : undefined,
    status: outcome === "failed" ? "failed" : "complete",
    outcome: outcome as "published" | "pending" | "rejected" | "archived" | "failed",
    occurredAt: event.occurredAt,
  });
}

/** A saved or corrected memory. */
function onMemoryEvent(
  timeline: TimelineBuild,
  event: SessionEvent,
  payload: Record<string, unknown>,
  turnId: string | null,
): void {
  // A first-party memory write is a discrete step, not streamed text, so it
  // ends whatever was streaming (mirrors tool/sandbox pushes). A payload
  // missing the memory id is malformed and dropped rather than shown blank.
  const memory = memoryItem(event.id, event.type, turnId, payload, event.occurredAt);
  if (memory) {
    closeStreamingTail(timeline);
    timeline.items.push(memory);
  }
}

/** A change to the chat's goal. */
function onGoalEvent(
  timeline: TimelineBuild,
  event: SessionEvent,
  payload: Record<string, unknown>,
  turnId: string | null,
): void {
  if (event.type === "goal.held" && payload.actor === "agent") {
    rememberPendingWaitOutcome(timeline.pendingWaitOutcomeByTurn, event, payload, turnId);
  }
  // Agent tool mutations already appear as tool-call rows in the activity
  // cluster. Re-emitting them as GoalRow landmarks splits "N steps" mid-turn.
  if (shouldSuppressAgentGoalLandmark(event.type, payload)) {
    return;
  }
  timeline.items.push({
    kind: "goal",
    id: event.id,
    action: event.type.slice("goal.".length) as GoalItem["action"],
    text:
      event.type === "goal.held" && typeof payload.reason === "string" && payload.reason
        ? payload.reason
        : goalText(payload),
    occurredAt: event.occurredAt,
  });
}

/** Which turn runs now, which wait ended and how far back the messages are complete. */
function noteTurnProgress(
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

/** The turn attempt that startup steps of this event belong to. */
function noteStartupAttempt(
  timeline: TimelineBuild,
  event: SessionEvent,
  payload: Record<string, unknown>,
  turnId: string | null,
): void {
  timeline.startupEvent = event;
  timeline.startupTurnId = turnId;
  timeline.startupAttemptId =
    (typeof event.turnAttemptId === "string" ? event.turnAttemptId : null) ??
    stringValue(payload.attemptId);
  timeline.startupRecoveryRevision = turnId
    ? (timeline.startupRecoveryRevisionByTurn.get(turnId) ?? 0)
    : 0;
}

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

/** What a quiet automation run may hold and still leave the chat. */
const QUIET_RUN_ITEM_KINDS: ReadonlySet<TimelineItem["kind"]> = new Set([
  "agent-message",
  "reasoning",
  "tool-call",
  "worker",
  "sandbox",
  "startup-phase",
  "machine-input-batch",
  "context-compaction",
  "memory",
  "knowledge",
  "turn-end",
  "turn-steps",
]);

/**
 * A final answer of exactly `NO_REPLY` means "nothing for the person here",
 * so the token itself is never drawn (nor its first letters while it
 * streams). An automation run that settles with it leaves the chat
 * entirely: its line saying what happened, its work and its answer. A run
 * that holds anything for the reader (a question, a connect card, a failure)
 * stays, without the token.
 */
function withoutQuietReplies(items: TimelineItem[]): TimelineItem[] {
  const answers = new Map<string, AgentMessageItem>();
  const automationTurns = new Set<string>();
  const loudTurns = new Set<string>();
  for (const item of items) {
    const turnId = "turnId" in item ? item.turnId : null;
    if (!turnId) continue;
    if (item.kind === "agent-message" && item.phase !== "commentary") answers.set(turnId, item);
    if (
      item.kind === "machine-input-batch" &&
      item.members.length > 0 &&
      item.members.every((member) => member.kind === "scheduled_occurrence")
    ) {
      automationTurns.add(turnId);
    }
    if (
      !QUIET_RUN_ITEM_KINDS.has(item.kind) ||
      (item.kind === "turn-end" && item.outcome !== "complete")
    ) {
      loudTurns.add(turnId);
    }
  }
  const hiddenAnswers = new Set<AgentMessageItem>();
  const quietTurns = new Set<string>();
  for (const [turnId, answer] of answers) {
    if (answer.streaming ? mayBecomeNoReplyText(answer.text) : isNoReplyText(answer.text)) {
      hiddenAnswers.add(answer);
      if (!answer.streaming && automationTurns.has(turnId) && !loudTurns.has(turnId)) {
        quietTurns.add(turnId);
      }
    }
  }
  if (hiddenAnswers.size === 0) return items;
  return items.filter((item) => {
    if (item.kind === "agent-message" && hiddenAnswers.has(item)) return false;
    const turnId = "turnId" in item ? item.turnId : null;
    return !(turnId && quietTurns.has(turnId));
  });
}

function automationRunTurnIds(items: readonly TimelineItem[]): Set<string> {
  const turns = new Set<string>();
  for (const item of items) {
    if (
      item.kind === "machine-input-batch" &&
      item.turnId &&
      item.members.length > 0 &&
      item.members.every((member) => member.kind === "scheduled_occurrence")
    ) {
      turns.add(item.turnId);
    }
  }
  return turns;
}

/**
 * Automation runs as a person who never sees the agent's work reads them
 * (`agentSignals: false`): the line saying what happened and the answer,
 * plus anything that waits on them (a question, an approval, a connect
 * card). Steps, narration, working rows and plain failures stay out; the
 * line appears only once there is something under it, so a run that is
 * still working or ends with nothing for the person never shows.
 */
export function automationRunOutcomesOnly(items: TimelineItem[]): TimelineItem[] {
  const runs = automationRunTurnIds(items);
  if (runs.size === 0) return items;
  const runOf = (item: TimelineItem): string | null => {
    const turnId = "turnId" in item ? item.turnId : null;
    return turnId && runs.has(turnId) ? turnId : null;
  };
  const shown = (item: TimelineItem): boolean => {
    if (item.kind === "machine-input-batch" || item.kind === "turn-end") return false;
    if (item.kind === "agent-message") return item.phase !== "commentary";
    return !QUIET_RUN_ITEM_KINDS.has(item.kind);
  };
  const runsWithOutcome = new Set<string>();
  for (const item of items) {
    const run = runOf(item);
    if (run && shown(item)) runsWithOutcome.add(run);
  }
  return items.flatMap((item): TimelineItem[] => {
    const run = runOf(item);
    if (!run || shown(item)) return [item];
    if (item.kind === "machine-input-batch") return runsWithOutcome.has(run) ? [item] : [];
    // The run's end stays so the chat knows it finished, as a plain
    // completion: a failure only an operator can act on draws nothing.
    if (item.kind === "turn-end") {
      if (item.outcome !== "failed") return [item];
      const { failureDetail: _detail, ...end } = item;
      return [{ ...end, outcome: "complete", failureText: null }];
    }
    return [];
  });
}

/**
 * A voice request shows its transcript. A voice handoff's stored text is a
 * fixed English notice, not something the person said, so it shows in the
 * reader's language.
 */
function realtimeVoiceMessage(
  t: OpenGeniText,
  payload: Record<string, unknown>,
): {
  text: string;
  presentation: {
    kind: "realtime_voice" | "realtime_voice_handoff";
    context: string;
  };
} | null {
  const presentation = asRecord(payload.presentation);
  const visibleText = stringValue(payload.text);
  if (presentation.kind === "realtime_voice" || presentation.kind === "realtime_voice_handoff") {
    const context = stringValue(presentation.context);
    if (!visibleText || !context) return null;
    return {
      text:
        presentation.kind === "realtime_voice_handoff"
          ? t("timeline.projection.voiceSessionEnded")
          : visibleText,
      presentation: { kind: presentation.kind, context },
    };
  }
  return null;
}

function humanInputRequestsById(events: SessionEvent[]): Map<string, Record<string, unknown>> {
  const requests = new Map<string, Record<string, unknown>>();
  for (const event of events) {
    if (event.type !== "session.humanInput.requested") continue;
    const request = asRecord(asRecord(event.payload).request);
    const requestId = stringValue(request.id);
    if (requestId) requests.set(requestId, request);
  }
  return requests;
}

function humanInputItemFromResponse(
  event: SessionEvent,
  payload: Record<string, unknown>,
  requests: Map<string, Record<string, unknown>>,
): HumanInputItem | null {
  const response = asRecord(payload.response);
  const outcome = response.outcome;
  if (
    outcome !== "answered" &&
    outcome !== "skipped" &&
    outcome !== "expired" &&
    outcome !== "cancelled"
  ) {
    return null;
  }

  const requestId = stringValue(payload.requestId);
  const request = requests.get(requestId);
  const questions = humanInputQuestions(request?.questions);
  const normalizedResponse: HumanInputResponse =
    outcome === "answered"
      ? {
          outcome,
          answers: Array.isArray(response.answers)
            ? response.answers
                .map(asRecord)
                .map(humanInputAnswer)
                .filter((answer): answer is HumanInputAnswer => answer !== null)
            : [],
        }
      : outcome === "skipped" && response.agentDecides === true
        ? { outcome, agentDecides: true }
        : { outcome };
  const questionsById = new Map(questions.map((question) => [question.id, question]));
  const answers =
    normalizedResponse.outcome === "answered"
      ? normalizedResponse.answers.map((answer) =>
          humanInputAnswerSummary(answer, questionsById.get(answer.questionId)),
        )
      : [];
  return {
    kind: "human-input",
    id: event.id,
    turnId: event.turnId ?? null,
    requestId,
    questions,
    response: normalizedResponse,
    answers,
    answeredByAgent: payload.respondedByKind === "agent_attempt",
    occurredAt: event.occurredAt,
  };
}

function humanInputQuestions(value: unknown): HumanInputQuestion[] {
  if (!Array.isArray(value)) return [];
  return value.map(asRecord).flatMap((question) => {
    const id = stringValue(question.id);
    const prompt = stringValue(question.prompt);
    const kind = question.kind;
    if (
      !id ||
      !prompt ||
      (kind !== "text" && kind !== "single_select" && kind !== "multi_select" && kind !== "secret")
    ) {
      return [];
    }
    // Secret questions keep their spec (names and hints only; never a value).
    const secret = kind === "secret" ? humanInputSecretSpec(question.secret) : null;
    if (kind === "secret" && !secret) return [];
    const options = Array.isArray(question.options)
      ? question.options.map(asRecord).flatMap((option) => {
          const optionId = stringValue(option.id);
          const label = stringValue(option.label);
          return optionId && label
            ? [{ id: optionId, label, description: stringValue(option.description) || null }]
            : [];
        })
      : [];
    return [
      {
        id,
        kind,
        prompt,
        label: stringValue(question.label) || null,
        helpText: stringValue(question.helpText) || null,
        options,
        required: question.required === true,
        allowOther: question.allowOther === true,
        ...(secret ? { secret } : {}),
      },
    ];
  });
}

function humanInputSecretSpec(value: unknown): HumanInputSecretSpec | null {
  const spec = asRecord(value);
  const item = stringValue(spec.item);
  if (!item) return null;
  return spec as unknown as HumanInputSecretSpec;
}

function humanInputSecretResult(value: unknown): HumanInputSecretAnswerResult | null {
  if (value === undefined || value === null) return null;
  const result = asRecord(value);
  const reference = stringValue(result.reference);
  const vaultName = stringValue(result.vaultName);
  const itemName = stringValue(result.itemName);
  const saveTo = result.saveTo;
  if (
    !reference ||
    !vaultName ||
    !itemName ||
    (saveTo !== "user" && saveTo !== "task" && saveTo !== "workspace")
  ) {
    return null;
  }
  return {
    reference,
    username: stringValue(result.username) || null,
    vaultName,
    itemName,
    saveTo,
  };
}

function humanInputAnswer(value: Record<string, unknown>): HumanInputAnswer | null {
  const questionId = stringValue(value.questionId);
  if (!questionId) return null;
  const secret = humanInputSecretResult(value.secret);
  return {
    questionId,
    values: Array.isArray(value.values)
      ? value.values.filter((answer): answer is string => typeof answer === "string")
      : [],
    ...(typeof value.other === "string" && value.other ? { other: value.other } : {}),
    ...(secret ? { secret } : {}),
  };
}

function humanInputAnswerSummary(
  answer: HumanInputAnswer,
  question: HumanInputQuestion | undefined,
): HumanInputAnswerSummary {
  const optionLabels = new Map(question?.options.map((option) => [option.id, option.label]) ?? []);
  const values = answer.values.map((value) => optionLabels.get(value) || value);
  if (answer.other) values.push(answer.other);
  const fallbackLabel = answer.questionId
    .replace(/[_-]+/g, " ")
    .replace(/\b\w/g, (character) => character.toUpperCase());
  return {
    questionId: answer.questionId,
    label: question?.label || question?.prompt || fallbackLabel,
    prompt: question?.prompt || fallbackLabel,
    values,
    ...(answer.secret ? { secret: answer.secret } : {}),
  };
}

function providerNativeToolStatus(rawValue: unknown): ToolCallItem["status"] {
  const raw = asRecord(rawValue);
  if (raw.type !== "hosted_tool_call") {
    return "running";
  }
  switch (raw.status) {
    case "completed":
      return "complete";
    case "failed":
    case "incomplete":
      return "failed";
    case "cancelled":
      return "cancelled";
    default:
      return "running";
  }
}

/**
 * Prefer newer status/fields, but keep earlier providerData.action when a
 * progress-only Responses event arrives without the search query payload.
 */
function mergeToolCallRaw(existingValue: unknown, nextValue: unknown): unknown {
  const existing = asRecord(existingValue);
  const next = asRecord(nextValue);
  if (Object.keys(next).length === 0) {
    return existingValue;
  }
  const existingProvider = asRecord(existing.providerData);
  const nextProvider = asRecord(next.providerData);
  const providerData = {
    ...existingProvider,
    ...nextProvider,
  };
  if (
    existingProvider.action != null &&
    (nextProvider.action == null ||
      (typeof nextProvider.action === "object" &&
        nextProvider.action !== null &&
        Object.keys(nextProvider.action as object).length === 0))
  ) {
    providerData.action = existingProvider.action;
  }
  return {
    ...existing,
    ...next,
    ...(Object.keys(providerData).length > 0 ? { providerData } : {}),
  };
}

/**
 * An agent that is still waiting for a connection often asks for it again, in
 * the same turn or a later one. Only the newest card for the same request
 * stays a full card; earlier ones become a short note, so a chat never piles
 * up copies of the same card. Cards for different connections, Connected
 * Machine cards that name different machines, and Chrome rather than a machine
 * are separate requests. A proposed custom setup is never folded. Within one
 * turn a request shows once: earlier copies there are left out altogether.
 */
function markRepeatedCapabilityRequests(items: TimelineItem[]): void {
  // The turn of each request's latest card or note kept so far.
  const kept = new Map<string, string | null>();
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index]!;
    // Cards with inputs stay: two of them can ask for different sites or
    // instances, and one being filled in must not fold away.
    if (
      item.kind !== "auth-needed" ||
      !item.capability ||
      item.setupRequest ||
      item.capability.inputs?.length
    )
      continue;
    const key = `${item.capability.id}:${item.purpose ?? ""}:${item.requestedSandboxId ?? ""}`;
    if (!kept.has(key)) {
      kept.set(key, item.turnId);
    } else if (item.turnId !== null && kept.get(key) === item.turnId) {
      items.splice(index, 1);
    } else {
      item.askedAgainLater = true;
      kept.set(key, item.turnId);
    }
  }
}

/**
 * The same connected account asked again for the same additional access
 * (an OAuth step-up), or null for any other card.
 */
function accessRequestKey(item: TimelineItem): string | null {
  if (
    item.kind !== "auth-needed" ||
    item.reason !== "insufficient_scope" ||
    !item.connectionId ||
    item.capability ||
    item.setupRequest
  )
    return null;
  return `${item.connectionId}\u0000${[...new Set(item.scopes)].sort().join(" ")}`;
}

/**
 * An agent that hits the same missing access again (it retried, or a later
 * message asked for the same action) shows one card: the latest, where the
 * person is reading and which the finished setup continues from. Earlier
 * copies of the same ask are hidden.
 */
function markRepeatedAccessRequests(items: TimelineItem[]): void {
  const seen = new Set<string>();
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index]!;
    const key = accessRequestKey(item);
    if (key === null || item.kind !== "auth-needed") continue;
    if (seen.has(key)) item.askedAgainLater = true;
    else seen.add(key);
  }
}

/**
 * A card the person finished from: the chat recorded that setup from it
 * finished (the "capability_setup_completed" input names the card), so the
 * card says it is done instead of offering its action again after a reload.
 * A repeated access request finished from any copy is finished.
 */
function markFinishedAuthCards(items: TimelineItem[]): void {
  const finishedCards = new Set<string>();
  for (const item of items) {
    if (item.kind !== "machine-input-batch") continue;
    for (const member of item.members) {
      if (member.kind === "capability_setup_completed") finishedCards.add(member.sourceId);
    }
  }
  if (finishedCards.size === 0) return;
  // Per access request, the position of the last card finished from.
  const finishedThrough = new Map<string, number>();
  items.forEach((item, index) => {
    if (item.kind !== "auth-needed" || !finishedCards.has(item.id)) return;
    item.setupFinished = true;
    const key = accessRequestKey(item);
    if (key !== null) finishedThrough.set(key, index);
  });
  // Only copies asked up to the finished one: a later ask means the account
  // still lacked the access, and that card stays actionable.
  items.forEach((item, index) => {
    if (item.kind !== "auth-needed") return;
    const key = accessRequestKey(item);
    const through = key === null ? undefined : finishedThrough.get(key);
    if (through !== undefined && index <= through) item.setupFinished = true;
  });
}

/**
 * Earlier copies of a repeated access request leave the timeline, so no
 * renderer (the stock row or a host's) shows them and they don't hold an
 * older turn open.
 */
function dropRepeatedAccessRequests(items: TimelineItem[]): void {
  let kept = 0;
  for (const item of items) {
    if (item.kind === "auth-needed" && item.askedAgainLater && accessRequestKey(item) !== null)
      continue;
    items[kept++] = item;
  }
  items.length = kept;
}

/**
 * Model-authored text as a person reads it in the timeline. Web-search
 * citation handles that name no openable page are removed
 * (`withoutProviderCitationHandles`); ordinary markdown links and structured
 * URL citations remain. The canonical model-history item stays untouched.
 *
 * Claude's web-search citation tags (a `cite` tag with an `index="N-M"`
 * attribute) become their quoted text. The Claude transport already links them to their
 * search results where it can; any tag left over, for example in an answer
 * stored before that, would otherwise show as raw markup. Code keeps them.
 *
 * Displayed links omit UTM tracking as well as the hosted-search query on
 * recognized provider links. This is shared by web/native rendering and copy;
 * stored history keeps the links as the model wrote them.
 */
export function stripOpaqueCitationTokens(text: string): string {
  return withoutProviderTrackingInText(
    rewriteClaudeCiteTags(withoutProviderCitationHandles(text)),
    "all-utm",
  );
}

/**
 * The turn summary's short outcome for a usage ceiling. The adjacent notice row
 * carries who can raise it and when it resets (and is host-customizable), so
 * the summary line stays a neutral fact instead of repeating remedy prose.
 */
const ALLOWANCE_TURN_END_TEXT = (t: OpenGeniText) => t("timeline.projection.usageLimitReached");

/** The credit-stop sentence for a turn-end payload (own key, API use, or none). */
function creditExhaustionPayloadText(
  t: OpenGeniText,
  payload: Record<string, unknown>,
  showPurchasePrompts = true,
): string {
  const error = typeof payload.error === "string" ? payload.error : null;
  const detail = typeof payload.detail === "string" ? payload.detail : null;
  return showPurchasePrompts
    ? creditExhaustionText(t, error, detail)
    : creditRefusalStatus(t, creditRefusalKindFromText(error, detail));
}

/** The turn-end payload shape, as `isCreditExhaustion` wants it. */
function isCreditExhaustionPayload(payload: Record<string, unknown>): boolean {
  if (payload.code === "allowance_exhausted") return false;
  return isCreditExhaustion({
    error: typeof payload.error === "string" ? payload.error : null,
    detail: typeof payload.detail === "string" ? payload.detail : null,
    segmentLimit: typeof payload.segmentLimit === "string" ? payload.segmentLimit : null,
  });
}

/**
 * Whether the session's most recent turn ended in credit exhaustion — the
 * terminal credit state apps key their "add credits" affordances on. Derived
 * from the LAST turn-end event (completed/failed/cancelled): a later turn that
 * settles any other way (someone topped up and kept working) clears it.
 */
export function creditExhaustedFromEvents(events: SessionEvent[]): boolean {
  const payload = lastTurnEndPayload(events);
  return payload ? isCreditExhaustionPayload(payload) : false;
}

/**
 * The one-fix refusal (own-key fee or API use) the session's most recent turn
 * ended on, or null. Read from the same LAST turn-end as
 * `creditExhaustedFromEvents`, so a stop between model calls (a completed,
 * budget-exhausted turn) names its fix too, and an older failure never does.
 */
export function creditRefusalFromEvents(events: SessionEvent[]): CreditRefusalKind | null {
  const payload = lastTurnEndPayload(events);
  if (!payload || !isCreditExhaustionPayload(payload)) return null;
  return creditRefusalKindFromText(
    typeof payload.error === "string" ? payload.error : null,
    typeof payload.detail === "string" ? payload.detail : null,
  );
}

function lastTurnEndPayload(events: SessionEvent[]): Record<string, unknown> | null {
  const ordered = [...events].sort((a, b) => a.sequence - b.sequence);
  for (let index = ordered.length - 1; index >= 0; index -= 1) {
    const event = ordered[index];
    if (
      event?.type !== "turn.completed" &&
      event?.type !== "turn.failed" &&
      event?.type !== "turn.cancelled"
    ) {
      continue;
    }
    return asRecord(event.payload);
  }
  return null;
}

/** The latest session status carried in the event log, if any. */
export function sessionStatusFromEvents(events: SessionEvent[]): SessionStatus | null {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    if (event?.type !== "session.status.changed") {
      continue;
    }
    const status = asRecord(event.payload).status;
    if (isSessionStatus(status)) {
      return status;
    }
  }
  return null;
}

/**
 * A span in which the session's work was paused: by Pause of the chat, of
 * an ancestor, or of the workspace. An open span (no `endedAt`) is a pause
 * still in force.
 */
export type TimelinePauseSpan = { startedAt: string; endedAt?: string };

/**
 * The host's live view of the session's Pause, from its effective control.
 * `since` is when the pause in force began, when known. `resumedAt` is when
 * the host saw the pause end, for a resume whose events have not arrived.
 */
export type TimelineLivePause = {
  paused: boolean;
  since?: string | null | undefined;
  resumedAt?: string | null | undefined;
};

/** Interruption reasons that park a turn for Resume rather than end it. */
const PAUSE_INTERRUPTION_REASONS: ReadonlySet<unknown> = new Set([
  "session_pause",
  "workspace_pause",
]);

type LivePauseBlocker = { changedAt?: string | null | undefined };

/**
 * The live pause from an effective session control; undefined when it is
 * unknown. A pause in force since several blockers took hold began with the
 * earliest of them.
 */
export function timelineLivePause(
  control:
    | {
        state: string;
        primaryBlocker?: LivePauseBlocker | null | undefined;
        blockers?: readonly LivePauseBlocker[] | null | undefined;
      }
    | null
    | undefined,
): TimelineLivePause | undefined {
  if (!control) return undefined;
  if (control.state !== "paused") return { paused: false };
  let since: string | null = null;
  for (const blocker of [control.primaryBlocker, ...(control.blockers ?? [])]) {
    const changedAt = blocker?.changedAt;
    if (changedAt && (since === null || Date.parse(changedAt) < Date.parse(since)))
      since = changedAt;
  }
  return { paused: true, since };
}

/** Events that start or end a pause span. */
const PAUSE_EVENT_TYPES: ReadonlySet<string> = new Set([
  "session.control.paused",
  "session.control.resumed",
  "turn.recovery.requested",
  "session.status.changed",
  "turn.started",
]);

/**
 * When the session's work was paused, from its events and (when the host
 * knows it) its live control.
 *
 * Pause parks the running turn for Resume instead of ending it, so the turn
 * stays open. A direct Pause records `session.control.paused`; a Pause of an
 * ancestor or of the workspace reaches the chat only as the interruption
 * (`turn.recovery.requested` with a pause reason) and the parked idle status.
 * Work resumes with `session.control.resumed`, or when the turn runs again.
 * A wait that a pause held without interrupting anything has no events at
 * all, so the live control decides whether a pause is in force now, and
 * `observed` carries pauses the host saw begin and end only through it.
 */
export function timelinePauseSpans(
  events: readonly SessionEvent[],
  live?: TimelineLivePause | null,
  observed: readonly TimelinePauseSpan[] = [],
): TimelinePauseSpan[] {
  let latest: SessionEvent | undefined;
  const relevant: SessionEvent[] = [];
  for (const event of events) {
    if (!latest || event.sequence > latest.sequence) latest = event;
    if (PAUSE_EVENT_TYPES.has(event.type)) relevant.push(event);
  }
  relevant.sort((left, right) => left.sequence - right.sequence);
  const spans: TimelinePauseSpan[] = [];
  let open: TimelinePauseSpan | null = null;
  // Cancel also leaves the control paused while the turn winds down; that is
  // not a pause of the work, which is ending.
  let cancelling = false;
  for (const event of relevant) {
    const payload = asRecord(event.payload);
    if (
      (event.type === "session.control.paused" && payload.terminal === true) ||
      // A parent's Cancel reaches its sub-chats as their status alone.
      (event.type === "session.status.changed" && payload.status === "cancelled")
    ) {
      cancelling = true;
      continue;
    }
    const starts =
      event.type === "session.control.paused" ||
      (event.type === "turn.recovery.requested" &&
        PAUSE_INTERRUPTION_REASONS.has(payload.reason)) ||
      (event.type === "session.status.changed" &&
        payload.status === "idle" &&
        payload.reason === "paused_recovery_settled");
    if (starts) {
      open ??= { startedAt: event.occurredAt };
      continue;
    }
    if (
      event.type === "session.control.resumed" ||
      event.type === "turn.started" ||
      (event.type === "session.status.changed" && payload.status === "running")
    ) {
      cancelling = false;
      if (open) {
        spans.push({ startedAt: open.startedAt, endedAt: event.occurredAt });
        open = null;
      }
    }
  }
  const latestAt = latest?.occurredAt;
  if (live?.paused && !cancelling) {
    const startedAt = open?.startedAt ?? live.since ?? latestAt;
    if (startedAt) spans.push({ startedAt });
  } else if (open) {
    if (live) {
      // The host already sees the session running again; its resume events
      // are still on their way. End the pause when the host saw it end.
      const endedAt = live.resumedAt ?? latestAt ?? open.startedAt;
      spans.push({
        startedAt: open.startedAt,
        endedAt: Date.parse(endedAt) > Date.parse(open.startedAt) ? endedAt : open.startedAt,
      });
    } else {
      spans.push(open);
    }
  }
  // A pause seen only through the live control, by the host's clock; skip it
  // where the events record the same pause.
  const recorded = [...spans];
  for (const span of observed) {
    if (!span.endedAt) continue;
    const start = Date.parse(span.startedAt);
    const end = Date.parse(span.endedAt);
    const overlaps = recorded.some(
      (other) =>
        Date.parse(other.startedAt) < end &&
        (other.endedAt === undefined || Date.parse(other.endedAt) > start),
    );
    if (!overlaps) spans.push(span);
  }
  return spans;
}

/** Total length of the union of intervals, each clipped to `[from, to)`. */
function unionLength(
  intervals: ReadonlyArray<readonly [number, number]>,
  from: number,
  to: number,
): number {
  const clipped = intervals
    .map(([start, end]) => [Math.max(start, from), Math.min(end, to)] as const)
    .filter(([start, end]) => Number.isFinite(start) && Number.isFinite(end) && end > start)
    .sort((left, right) => left[0] - right[0]);
  let total = 0;
  let cursor = Number.NEGATIVE_INFINITY;
  for (const [start, end] of clipped) {
    const begin = Math.max(start, cursor);
    if (end > begin) total += end - begin;
    cursor = Math.max(cursor, end);
  }
  return total;
}

/* ----------------------------------------------------------------------------
   Visual grouping: consecutive activity items (reasoning / tools / workers /
   sandbox) cluster into collapsible blocks. Once a turn settles, the full
   non-user span folds behind a turn group, with activity blocks nested inside.
   -------------------------------------------------------------------------- */

/** Work items: every activity kind except assistant commentary. */
type WorkActivityItem = Exclude<ActivityItem, AgentMessageItem>;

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

function isActivityItem(item: TimelineItem): item is WorkActivityItem {
  switch (item.kind) {
    case "reasoning":
    case "tool-call":
    case "worker":
    case "sandbox":
    case "startup-phase":
    case "memory":
    case "knowledge":
    case "fleet-decision":
      return true;
    default:
      return false;
  }
}

/**
 * Some models emit a whitespace-only assistant message (often just "\n\n")
 * around every tool call. It has nothing to read, so it never becomes a
 * timeline row: an empty row still takes the list's row gap, and dozens of
 * them open a blank band in a long turn. It shows up once it has text.
 */
function isBlankAgentMessage(item: TimelineItem): boolean {
  return item.kind === "agent-message" && !item.text.trim();
}

export type GroupTimelineOptions = {
  /** Readable assistant prose with an independent work summary for each turn. */
  readableTurns?: boolean;
  /** @deprecated Use readableTurns. Cross-turn exchange folding has been removed. */
  foldExchanges?: boolean;
  /**
   * When the session was paused ({@link timelinePauseSpans}). A readable
   * turn still open under a pause in force reads as paused, and paused time
   * is not counted as work.
   */
  pauses?: readonly TimelinePauseSpan[];
  /**
   * Session-failure event ids the host already presents itself, together
   * with what can be done about them (for example a failed-session banner
   * with Retry). A failure is shown once: for these the timeline keeps only a
   * quiet "Failed" on the turn's work row and never repeats their text. The
   * failure's own notice is left out, and its turn end keeps the outcome
   * without the text. Other failures keep their text in the timeline.
   */
  presentedFailureEventIds?: readonly string[] | undefined;
};

export function groupTimeline(
  t: OpenGeniText,
  items: TimelineItem[],
  options: GroupTimelineOptions = {},
): TimelineGroup[] {
  if (options.presentedFailureEventIds?.length)
    items = withoutPresentedFailureText(items, options.presentedFailureEventIds);
  if (options.readableTurns || options.foldExchanges)
    return groupReadableTurns(t, items, options.pauses ?? []);
  const groups: TimelineGroup[] = [];
  // A failure's own notice (a turn that failed before any work, keyed by the
  // failure event like its turn end) carries its text; the turn header then
  // keeps only the outcome.
  const failureNoticeIds = new Set(
    items.flatMap((item) =>
      item.kind === "notice" &&
      item.tone === "failed" &&
      !item.allowance &&
      !item.sessionUsageLimit &&
      !item.learningRefusal &&
      !item.cardRequired
        ? [item.id]
        : [],
    ),
  );
  const replaced = replacedAttemptEnds(items);
  for (const item of items) {
    // A recovered capacity wait is over; it leaves no warning behind.
    if (item.kind === "notice" && item.capacityWait && item.resolvedAt) continue;
    if (isActivityItem(item)) {
      const open = groups[groups.length - 1];
      if (open?.kind === "activity" && open.outcome === undefined) {
        open.items.push(item);
      } else {
        groups.push({
          kind: "activity",
          id: `activity-${item.id}`,
          items: [item],
        });
      }
      continue;
    }
    if (item.kind === "turn-end") {
      const ownNotice =
        item.outcome === "failed" && failureNoticeIds.has(item.id.replace(/-turn-end$/, ""));
      // An attempt a Retry replaced is one quiet step; the turn's final
      // settlement folds both attempts together. Its own steps keep its own
      // outcome, and a failure with its own row needs no second step.
      if (replaced.has(item.id)) {
        // Its quiet step (or its own row) carries the text.
        stampTurnOutcome(groups, withoutFailureText(item));
        if (!item.ownRow) groups.push({ kind: "item", item: retriedAttemptNotice(t, item) });
        continue;
      }
      const settled = ownNotice ? withoutFailureText(item) : item;
      stampTurnOutcome(groups, settled);
      foldSettledTurn(groups, settled);
      continue;
    }
    if (isBlankAgentMessage(item)) continue;
    groups.push({ kind: "item", item });
  }
  return groups;
}

/** See `GroupTimelineOptions.presentedFailureEventIds`. Matches by item identity, never wording. */
function withoutPresentedFailureText(
  items: TimelineItem[],
  eventIds: readonly string[],
): TimelineItem[] {
  const ids = new Set(eventIds);
  const turnEnds = new Set(eventIds.map((id) => `${id}-turn-end`));
  // An attempt a Retry really replaced keeps its own text on its quiet step.
  const replaced = replacedAttemptEnds(items);
  return items.flatMap((item): TimelineItem[] => {
    if (
      item.kind === "notice" &&
      item.tone === "failed" &&
      ids.has(item.id) &&
      !(item.retriedAttempt && replaced.has(`${item.id}-turn-end`)) &&
      !item.allowance &&
      !item.sessionUsageLimit &&
      !item.learningRefusal &&
      !item.cardRequired
    )
      return [];
    if (item.kind === "turn-end" && item.outcome === "failed" && turnEnds.has(item.id)) {
      if (replaced.has(item.id)) return [item];
      return [withoutFailureText(item)];
    }
    return [item];
  });
}

/**
 * Failed settlements of attempts a Retry replaced (`resumedAt`). A Retry
 * refused before it started records its own failure, so it reads as one more
 * failed attempt.
 */
function replacedAttemptEnds(items: readonly TimelineItem[]): Set<string> {
  const replaced = new Set<string>();
  for (const item of items)
    if (item.kind === "turn-end" && item.outcome === "failed" && item.resumedAt)
      replaced.add(item.id);
  return replaced;
}

/** A failed settlement that keeps its outcome but leaves its text to another row. */
function withoutFailureText(item: TurnEndItem): TurnEndItem {
  const { failureDetail: _detail, ...rest } = item;
  return { ...rest, failureText: null };
}

/** The quiet "Attempt failed · retried" step for an attempt a Retry replaced. */
function retriedAttemptNotice(t: OpenGeniText, item: TurnEndItem): NoticeItem {
  return {
    kind: "notice",
    id: item.id,
    tone: "failed",
    text: item.failureText ?? t("timeline.projection.theTurnFailedBeforeRetrying"),
    retriedAttempt: true,
    ...(item.failureDetail
      ? { details: { label: t("timeline.projection.details"), value: item.failureDetail } }
      : {}),
    occurredAt: item.occurredAt,
  };
}

/** Live prose stays primary; settled progress joins its own turn's work history. */
function groupReadableTurns(
  t: OpenGeniText,
  items: TimelineItem[],
  pauses: readonly TimelinePauseSpan[],
): TimelineGroup[] {
  type Work = Extract<TimelineGroup, { kind: "activity" }>;
  let groups: TimelineGroup[] = [];
  const turns = new Map<string, Work>();
  // Attempts a Retry replaced; a Retry that never ran leaves the turn's outcome.
  const replaced = replacedAttemptEnds(items);
  // Turn identity and settlement exist even when a final-only turn has no
  // disclosure. A late receipt must not become a new turn or revive its clock.
  const seenTurns = new Set<string>();
  const settlements = new Map<
    string,
    {
      endedAt: string;
      outcome?: Work["outcome"];
      stopped?: true;
      failureText?: string;
      failureDetail?: string;
    }
  >();
  const compactionTurns = new Map<ContextCompactionItem, string>();
  // Turns that handed over to a Steer instead of finishing.
  const handedOverTurns = new Set<string>();
  const messages = new Map<string, AgentMessageItem[]>();
  // Spans per turn in which the agent was not working: capacity waits (a live
  // one is carried by the turn's work row instead of a separate warning) and
  // the time between a failed attempt and the Retry that reopened the turn.
  const idleSpans = new Map<string, Array<{ startedAt: string; endedAt?: string }>>();
  const liveCapacityWaits = new Map<string, NoticeItem>();
  const inputs = new Map<string, Extract<TimelineItem, { kind: "machine-input-batch" }>>();
  const itemOrder = new Map(items.map((item, index) => [item.id, index]));
  // Turns that answer a person's message: the first turn after it, and a live
  // turn it steered. Their replies are never folded as mere progress.
  const answersPerson = new Set<string>();
  let personAwaitingTurn = false;
  // A live turn a person's message may have steered. If it keeps working after
  // the message, the steer was absorbed and no later turn inherits it; if it is
  // superseded instead, the next turn answers the person.
  let steeredTurn: string | undefined;
  let legacyTurn = "start";
  let currentTurn = legacyTurn;
  for (const item of items) {
    if (item.kind === "user-message") {
      legacyTurn = item.id;
      personAwaitingTurn = true;
      steeredTurn = undefined;
      if (seenTurns.has(currentTurn) && !settlements.has(currentTurn)) {
        answersPerson.add(currentTurn);
        steeredTurn = currentTurn;
      }
    }
    // A capacity or approval wait belongs to the turn it blocks, even before
    // that turn's first step.
    const itemTurnId =
      item.kind === "notice" && item.capacityWait
        ? item.capacityWait.turnId
        : item.kind === "notice" && item.approvalTurnId
          ? item.approvalTurnId
          : "turnId" in item
            ? item.turnId
            : null;
    const key = itemTurnId || legacyTurn;
    if (
      steeredTurn !== undefined &&
      key === steeredTurn &&
      (isActivityItem(item) || (item.kind === "agent-message" && item.text.trim()))
    ) {
      personAwaitingTurn = false;
      steeredTurn = undefined;
    }
    // Legacy work still establishes a boundary using its prompt key.
    // A human message alone does not: it may be steering the existing turn.
    if (itemTurnId || isActivityItem(item) || (item.kind === "agent-message" && item.text.trim())) {
      if (key !== currentTurn && !seenTurns.has(key)) {
        const previous = turns.get(currentTurn);
        if (!settlements.has(currentTurn)) {
          settlements.set(currentTurn, { endedAt: item.occurredAt });
        }
        if (previous?.work && !previous.work.endedAt) previous.work.endedAt = item.occurredAt;
        currentTurn = key;
        if (personAwaitingTurn) answersPerson.add(key);
        personAwaitingTurn = false;
        steeredTurn = undefined;
      }
      seenTurns.add(key);
    }
    const workForTurn = () => {
      let group = turns.get(key);
      const firstMessage = messages.get(key)?.[0];
      const messageStart = firstMessage?.startedAt ?? firstMessage?.occurredAt;
      const activityStart =
        item.kind === "startup-phase"
          ? (item.loadingStartedAt ?? item.occurredAt)
          : item.occurredAt;
      const startedAt =
        messageStart && Date.parse(messageStart) < Date.parse(activityStart)
          ? messageStart
          : activityStart;
      if (!group) {
        const settlement = settlements.get(key);
        group = {
          kind: "activity",
          id: `work-${key}`,
          items: [],
          work: { startedAt, details: [] },
        };
        if (settlement) {
          group.work!.endedAt = settlement.endedAt;
          if (settlement.outcome) group.outcome = settlement.outcome;
          if (settlement.stopped) group.stopped = true;
          if (settlement.failureText) group.failureText = settlement.failureText;
          if (settlement.failureDetail) group.failureDetail = settlement.failureDetail;
        }
        turns.set(key, group);
        const firstMessageIndex =
          settlement && firstMessage
            ? groups.findIndex((entry) => entry.kind === "item" && entry.item === firstMessage)
            : -1;
        if (firstMessageIndex >= 0) groups.splice(firstMessageIndex, 0, group);
        else groups.push(group);
      } else if (Date.parse(startedAt) < Date.parse(group.work!.startedAt)) {
        // Completion-only startup receipts can reveal an earlier phase start
        // after another activity has already established the work row.
        group.work!.startedAt = startedAt;
      }
      return group;
    };
    if (item.kind === "turn-steps") {
      // Not a step: it gives the turn its work row (a turn whose steps are all
      // unloaded has nothing else) and is rendered by that row.
      workForTurn().work!.steps = item;
    } else if (isActivityItem(item)) {
      const group = workForTurn();
      group.items.push(item);
      const previous = group.work!.details.at(-1);
      const preparing = (entry: ActivityItem) =>
        entry.kind === "startup-phase" || (entry.kind === "reasoning" && !entry.text.trim());
      if (
        preparing(item) &&
        previous?.kind === "activity" &&
        previous.items.every(preparing) &&
        previous.items.at(-1) === items[(itemOrder.get(item.id) ?? 0) - 1]
      )
        previous.items.push(item);
      else
        group.work!.details.push({ kind: "activity", id: `work-item-${item.id}`, items: [item] });
      delete group.work!.waiting;
    } else if (item.kind === "notice" && item.capacityWait) {
      const idle = idleSpans.get(key) ?? [];
      idle.push({
        startedAt: item.occurredAt,
        ...(item.resolvedAt ? { endedAt: item.resolvedAt } : {}),
      });
      idleSpans.set(key, idle);
      if (!item.resolvedAt) {
        if (settlements.has(key)) groups.push({ kind: "item", item });
        else {
          workForTurn();
          liveCapacityWaits.set(key, item);
        }
      }
    } else if (item.kind === "turn-end") {
      if (item.handedOver) handedOverTurns.add(key);
      const retried = Boolean(item.resumedAt) && replaced.has(item.id);
      if (retried) {
        idleSpans.set(key, [
          ...(idleSpans.get(key) ?? []),
          { startedAt: item.occurredAt, endedAt: item.resumedAt! },
        ]);
      } else {
        settlements.set(key, {
          endedAt: item.occurredAt,
          outcome: item.outcome,
          ...(item.stopped ? { stopped: true as const } : {}),
          ...(item.failureText ? { failureText: item.failureText } : {}),
          ...(item.failureDetail ? { failureDetail: item.failureDetail } : {}),
        });
      }
      const group = turns.get(key);
      if (group?.work) {
        if (retried) {
          // A failure with its own row (a compaction landmark or usage-limit
          // row) already stands for the attempt.
          if (!item.ownRow)
            group.work.details.push({ kind: "item", item: retriedAttemptNotice(t, item) });
          continue;
        }
        group.outcome = item.outcome;
        if (item.stopped) group.stopped = true;
        if (item.failureText) group.failureText = item.failureText;
        if (item.failureDetail) group.failureDetail = item.failureDetail;
        group.work.endedAt = item.occurredAt;
      }
    } else if (item.kind === "context-compaction" && item.phase === "compacted") {
      // A maintenance checkpoint alone is not conversational work. Resolve its
      // attachment after real activity has established this turn's work row.
      compactionTurns.set(item, key);
      groups.push({ kind: "item", item });
    } else if (
      item.kind === "machine-input-batch" &&
      item.members.every((member) => ROUTINE_MACHINE_INPUT_KINDS.has(member.kind))
    ) {
      const previous = inputs.get(key);
      if (previous) {
        previous.members.push(
          ...item.members.filter((member) => !previous.members.some((old) => old.id === member.id)),
        );
        previous.sourceEvents = [...(previous.sourceEvents ?? []), ...(item.sourceEvents ?? [])];
      } else {
        const batch = { ...item, compact: true, members: [...item.members] };
        inputs.set(key, batch);
        groups.push({ kind: "item", item: batch });
      }
    } else if (
      item.kind === "worker-completion" ||
      (item.kind === "goal" && item.action === "continuation")
    ) {
      const group = turns.get(currentTurn);
      if (group?.work) group.work.details.push({ kind: "item", item });
      else groups.push({ kind: "item", item });
    } else if (isAgentWorkHumanInput(item)) {
      // A question an agent answered or skipped is agent work, like a tool
      // call: it folds into its turn's work details, never the person's side.
      workForTurn().work!.details.push({ kind: "item", item });
    } else {
      // A live approval wait is carried by the turn header ("Waiting for you")
      // and decided in the host's approval surface; a second in-timeline banner
      // only repeats it. Once resolved it returns as the quiet recorded marker.
      const openApproval =
        item.kind === "notice" &&
        item.tone === "waiting" &&
        !item.recordedOutcome &&
        !item.resolvedAt &&
        item.approval === true;
      // A turn can pause for approval before its first step (no tool call or
      // text yet). It still gets its work row, so the wait is carried in the
      // same place as any other turn's instead of falling back to the banner.
      if (openApproval && key === currentTurn && !settlements.has(key)) workForTurn();
      const current = turns.get(currentTurn)?.work;
      const liveApprovalWait = openApproval && current !== undefined && !current.endedAt;
      // Likewise the live "waiting on you" divider: the open turn's header
      // already reads "Waiting for you · <elapsed>". It returns, resolved, as
      // the "work resumed" divider once the session runs again.
      const liveStatusWait =
        item.kind === "session-status" &&
        item.status === "requires_action" &&
        !item.blocked &&
        !item.resolvedAt &&
        current !== undefined &&
        !current.endedAt;
      if (!liveApprovalWait && !liveStatusWait && !isBlankAgentMessage(item))
        groups.push({ kind: "item", item });
      if (current && !current.endedAt) {
        if (
          item.kind === "notice" &&
          item.tone === "waiting" &&
          !item.recordedOutcome &&
          !item.resolvedAt
        ) {
          current.waiting = {
            label:
              item.approval === true
                ? t("timeline.projection.waitingForYou")
                : t("timeline.projection.waiting"),
            since: item.occurredAt,
            ...(item.approval === true ? { waitingOn: "you" as const } : {}),
          };
        } else if (
          item.kind === "session-status" &&
          item.status === "requires_action" &&
          !item.blocked &&
          !item.resolvedAt
        ) {
          current.waiting = {
            label: t("timeline.projection.waitingForYou"),
            since: item.occurredAt,
            waitingOn: "you",
          };
        } else if (
          item.kind === "session-status" &&
          ["paused", "cancelled", "failed"].includes(item.status) &&
          !item.resolvedAt
        ) {
          current.endedAt = item.occurredAt;
          delete current.waiting;
        }
      }
      if (item.kind === "agent-message" && item.text.trim()) {
        const prose = messages.get(key) ?? [];
        prose.push(item);
        messages.set(key, prose);
        // A text-only turn still has one overall activity surface. An explicit
        // final-only response does not manufacture an empty work disclosure.
        if (
          (item.phase !== "final_answer" || prose.length > 1) &&
          (turns.has(key) || !settlements.has(key))
        )
          workForTurn();
      }
    }
  }
  for (const [key, group] of turns) {
    const work = group.work!;
    const live = liveCapacityWaits.get(key);
    // Re-assert after the loop: a late receipt for the blocked turn must not
    // turn "Limit reached" back into "Working" while the wait is still open.
    if (live?.capacityWait && !work.endedAt) {
      work.waiting = {
        label: live.capacityWait.label,
        since: live.occurredAt,
        detail: live.capacityWait.detail,
        // Its span is not work and may last until a quota resets: no clock.
        untimed: true,
      };
    }
    const workStart = Date.parse(work.startedAt);
    const workEnd = work.endedAt ? Date.parse(work.endedAt) : Number.POSITIVE_INFINITY;
    // A pause still in force over this open turn: the turn is parked for
    // Resume, so it reads as paused and its clock stops when the pause began.
    // A wait on the person (an approval, a question) keeps saying so.
    const openPause =
      work.endedAt || work.waiting?.waitingOn === "you"
        ? undefined
        : pauses.find((pause) => !pause.endedAt && Date.parse(pause.startedAt) < workEnd);
    const pausedAt = openPause
      ? Math.max(workStart, Date.parse(openPause.startedAt))
      : Number.POSITIVE_INFINITY;
    if (openPause && Number.isFinite(pausedAt)) {
      work.pausedAt = new Date(pausedAt).toISOString();
      delete work.waiting;
    }
    // Capacity waits, failed-attempt gaps and pauses can overlap; their union
    // is time the agent was not working. A span still open runs to the end of
    // the work (a turn cancelled while paused) or to the pause that stopped
    // its clock; on a turn still running it has no end yet and counts later.
    const until = Math.min(workEnd, pausedAt);
    const pausedMs = unionLength(
      [...(idleSpans.get(key) ?? []), ...pauses].flatMap((span) =>
        span.endedAt
          ? [[Date.parse(span.startedAt), Date.parse(span.endedAt)] as const]
          : Number.isFinite(until)
            ? [[Date.parse(span.startedAt), until] as const]
            : [],
      ),
      workStart,
      until,
    );
    if (pausedMs > 0) work.pausedMs = pausedMs;
  }
  groups = groups.filter((entry) => {
    if (entry.kind !== "item" || entry.item.kind !== "context-compaction") return true;
    const key = compactionTurns.get(entry.item);
    const work = key === undefined ? undefined : turns.get(key)?.work;
    if (!work) return true;
    work.details.push(entry);
    return false;
  });
  // A turn that handed over to the next Steer before doing anything but start
  // up did no work of its own: the steered message carries on in the next
  // turn. Quickly steering several queued messages in a row would otherwise
  // leave a stack of empty "Worked for" rows between the messages.
  for (const key of handedOverTurns) {
    const group = turns.get(key);
    if (
      !group ||
      (messages.get(key)?.length ?? 0) > 0 ||
      !group.items.every((item) => item.kind === "startup-phase") ||
      !group.work!.details.every(
        (detail) =>
          detail.kind === "activity" && detail.items.every((item) => item.kind === "startup-phase"),
      )
    )
      continue;
    turns.delete(key);
    groups = groups.filter((entry) => entry !== group);
  }
  // A declared answer starts the response clock immediately. Without a phase,
  // only settlement identifies the last response; text length never does.
  const beforeRows = new Map<TimelineGroup, Work>();
  const afterRows = new Map<TimelineGroup, Work>();
  const movedRows = new Set<Work>();
  const foldedProse = new Set<AgentMessageItem>();
  const positions = new Map<TimelineGroup | TimelineItem, number>();
  const nextBoundary = new Map<Work, number>();
  let boundary = groups.length;
  for (let index = groups.length - 1; index >= 0; index -= 1) {
    const entry = groups[index]!;
    positions.set(entry.kind === "item" ? entry.item : entry, index);
    if (entry.kind === "activity" && entry.work) {
      nextBoundary.set(entry, boundary);
      boundary = index;
    } else if (
      entry.kind === "item" &&
      (entry.item.kind === "user-message" || entry.item.kind === "machine-input-batch")
    ) {
      boundary = index;
    }
  }
  for (const [key, group] of turns) {
    const prose = messages.get(key) ?? [];
    const settledAt = group.work!.endedAt;
    const responseCandidates = settledAt
      ? prose.filter(
          (message) => Date.parse(message.startedAt ?? message.occurredAt) <= Date.parse(settledAt),
        )
      : prose;
    const response =
      responseCandidates.filter((message) => message.phase === "final_answer").at(-1) ??
      (settledAt
        ? (responseCandidates.at(-1) ??
          prose.filter((message) => message.phase === "final_answer").at(-1))
        : undefined);
    const responses = new Set<AgentMessageItem>(response ? [response] : []);
    // A turn that answers a person but ends with only commentary (typically by
    // yielding to a wait) has no single authoritative reply. Its first message
    // is the immediate answer and its last is the latest word; only the
    // progress narration between them folds.
    const firstCandidate = responseCandidates[0];
    if (
      settledAt &&
      firstCandidate &&
      answersPerson.has(key) &&
      responseCandidates.every((message) => message.phase === "commentary")
    ) {
      responses.add(firstCandidate);
    }
    if (settledAt) {
      for (const message of responseCandidates) {
        // Markdown image syntax also carries retained video/audio previews.
        // Keep potential primary media visible rather than guessing whether a
        // partial/reference-style embed can safely disappear into history.
        if (responses.has(message) || message.text.includes("![")) continue;
        foldedProse.add(message);
        group.work!.details.push({ kind: "item", item: message });
      }
    } else {
      // Live progress stays primary above the work row, and is also listed in
      // the work history so an expanded disclosure reads like the settled one.
      // The timeline folds the outside copies only while that disclosure is open.
      for (const message of prose) {
        if (message.phase === "final_answer" || message.text.includes("![")) continue;
        group.work!.details.push({ kind: "item", item: message });
        (group.work!.liveNoteIds ??= []).push(message.id);
      }
    }
    // Preserve event chronology, not completion timestamps or activity kinds.
    group.work!.details.sort((a, b) => {
      const first = (entry: TimelineGroup) =>
        entry.kind === "item"
          ? entry.item.id
          : entry.kind === "activity"
            ? entry.items[0]?.id
            : undefined;
      return (itemOrder.get(first(a) ?? "") ?? 0) - (itemOrder.get(first(b) ?? "") ?? 0);
    });
    if (response) {
      const responseAt = response.startedAt ?? response.occurredAt;
      // A delayed completion-only receipt cannot extend a settled work clock.
      group.work!.responseStartedAt =
        settledAt && Date.parse(responseAt) > Date.parse(settledAt) ? settledAt : responseAt;
      // A late completion may belong to an older turn. Keep its work at its
      // original boundary rather than moving it across a newer turn's input.
      // The work row leads the first visible reply of the turn. A live turn
      // whose answer is already declared puts the row there too, so the answer
      // being read stays put when the turn settles instead of hopping past it.
      const anchor = Math.min(
        ...[...responses].map((message) => positions.get(message) ?? groups.length),
      );
      if (anchor < (nextBoundary.get(group) ?? groups.length)) {
        beforeRows.set(groups[anchor]!, group);
        movedRows.add(group);
        continue;
      }
    }
    if (!settledAt) {
      // Keep the same row at the tail of this turn, after every live progress
      // message and attention surface, without crossing a newer input/turn.
      // A visible steer is not a turn boundary when later prose still belongs
      // to this turn. New input without that evidence remains a hard boundary.
      const lastProseIndex = Math.max(...prose.map((message) => positions.get(message) ?? -1));
      let tailIndex = groups.length - 1;
      for (let index = (positions.get(group) ?? 0) + 1; index <= tailIndex; index += 1) {
        const entry = groups[index]!;
        if (
          (entry.kind === "activity" && entry.work) ||
          (entry.kind === "item" &&
            (("turnId" in entry.item && entry.item.turnId && entry.item.turnId !== key) ||
              (index > lastProseIndex &&
                (entry.item.kind === "user-message" || entry.item.kind === "machine-input-batch"))))
        ) {
          tailIndex = index - 1;
          break;
        }
      }
      const tail = groups[tailIndex];
      if (tail && tail !== group) {
        afterRows.set(tail, group);
        movedRows.add(group);
      }
    }
  }
  // The work of every turn that answers a person stays visible even when it
  // said nothing; quiet-cycle folding must never take it.
  const personWork = new Set<TimelineGroup>(
    [...answersPerson].flatMap((key) => {
      const work = turns.get(key);
      return work ? [work] : [];
    }),
  );
  return compactQuietCycles(
    groups.flatMap((group) => {
      if (group.kind === "activity" && movedRows.has(group)) return [];
      const hidden =
        group.kind === "item" && group.item.kind === "agent-message" && foldedProse.has(group.item);
      const before = beforeRows.get(group);
      const after = afterRows.get(group);
      return [...(before ? [before] : []), ...(hidden ? [] : [group]), ...(after ? [after] : [])];
    }),
    personWork,
  );
}

type WorkGroup = Extract<TimelineGroup, { kind: "activity" }> & {
  work: NonNullable<Extract<TimelineGroup, { kind: "activity" }>["work"]>;
};

/**
 * Settled, successful work whose turn left no visible reply, image or blocker.
 * A failure it recovered from, a failed startup phase or a context compaction
 * is something to see, so that work is not quiet either.
 */
function isQuietWork(group: TimelineGroup): group is WorkGroup {
  if (group.kind !== "activity" || !group.work?.endedAt || group.work.waiting) return false;
  if (group.work.cycles || (group.outcome && group.outcome !== "complete")) return false;
  if (
    group.items.some(
      (item) =>
        item.kind === "startup-phase" && (item.status === "failed" || item.status === "cancelled"),
    )
  ) {
    return false;
  }
  const quiet = (entry: TimelineGroup): boolean =>
    entry.kind === "item"
      ? entry.item.kind !== "auth-needed" &&
        entry.item.kind !== "context-compaction" &&
        entry.item.kind !== "human-input" &&
        !(entry.item.kind === "notice" && entry.item.tone !== "waiting") &&
        !(entry.item.kind === "agent-message" && entry.item.text.includes("!["))
      : entry.kind === "activity"
        ? isQuietDetail(entry, quiet)
        : false;
  return !publishesOutput(group) && group.work.details.every(quiet);
}

function isQuietDetail(
  group: Extract<TimelineGroup, { kind: "activity" }>,
  quiet: (entry: TimelineGroup) => boolean,
): boolean {
  return (
    (!group.outcome || group.outcome === "complete") && (group.work?.details ?? []).every(quiet)
  );
}

/**
 * Work that generated an image or published a file produced output worth
 * seeing. Checked by tool name only, so the projection stays free of the
 * renderer's image presentation rules.
 */
function publishesOutput(group: TimelineGroup): boolean {
  if (group.kind !== "activity") return false;
  return (
    group.items.some((item) => {
      if (item.kind !== "tool-call") return false;
      const name = mcpToolLeaf(item.name);
      return (
        name === "generate_image" ||
        name === "image_generation_call" ||
        name === "sandbox_file_publish"
      );
    }) || (group.work?.details ?? []).some(publishesOutput)
  );
}

/**
 * Whether the work at `index` follows a person's message or answer with only
 * routine input in between. Complements the turn bookkeeping for legacy rows.
 */
function answersPersonAt(groups: TimelineGroup[], index: number): boolean {
  for (let cursor = index - 1; cursor >= 0; cursor -= 1) {
    const group = groups[cursor]!;
    if (
      group.kind === "item" &&
      (group.item.kind === "user-message" || group.item.kind === "human-input")
    ) {
      return true;
    }
    if (!isRoutineInput(group)) return false;
  }
  return false;
}

/**
 * A routine machine input (agent update, child result, wait timeout, ...). An
 * agent that failed, paused or needs action is news, not routine.
 */
function isRoutineInput(group: TimelineGroup): boolean {
  return (
    group.kind === "item" &&
    group.item.kind === "machine-input-batch" &&
    !!group.item.compact &&
    group.item.members.every(
      (member) =>
        member.kind !== "child_paused" &&
        member.classification !== "failure" &&
        // A parent's direction is always recorded as action_required for the
        // agent; it is routine orchestration, not something a person must do.
        (member.classification !== "action_required" || member.kind === "agent_steer_instruction"),
    )
  );
}

/** A recorded wait that later input already ended. */
function isFinishedWait(group: TimelineGroup): group is Extract<TimelineGroup, { kind: "item" }> & {
  item: NoticeItem;
} {
  return (
    group.kind === "item" &&
    group.item.kind === "notice" &&
    group.item.tone === "waiting" &&
    !!group.item.recordedOutcome &&
    !!group.item.waitEndedAt
  );
}

/**
 * Long orchestration runs repeat "agent update / worked / waited" many times
 * without saying anything. Fold two or more such consecutive quiet cycles into
 * one work row: "7 updates over 6h 12m", with the latest wait reason under it.
 * Expanding it shows the original rows unchanged. Visible replies, people's
 * messages, failures, approvals, live work and the current wait are never folded
 * and end a run.
 */
function compactQuietCycles(
  groups: TimelineGroup[],
  personWork: ReadonlySet<TimelineGroup>,
): TimelineGroup[] {
  const result: TimelineGroup[] = [];
  let index = 0;
  while (index < groups.length) {
    // A run starts at routine input, never at a leading wait (it belongs to
    // the reply before it) or at bare work (it belongs to the visible row
    // before it, such as an agent's failure). Later cycles may lack input,
    // for example after a wait timeout.
    let end = index;
    let lastCycleEnd = index;
    let cycles = 0;
    while (end < groups.length) {
      const input = isRoutineInput(groups[end]!) ? end : -1;
      if (input < 0 && cycles === 0) break;
      const workIndex = input >= 0 ? end + 1 : end;
      const work = groups[workIndex];
      if (!work || !isQuietWork(work)) break;
      // Work that follows a person's message is that message's turn, even
      // when it said nothing; it stays visible.
      if (personWork.has(work) || answersPersonAt(groups, workIndex)) break;
      const next = groups[workIndex + 1];
      // Work directly followed by its reply is not quiet.
      if (next?.kind === "item" && next.item.kind === "agent-message") break;
      if (!next || !isFinishedWait(next)) break;
      cycles += 1;
      end = workIndex + 2;
      lastCycleEnd = end;
    }
    if (cycles < 2) {
      result.push(groups[index]!);
      index += 1;
      continue;
    }
    const run = groups.slice(index, lastCycleEnd);
    const works = run.filter((group): group is WorkGroup => isQuietWork(group));
    const waits = run.filter(isFinishedWait);
    const first = works[0]!;
    const lastWait = waits.at(-1)!;
    result.push({
      kind: "activity",
      id: `cycles-${first.id}`,
      items: works.flatMap((group) => group.items),
      outcome: "complete",
      work: {
        startedAt: first.work.startedAt,
        endedAt: lastWait.item.waitEndedAt!,
        details: run,
        cycles: {
          count: cycles,
          ...(lastWait.item.text.trim() ? { summary: lastWait.item.text.trim() } : {}),
        },
      },
    });
    index = lastCycleEnd;
  }
  return result;
}

/** Machine inputs that continue the current exchange rather than start one. */
const ROUTINE_MACHINE_INPUT_KINDS: ReadonlySet<MachineInputMember["kind"]> = new Set([
  "goal_continuation",
  "background_command_result",
  "session_wait_timeout",
  "agent_message",
  "agent_steer_instruction",
  "child_terminal_result",
  "child_requires_action_resolved",
  "secret_use_approval_decided",
  "child_paused",
  "child_waiting_capacity",
  "child_progress",
  "capability_setup_completed",
]);

/* --- helpers ---------------------------------------------------------------- */

export { isTurnExecutionEvidence };

/** Navigation uses the same queue/start/withdrawal rules as transcript ordering. */
export function timelineQuestionPlacement(question: SessionEvent, evidence: SessionEvent[]) {
  const anchors = prescanTurnAnchors([question, ...evidence]);
  const direct = anchors.directChatSequenceByTrigger.get(question.id);
  if (direct !== undefined) return { kind: "visible" as const, sequence: direct };
  if (anchors.cancelledBeforeStartTriggers.has(question.id)) return { kind: "withdrawn" as const };
  const start = anchors.startSeqByTrigger.get(question.id);
  if (start !== undefined) return { kind: "visible" as const, sequence: start };
  if (
    anchors.queuedTurnByTrigger.has(question.id) ||
    anchors.explicitQueuedTriggers.has(question.id)
  )
    return { kind: "pending" as const };
  return { kind: "visible" as const, sequence: question.sequence };
}

function turnEndItem(
  event: SessionEvent,
  outcome: TurnEndItem["outcome"],
  failureText: string | null,
  failureDetail?: string,
): TurnEndItem {
  return {
    kind: "turn-end",
    id: `${event.id}-turn-end`,
    turnId: event.turnId ?? null,
    outcome,
    failureText,
    ...(failureDetail ? { failureDetail } : {}),
    occurredAt: event.occurredAt,
  };
}

/** Plain text for a usage-limit stop whose marker carried no readable amounts. */
const SESSION_USAGE_LIMIT_STOP_TEXT = (t: OpenGeniText) =>
  t("timeline.projection.thisTaskSUsageLimit");

/**
 * The stop row for a `segmentLimit: "session_usage_limit"` completion. Only the
 * typed amounts are kept (never upstream prose), and a malformed marker still
 * reads as the same neutral stop instead of a credit or failure notice.
 */
function sessionUsageLimitNotice(
  t: OpenGeniText,
  event: SessionEvent,
  payload: Record<string, unknown>,
): NoticeItem {
  const refusal = parseSessionUsageLimitReachedRefusal(payload);
  return {
    kind: "notice",
    id: `${event.id}-session-usage-limit`,
    // Neutral: not a failure, and not an open wait the turn header should claim.
    tone: "cancelled",
    text: refusal ? sessionUsageLimitReachedMessage(refusal) : SESSION_USAGE_LIMIT_STOP_TEXT(t),
    sessionUsageLimit: {
      rootSessionId: refusal?.rootSessionId ?? null,
      limitMicros: refusal?.limitMicros ?? null,
      usedMicros: refusal?.usedMicros ?? null,
    },
    occurredAt: event.occurredAt,
  };
}

/** Whether this turn's latest settlement in the timeline is its own failure. */
function turnFailedInTimeline(items: TimelineItem[], turnId: string | null): boolean {
  if (turnId === null) return false;
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index];
    if (item?.kind === "turn-end" && item.turnId === turnId)
      return item.outcome === "failed" && !item.resumedAt;
  }
  return false;
}

function hasTurnActivity(items: TimelineItem[], turnId: string | null): boolean {
  if (turnId) {
    return items.some((item) => isActivityItem(item) && item.turnId === turnId);
  }
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index];
    if (!item || item.kind === "turn-end" || item.kind === "user-message") {
      return false;
    }
    if (isActivityItem(item)) {
      return true;
    }
  }
  return false;
}

function stampTurnOutcome(groups: TimelineGroup[], turnEnd: TurnEndItem): void {
  if (turnEnd.turnId === null) {
    const trailing = groups[groups.length - 1];
    if (trailing?.kind === "activity" && trailing.outcome === undefined) {
      applyTurnOutcome(trailing, turnEnd);
    }
    return;
  }
  for (const group of groups) {
    if (group.kind !== "activity" || group.outcome !== undefined) {
      continue;
    }
    if (group.items.some((activity) => activity.turnId === turnEnd.turnId)) {
      applyTurnOutcome(group, turnEnd);
    }
  }
}

function applyTurnOutcome(
  group: Extract<TimelineGroup, { kind: "activity" }>,
  turnEnd: TurnEndItem,
): void {
  // A sub-cluster reports ITS OWN outcome, not the turn's. When a turn fails
  // at step 7, clusters 1–6 completed — painting them all red says "everything
  // broke" when one thing did. The turn-level fold carries the turn outcome;
  // a cluster goes red only if an item inside it actually failed, and reads
  // "cancelled" (interrupted) only when it holds the items cut off mid-flight.
  if (turnEnd.outcome === "complete") {
    group.outcome = "complete";
    return;
  }
  const hasFailed = group.items.some((item) => "status" in item && item.status === "failed");
  const hasInterrupted = group.items.some(
    (item) => "status" in item && item.status === "cancelled",
  );
  group.outcome = hasFailed ? "failed" : hasInterrupted ? "cancelled" : "complete";
  if (group.outcome === "cancelled" && turnEnd.stopped) group.stopped = true;
  if (turnEnd.failureText && hasFailed) {
    group.failureText = turnEnd.failureText;
    if (turnEnd.failureDetail) group.failureDetail = turnEnd.failureDetail;
  }
}

function foldSettledTurn(groups: TimelineGroup[], turnEnd: TurnEndItem): void {
  let startIndex = groups.length;
  let stoppedAtForeignTurn = false;
  while (startIndex > 0) {
    const previous = groups[startIndex - 1];
    if (isTurnBoundary(previous)) {
      break;
    }
    if (belongsToDifferentTurn(previous, turnEnd.turnId)) {
      stoppedAtForeignTurn = true;
      break;
    }
    startIndex -= 1;
  }
  if (stoppedAtForeignTurn) {
    while (startIndex < groups.length && isBetweenTurnDivider(groups[startIndex])) {
      startIndex += 1;
    }
  }

  const collected = groups.slice(startIndex);
  if (collected.length === 0) {
    return;
  }
  const collectedLength = collected.length;

  // Resolve only inside this turn's collected suffix. A user/machine-input
  // boundary or an interleaved foreign turn must never donate its answer.
  const waitMessages = turnEnd.preserveWaitResponse
    ? collected.filter(
        (group): group is Extract<TimelineGroup, { kind: "item" }> =>
          group.kind === "item" &&
          group.item.kind === "agent-message" &&
          !group.item.streaming &&
          group.item.text.trim().length > 0 &&
          belongsToTurn(group.item, turnEnd.turnId),
      )
    : [];
  // A completed answer outranks later commentary. Otherwise use the latest
  // visible existing prose, ignoring whitespace and opaque-only stream tails.
  const waitResponse =
    waitMessages
      .slice()
      .reverse()
      .find(
        (group) =>
          group.item.kind === "agent-message" &&
          group.item.phase !== "commentary" &&
          group.item.annotationSource?.eventType === "agent.message.completed",
      ) ?? waitMessages.at(-1);
  const finalMessage = waitResponse ?? extractFinalAgentMessage(collected, turnEnd);
  const fallbackMessage =
    finalMessage || hasOrdinaryFinalAgentMessage(collected, turnEnd)
      ? null
      : extractLatestCompletedCommentary(collected, turnEnd);
  const visibleMessage = finalMessage ?? fallbackMessage;
  const visibleMessages = visibleMessage ? [visibleMessage] : [];
  // A turn that answers a person but declares no final answer (typically one
  // that yields to a wait) keeps its first message visible beside the latest:
  // that is the immediate answer, not progress narration.
  if (
    visibleMessage &&
    !hasOrdinaryFinalAgentMessage(collected, turnEnd) &&
    turnAnswersPerson(groups, startIndex)
  ) {
    const first = collected.find(
      (group): group is Extract<TimelineGroup, { kind: "item" }> =>
        group.kind === "item" &&
        group.item.kind === "agent-message" &&
        !group.item.streaming &&
        group.item.text.trim().length > 0 &&
        belongsToTurn(group.item, turnEnd.turnId),
    );
    if (first && first !== visibleMessage) visibleMessages.unshift(first);
  }
  // A change the person asked to keep that was not saved stays in view beside
  // the answer, whatever the agent said about it.
  const keptNotices = collected.filter(
    (group) =>
      group.kind === "item" &&
      group.item.kind === "notice" &&
      (!!group.item.learningRefusal || !!group.item.cardRequired),
  );
  const body = collected.filter(
    (group) => !visibleMessages.includes(group as never) && !keptNotices.includes(group),
  );
  if (body.length === 0) {
    return;
  }

  const firstOccurredAt = groupStartedAt(body[0]) ?? turnEnd.occurredAt;
  const prior = startIndex > 0 ? groups[startIndex - 1] : undefined;
  // The one-time rebuild for a new model has its own note; no facet repeats it.
  const contextCompactionCount =
    prior?.kind === "item" &&
    prior.item.kind === "context-compaction" &&
    prior.item.phase === "compacted" &&
    prior.item.implementation !== "portable_model_switch"
      ? 1
      : 0;
  const turnGroup: TimelineGroup = {
    kind: "turn",
    id: `turn-${turnEnd.turnId ?? turnEnd.id}`,
    outcome: turnEnd.outcome,
    ...(turnEnd.stopped ? { stopped: true as const } : {}),
    startedAt: firstOccurredAt,
    endedAt: turnEnd.occurredAt,
    groups: body,
    ...(contextCompactionCount > 0 ? { contextCompactionCount } : {}),
  };
  if (turnEnd.failureText) {
    turnGroup.failureText = turnEnd.failureText;
    if (turnEnd.failureDetail) turnGroup.failureDetail = turnEnd.failureDetail;
  }

  groups.splice(startIndex, collectedLength, turnGroup, ...keptNotices, ...visibleMessages);
}

/** Whether the input boundary before a turn includes a person's message. */
function turnAnswersPerson(groups: TimelineGroup[], startIndex: number): boolean {
  for (let index = startIndex - 1; index >= 0; index -= 1) {
    const group = groups[index];
    if (group?.kind !== "item") return false;
    if (group.item.kind === "user-message") return true;
    if (
      group.item.kind !== "machine-input-batch" &&
      group.item.kind !== "session-status" &&
      group.item.kind !== "context-compaction" &&
      !(group.item.kind === "notice" && group.item.tone === "input")
    ) {
      return false;
    }
  }
  return false;
}

function isTurnBoundary(group: TimelineGroup | undefined): boolean {
  return (
    group?.kind === "turn" ||
    (group?.kind === "item" &&
      (group.item.kind === "user-message" ||
        group.item.kind === "human-input" ||
        group.item.kind === "context-compaction" ||
        group.item.kind === "machine-input-batch" ||
        (group.item.kind === "notice" && group.item.tone === "input")))
  );
}

function belongsToDifferentTurn(group: TimelineGroup | undefined, turnId: string | null): boolean {
  if (!group || !turnId) {
    return false;
  }
  if (group.kind === "activity") {
    return (
      group.items.length > 0 &&
      group.items.every((item) => item.turnId !== null && item.turnId !== turnId)
    );
  }
  return (
    group.kind === "item" &&
    group.item.kind === "agent-message" &&
    group.item.turnId !== null &&
    group.item.turnId !== turnId
  );
}

function isBetweenTurnDivider(group: TimelineGroup | undefined): boolean {
  return (
    group?.kind === "item" &&
    group.item.kind === "session-status" &&
    group.item.status !== "running"
  );
}

function extractFinalAgentMessage(
  groups: TimelineGroup[],
  turnEnd: TurnEndItem,
): Extract<TimelineGroup, { kind: "item" }> | null {
  const tail = groups[groups.length - 1];
  if (tail?.kind !== "item" || tail.item.kind !== "agent-message" || tail.item.streaming) {
    return null;
  }
  if (tail.item.turnId && turnEnd.turnId && tail.item.turnId !== turnEnd.turnId) {
    return null;
  }
  return tail;
}

function hasOrdinaryFinalAgentMessage(groups: TimelineGroup[], turnEnd: TurnEndItem): boolean {
  return groups.some((group) => {
    if (group.kind !== "item" || group.item.kind !== "agent-message") return false;
    const message = group.item;
    return (
      !message.streaming &&
      message.phase !== "commentary" &&
      message.text.trim().length > 0 &&
      belongsToTurn(message, turnEnd.turnId)
    );
  });
}

function extractLatestCompletedCommentary(
  groups: TimelineGroup[],
  turnEnd: TurnEndItem,
): Extract<TimelineGroup, { kind: "item" }> | null {
  for (let index = groups.length - 1; index >= 0; index -= 1) {
    const group = groups[index];
    if (group?.kind !== "item" || group.item.kind !== "agent-message") continue;
    const message = group.item;
    if (
      !message.streaming &&
      message.phase === "commentary" &&
      message.text.trim().length > 0 &&
      belongsToTurn(message, turnEnd.turnId)
    ) {
      return group;
    }
  }
  return null;
}

function belongsToTurn(message: AgentMessageItem, turnId: string | null): boolean {
  return !message.turnId || !turnId || message.turnId === turnId;
}

function groupStartedAt(group: TimelineGroup | undefined): string | undefined {
  if (!group) {
    return undefined;
  }
  switch (group.kind) {
    case "item":
      return group.item.occurredAt;
    case "activity":
      return group.items[0]?.occurredAt;
    case "turn":
      return group.startedAt;
  }
}

/** The tool call ids a `session.requiresAction` payload asks a person to approve. */
function approvalCallIds(payload: Record<string, unknown>): string[] {
  const approvals = Array.isArray(payload.approvals) ? payload.approvals : [];
  const ids: string[] = [];
  for (const approval of approvals) {
    const record = asRecord(approval);
    const raw = asRecord(record.rawItem);
    const id = [raw.callId, raw.id, record.id, record.callId].find(
      (value): value is string => typeof value === "string" && value.length > 0,
    );
    if (id) ids.push(id);
  }
  return ids;
}

/** The actions an approval request asks about, with their display titles when given. */
function approvalActionsOf(
  payload: Record<string, unknown>,
): NonNullable<NoticeItem["approvalActions"]> {
  const approvals = Array.isArray(payload.approvals) ? payload.approvals : [];
  const actions: NonNullable<NoticeItem["approvalActions"]> = [];
  for (const approval of approvals) {
    const record = asRecord(approval);
    const raw = asRecord(record.rawItem);
    // The same id `user.approvalDecision` answers (see `approvalCallIds`).
    const id = [raw.callId, raw.id, record.id, record.callId].find(
      (value): value is string => typeof value === "string" && value.length > 0,
    );
    if (!id) continue;
    const display = asRecord(record.display);
    const title = stringValue(display.title).trim();
    const toolName = stringValue(display.toolName).trim();
    // Beside the display, which stays the strict shape every client parses.
    const facts = (Array.isArray(record.targetFacts) ? record.targetFacts : [])
      .slice(0, 12)
      .map((fact) => ({
        label: stringValue(asRecord(fact).label).trim(),
        value: stringValue(asRecord(fact).value).trim(),
      }))
      .filter((fact) => fact.label && fact.value);
    actions.push({
      id,
      title: title || null,
      ...(toolName ? { toolName } : {}),
      ...(facts.length > 0 ? { facts } : {}),
    });
  }
  return actions;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" ? (value as Record<string, unknown>) : {};
}

/** The MCP question round each approval asks about, by the id it is answered by. */
function approvalRoundsOf(payload: Record<string, unknown>): Map<string, number> {
  const rounds = new Map<string, number>();
  for (const approval of Array.isArray(payload.approvals) ? payload.approvals : []) {
    const record = asRecord(approval);
    const raw = asRecord(record.rawItem);
    const id = [raw.callId, raw.id, record.id, record.callId].find(
      (value): value is string => typeof value === "string" && value.length > 0,
    );
    const round = asRecord(record.elicitation).round;
    if (id && typeof round === "number") rounds.set(id, round);
  }
  return rounds;
}

function stringValue(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function assistantMessagePhase(value: unknown): AgentMessageItem["phase"] {
  return value === "commentary" || value === "final_answer" ? value : undefined;
}

function numberOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/**
 * Read the closed provider-rejection record a `summarization_failed` skip (or
 * a trimmed checkpoint's `fallback`) carries. Only bounded identifiers are
 * accepted; the provider's message is read separately.
 */
function compactionProviderRejection(
  payload: Record<string, unknown>,
): ContextCompactionItem["providerRejection"] {
  const record = asRecord(payload.providerRejection);
  if (typeof record.httpStatus !== "number" || !Number.isFinite(record.httpStatus)) {
    return null;
  }
  const text = (value: unknown): string | null =>
    typeof value === "string" && value.trim() ? value : null;
  return {
    httpStatus: record.httpStatus,
    type: text(record.type),
    code: text(record.code),
    param: text(record.param),
    requestId: text(record.requestId),
  };
}

/** The provider's bounded error message on a compaction record, when present. */
function compactionProviderMessage(record: Record<string, unknown>): string | null {
  const message = record.providerMessage;
  return typeof message === "string" && message.trim() ? message.trim().slice(0, 1_000) : null;
}

function compactionTrigger(payload: Record<string, unknown>): ContextCompactionItem["trigger"] {
  const trigger = payload.trigger;
  return trigger === "auto" ||
    trigger === "operator" ||
    trigger === "proactive" ||
    trigger === "overflow"
    ? trigger
    : null;
}

/**
 * Keep one landmark per turn: a later started/compacted/skipped settles the
 * open started row instead of stacking notices.
 */
function settleOrPushContextCompaction(
  items: TimelineItem[],
  next: Omit<ContextCompactionItem, "kind">,
): void {
  const openIndex = findOpenContextCompactionIndex(items, next.turnId);
  if (openIndex >= 0) {
    const open = items[openIndex];
    if (open?.kind === "context-compaction") {
      items[openIndex] = {
        ...open,
        ...next,
        // Prefer the settled event id so keys stay stable with the finish row.
        id: next.phase === "started" ? open.id : next.id,
        trigger: next.trigger ?? open.trigger,
        estimatedTokensBefore: next.estimatedTokensBefore ?? open.estimatedTokensBefore,
        implementation: next.implementation ?? open.implementation,
      };
      return;
    }
  }
  items.push({ kind: "context-compaction", ...next });
}

function findOpenContextCompactionIndex(items: TimelineItem[], turnId: string | null): number {
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index];
    if (item?.kind !== "context-compaction" || item.phase !== "started") {
      continue;
    }
    if (turnId && item.turnId && item.turnId !== turnId) {
      continue;
    }
    return index;
  }
  return -1;
}

function machineInputMembers(value: unknown): MachineInputBatchItem["members"] {
  const kinds = new Set<MachineInputBatchItem["members"][number]["kind"]>([
    "scheduled_occurrence",
    "goal_continuation",
    "background_command_result",
    "session_wait_timeout",
    "agent_message",
    "agent_steer_instruction",
    "child_terminal_result",
    "media_generation_result",
    "secret_use_approval_decided",
    "child_requires_action",
    "child_requires_action_resolved",
    "child_paused",
    "child_waiting_capacity",
    "child_progress",
    "capability_setup_completed",
  ]);
  const classifications = new Set<MachineInputBatchItem["members"][number]["classification"]>([
    "success",
    "failure",
    "action_required",
    "info",
  ]);
  return Array.isArray(value)
    ? value.flatMap((candidate) => {
        const member = asRecord(candidate);
        return typeof member.id === "string" &&
          typeof member.kind === "string" &&
          kinds.has(member.kind as MachineInputBatchItem["members"][number]["kind"]) &&
          typeof member.classification === "string" &&
          classifications.has(
            member.classification as MachineInputBatchItem["members"][number]["classification"],
          ) &&
          typeof member.sourceId === "string"
          ? (() => {
              const kind = member.kind as MachineInputBatchItem["members"][number]["kind"];
              const result =
                kind === "media_generation_result"
                  ? parseMediaGenerationResult(member.result)
                  : null;
              const automation =
                kind === "scheduled_occurrence"
                  ? automationRunPresentation(member.automation)
                  : null;
              return [
                {
                  id: member.id,
                  kind,
                  classification:
                    member.classification as MachineInputBatchItem["members"][number]["classification"],
                  sourceId: member.sourceId,
                  summary: stringValue(member.summary),
                  ...(result ? { result } : {}),
                  ...(automation ? { automation } : {}),
                },
              ];
            })()
          : [];
      })
    : [];
}

function automationRunPresentation(value: unknown): AutomationRunPresentation | null {
  const record = asRecord(value);
  const name = stringValue(record.name).trim();
  if (!name) return null;
  const eventSummaries = Array.isArray(record.eventSummaries)
    ? record.eventSummaries.filter(
        (summary): summary is string => typeof summary === "string" && summary.trim().length > 0,
      )
    : [];
  const eventCount =
    typeof record.eventCount === "number" && Number.isFinite(record.eventCount)
      ? Math.max(eventSummaries.length, Math.floor(record.eventCount))
      : eventSummaries.length;
  return { name, eventSummaries, eventCount };
}

const SESSION_STATUSES: readonly SessionStatus[] = [
  "queued",
  "running",
  "idle",
  "requires_action",
  "recovering",
  "waiting_capacity",
  "failed",
  "cancelled",
];

/** Statuses that demand the reader's attention and so earn a timeline divider. */
const ATTENTION_STATUSES: ReadonlySet<SessionStatus> = new Set([
  "requires_action",
  "failed",
  "cancelled",
]);

/** Keep only entries that match the wire shapes; user payloads are untyped. */
function resourceRefs(value: unknown): import("@opengeni/sdk").ResourceRef[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value.filter((entry): entry is import("@opengeni/sdk").ResourceRef => {
    const record = asRecord(entry);
    if (record.kind === "repository") {
      return typeof record.uri === "string" && typeof record.ref === "string";
    }
    return record.kind === "file" && typeof record.fileId === "string";
  });
}

/** The person behind a message, when its initiator is a signed-in subject. */
function messageSender(value: unknown): import("./types").MessageSender | undefined {
  const record = asRecord(value);
  if (record.kind !== "subject" || typeof record.subjectId !== "string" || !record.subjectId)
    return undefined;
  const label = typeof record.label === "string" && record.label.trim() ? record.label : null;
  return { subjectId: record.subjectId, label };
}

function timelineAnnotations(value: unknown): TimelineAnnotation[] {
  if (!Array.isArray(value)) return [];
  return value.filter((candidate): candidate is TimelineAnnotation => {
    const annotation = asRecord(candidate);
    const source = asRecord(annotation.source);
    return (
      typeof annotation.id === "string" &&
      typeof annotation.ordinal === "number" &&
      typeof annotation.quote === "string" &&
      typeof annotation.note === "string" &&
      typeof source.eventId === "string" &&
      typeof source.eventType === "string" &&
      typeof source.sequence === "number" &&
      typeof source.startOffset === "number" &&
      typeof source.endOffset === "number"
    );
  });
}

function toolRefs(value: unknown): import("@opengeni/sdk").ToolRef[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value.filter((entry): entry is import("@opengeni/sdk").ToolRef => {
    const record = asRecord(entry);
    return record.kind === "mcp" && typeof record.id === "string";
  });
}

function workerCompletionPayload(value: unknown): {
  childSessionId: string;
  childStatus: string;
  goalStatus: string | null;
  goalText: string | null;
  evidence: string | null;
  pausedReason: string | null;
} | null {
  const payload = asRecord(value);
  const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  if (
    typeof payload.childSessionId !== "string" ||
    !uuidPattern.test(payload.childSessionId) ||
    typeof payload.status !== "string" ||
    payload.status.trim() === ""
  ) {
    return null;
  }
  const goal = asRecord(payload.goal);
  return {
    childSessionId: payload.childSessionId,
    childStatus: payload.status,
    goalStatus: typeof goal.status === "string" ? goal.status : null,
    goalText: typeof goal.text === "string" ? goal.text : null,
    evidence: typeof goal.evidence === "string" ? goal.evidence : null,
    // Console pauses and several server paths put the human explanation on
    // `rationale`, not `pausedReason` — same fallback the goal pill uses, so a
    // paused worker card never shows "Worker paused" with the reason missing.
    pausedReason:
      typeof goal.pausedReason === "string"
        ? goal.pausedReason
        : typeof goal.rationale === "string"
          ? goal.rationale
          : null,
  };
}

function isSessionStatus(value: unknown): value is SessionStatus {
  return typeof value === "string" && (SESSION_STATUSES as readonly string[]).includes(value);
}

/** Does this tool output represent an error (explicit flag or MCP `isError`)? */
function isErrorOutput(payload: Record<string, unknown>): boolean {
  if (payload.error === true || payload.failed === true) {
    return true;
  }
  const output = payload.output;
  // Older receipts predate the explicit event error flag.
  if (isConnectedMachineOutcomeUnknownOutput(output)) return true;
  return (
    !!output && typeof output === "object" && (output as { isError?: unknown }).isError === true
  );
}

function toolCallTruncation(payload: Record<string, unknown>): ToolCallTruncation | null {
  const truncation = asRecord(payload.truncation);
  const fullEvidence = asRecord(truncation.fullEvidence);
  const surface = stringValue(truncation.surface);
  const reason = stringValue(truncation.reason);
  if (
    truncation.truncated !== true ||
    !surface ||
    !reason ||
    typeof fullEvidence.available !== "boolean"
  ) {
    return null;
  }
  return {
    truncated: true,
    surface,
    reason,
    omittedBytes: numberOrNull(truncation.omittedBytes),
    fullEvidence: {
      available: fullEvidence.available,
      reason: stringValue(fullEvidence.reason) || null,
    },
  };
}

function findOpenCall(
  items: TimelineItem[],
  callId: string | null,
  callsById: ReadonlyMap<string, ToolCallItem | WorkerItem>,
): ToolCallItem | WorkerItem | undefined {
  if (callId) {
    // An explicit provider correlation id is authoritative. Falling back to
    // an unrelated running call corrupts its status/output when compact pages
    // or interleaved providers deliver an unmatched historical result.
    return callsById.get(callId);
  }
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index]!;
    if ((item.kind === "tool-call" || item.kind === "worker") && item.status === "running") {
      return item;
    }
  }
  return undefined;
}

function findOpenSandbox(items: TimelineItem[], name: string): SandboxItem | undefined {
  return [...items]
    .reverse()
    .find(
      (item): item is SandboxItem =>
        item.kind === "sandbox" && item.name === name && item.status === "running",
    );
}

function startupPhaseForSandboxOperation(name: string): StartupPhase | null {
  return SANDBOX_STARTUP_PHASES[name] ?? null;
}

function startupPhaseFromPayload(value: unknown): StartupPhase | null {
  return typeof value === "string" && STARTUP_PHASES.has(value as StartupPhase)
    ? (value as StartupPhase)
    : null;
}

function startupLifecycleWaitReason(
  payload: Record<string, unknown>,
): StartupPhaseItem["blockedReason"] {
  // The first model request waited for context compaction: an expected step
  // of preparation that reopens after compacting, never a failure.
  if (
    payload.expectedTransition === true &&
    payload.failureStage === "context_compaction" &&
    payload.failureCategory === "context_compaction" &&
    payload.failureCode === "compaction_required"
  ) {
    return "compaction_required";
  }
  if (
    payload.expectedTransition !== true ||
    payload.failureStage !== "lifecycle_wait" ||
    payload.failureCategory !== "drain_capture_wait"
  ) {
    return undefined;
  }
  const code = payload.failureCode;
  return code === "capture_in_progress" ||
    code === "rotation_in_progress" ||
    code === "provider_recovery_in_progress"
    ? code
    : undefined;
}

const SANDBOX_STARTUP_PHASES: Record<string, StartupPhase> = {
  "sandbox.provision": "sandbox",
  "repository-clone": "repository",
  "file-resource-download": "files",
};
const STARTUP_PHASES = new Set<StartupPhase>([
  "queue",
  "sandbox",
  "credential_resolution",
  "credential_mint",
  "credential_materialization",
  "client_publication",
  "client_readiness",
  "credential_seed",
  "credential_hooks",
  "artifact_runtime",
  "rig",
  "repository",
  "files",
  "tools",
  "history",
  "model_preparation",
  "provider_first_byte",
]);

function elapsedDurationMs(startedAt: string, completedAt: string): number | null {
  const start = Date.parse(startedAt);
  const end = Date.parse(completedAt);
  return Number.isFinite(start) && Number.isFinite(end) ? Math.max(0, end - start) : null;
}

/** When a settled startup step ended, for ordering; unknown sorts last. */
function failedAt(item: StartupPhaseItem): number {
  const at = item.completedAt === null ? Number.NaN : Date.parse(item.completedAt);
  return Number.isFinite(at) ? at : Number.POSITIVE_INFINITY;
}

function goalText(payload: Record<string, unknown>): string | null {
  if (typeof payload.text === "string" && payload.text) {
    return payload.text;
  }
  const goal = asRecord(payload.goal);
  if (typeof goal.text === "string" && goal.text) {
    return goal.text;
  }
  if (typeof payload.prompt === "string" && payload.prompt) {
    return payload.prompt;
  }
  return null;
}

function rememberPendingWaitOutcome(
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

/** Wait reasons that need a person or a policy change, not only time. */
const ACTION_CAPACITY_WAIT_REASONS: ReadonlySet<string> = new Set([
  "pinned_account_disabled",
  "pinned_account_ineligible",
  "model_not_allowed",
  "codex_relogin_required",
  "codex_plan_no_capacity",
  // Only sending the work again ends it (design 5.3 decision 4).
  "accepted_authority_unavailable",
]);

/**
 * A quota or capacity wait reads as "Waiting for capacity" with one plain
 * line: the message is answered as soon as there is room (the waiting turn
 * stays queued and resumes by itself when an account can serve it), or
 * sooner on another model. It names no time: the timeline cannot keep a
 * time current. Named rate limits and waits that a person must resolve
 * keep their explanation, and so does a wait on the account the chat is
 * pinned to: another model would not help it, automatic account choice does.
 * Every explanation is worded in the host's language from the recorded
 * reason or code; the recorded English text is never shown.
 */
function capacityWaitPresentation(
  t: OpenGeniText,
  payload: Record<string, unknown>,
  turnId: string | null,
): { turnId: string | null; label: string; detail: string; text: string } {
  if (
    ACTION_CAPACITY_WAIT_REASONS.has(stringValue(payload.waitReason)) ||
    payload.waitReason === "pinned_account_unavailable" ||
    payload.waitReason === "codex_rate_limited" ||
    payload.waitReason === "api_key_credits_exhausted" ||
    // A reason newer than this client that the server says needs a person.
    payload.actionRequired === true ||
    ACTION_CAPACITY_WAIT_CODE.test(stringValue(payload.code))
  ) {
    const detail = capacityWaitText(t, payload);
    return {
      turnId,
      label:
        stringValue(payload.waitReason) === "pinned_account_disabled"
          ? t("timeline.projection.needsYou")
          : t("timeline.projection.waiting"),
      detail,
      text: detail,
    };
  }
  return {
    turnId,
    label: CAPACITY_LIMIT_LABEL(t),
    detail: CAPACITY_LIMIT_DETAIL(t),
    text: `${CAPACITY_LIMIT_LABEL(t)}. ${CAPACITY_LIMIT_DETAIL(t)}`,
  };
}

const CAPACITY_LIMIT_LABEL = (t: OpenGeniText) => t("timeline.projection.waitingForCapacity");
const CAPACITY_LIMIT_DETAIL = (t: OpenGeniText) =>
  t("timeline.projection.messageAnsweredWhenThereIsRoom");

/** Lifecycle evidence that a capacity wait is over. */
function endsCapacityWait(event: SessionEvent, payload: Record<string, unknown>): boolean {
  if (event.duplicateOfEventId || (event.turnAssociation && event.turnAssociation !== "current"))
    return false;
  switch (event.type) {
    case "codex.capacity.resumed":
    case "codex.capacity.superseded":
    case "turn.completed":
    case "turn.failed":
    case "turn.cancelled":
    case "turn.superseded":
      return true;
    case "session.status.changed":
      return isSessionStatus(payload.status) && payload.status !== "waiting_capacity";
    default:
      return false;
  }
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
function shouldSuppressAgentGoalLandmark(type: string, payload: Record<string, unknown>): boolean {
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

/**
 * Fold a `memory.saved` / `memory.corrected` event into a {@link MemoryItem}.
 * Reads DEFENSIVELY (the payload is untyped `unknown`, no Zod schema): a missing
 * memory id means a malformed event, so we return null and the case drops it.
 */
function memoryItem(
  id: string,
  type: string,
  turnId: string | null,
  payload: Record<string, unknown>,
  occurredAt: string,
): MemoryItem | null {
  const memoryId =
    typeof payload.memoryId === "string" && payload.memoryId ? payload.memoryId : null;
  if (!memoryId) {
    return null;
  }
  const replacementPreview =
    typeof payload.replacementPreview === "string" ? payload.replacementPreview : undefined;
  const replacementMemoryId =
    typeof payload.replacementMemoryId === "string" ? payload.replacementMemoryId : undefined;
  const action = typeof payload.action === "string" ? payload.action : undefined;
  return {
    kind: "memory",
    id,
    turnId,
    variant: type === "memory.corrected" ? "corrected" : "saved",
    memoryKind: stringValue(payload.kind),
    preview: stringValue(payload.preview),
    ...(payload.deduped === true ? { deduped: true } : {}),
    ...(replacementPreview ? { replacementPreview } : {}),
    ...(action ? { action } : {}),
    memoryId,
    ...(replacementMemoryId ? { replacementMemoryId } : {}),
    occurredAt,
  };
}

const AUTH_NEEDED_REASONS: ReadonlySet<string> = new Set([
  "missing_connection",
  "expired",
  "insufficient_scope",
  "refresh_failed",
  "personal_authority_unavailable",
  "unsupported_auth",
  "resource_scope_unavailable",
  "designated_credential_unavailable",
  "account_scope_fixed",
]);

function authNeededReason(value: unknown): AuthNeededItem["reason"] {
  return typeof value === "string" && AUTH_NEEDED_REASONS.has(value)
    ? (value as AuthNeededItem["reason"])
    : null;
}

function capabilityAuthorizationRequest(
  value: unknown,
): NonNullable<AuthNeededItem["capability"]> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const kind = record.kind;
  const source = record.source;
  const action = record.action;
  if (
    typeof record.id !== "string" ||
    typeof record.name !== "string" ||
    !["mcp", "api", "skill", "plugin"].includes(String(kind)) ||
    !["built_in", "library", "configured", "public_registry", "registry", "manual"].includes(
      String(source),
    ) ||
    !["connect", "add_credentials", "enable"].includes(String(action)) ||
    typeof record.rationale !== "string"
  ) {
    return null;
  }
  return {
    id: record.id,
    name: record.name,
    kind: kind as NonNullable<AuthNeededItem["capability"]>["kind"],
    source: source as NonNullable<AuthNeededItem["capability"]>["source"],
    action: action as NonNullable<AuthNeededItem["capability"]>["action"],
    rationale: record.rationale,
    requiredVariables: stringList(record.requiredVariables),
    ...connectInputs(record.inputs),
  };
}

/** The values a capability card asks the person for before connecting. */
function connectInputs(value: unknown): Pick<NonNullable<AuthNeededItem["capability"]>, "inputs"> {
  if (!Array.isArray(value)) return {};
  const inputs = value.flatMap((entry) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return [];
    const input = entry as Record<string, unknown>;
    if (typeof input.id !== "string" || !input.id || typeof input.label !== "string") return [];
    return [
      {
        id: input.id,
        label: input.label,
        ...(typeof input.placeholder === "string" ? { placeholder: input.placeholder } : {}),
        ...(typeof input.value === "string" ? { value: input.value } : {}),
      },
    ];
  });
  return inputs.length > 0 ? { inputs } : {};
}

function customMcpSetupRequest(value: unknown): NonNullable<AuthNeededItem["setupRequest"]> | null {
  return parseCustomMcpSetupRequest(value);
}

function stringList(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0)
    : [];
}

/**
 * Some providers stream each reasoning summary part as its own delta
 * ("**Checking the workspace**", then "**Inspecting guidance**"). Joined
 * as-is the parts run together and their bold markers collide ("****"), so a
 * new part that opens bold right after one that closed bold starts a new
 * paragraph. Ordinary token deltas are joined unchanged. The worker's
 * write-time merge and the read-side coalescer apply the same rule
 * (`reasoningDeltaSeparator` in @opengeni/events), so stored, coalesced and
 * live fragments render identically.
 */
function reasoningDeltaJoiner(previous: string, next: string): string {
  return previous.endsWith("**") && next.startsWith("**") ? "\n\n" : "";
}

function reasoningText(payload: unknown): string {
  const record = asRecord(payload);
  if (typeof record.text === "string") {
    return record.text;
  }
  const content = asRecord(asRecord(record.item).rawItem).content;
  if (!Array.isArray(content)) {
    return "";
  }
  return content
    .map((part) => {
      const text = asRecord(part).text;
      return stringValue(text);
    })
    .join("");
}

/** The worker's initial/sent message from `session_create`/`session_queue_message` args. */
function workerPrompt(args: unknown): string | null {
  const record = asRecord(typeof args === "string" ? tryParseJson(args) : args);
  for (const key of ["initialMessage", "message", "text", "prompt"] as const) {
    const value = record[key];
    if (typeof value === "string" && value.trim().length > 0) {
      return value;
    }
  }
  return null;
}

const WORKER_TITLE_MAX_LENGTH = 120;

/** The optional `session_create` title, as one bounded display line. */
function workerTitle(args: unknown): string | null {
  const record = asRecord(typeof args === "string" ? tryParseJson(args) : args);
  if (typeof record.title !== "string") return null;
  const title = record.title.replace(/\s+/g, " ").trim();
  if (!title) return null;
  return title.length > WORKER_TITLE_MAX_LENGTH
    ? `${title.slice(0, WORKER_TITLE_MAX_LENGTH - 1).trimEnd()}…`
    : title;
}

function boundedWorkerFailureMessage(value: string): string | null {
  const normalized = value.replace(/[\u0000-\u001f\u007f]+/g, " ").trim();
  if (!normalized) return null;
  const encoded = new TextEncoder().encode(normalized);
  if (encoded.byteLength <= WORKER_FAILURE_MESSAGE_MAX_UTF8_BYTES) return normalized;
  let end = WORKER_FAILURE_MESSAGE_MAX_UTF8_BYTES;
  while (end > 0 && (encoded[end]! & 0xc0) === 0x80) end -= 1;
  return new TextDecoder().decode(encoded.slice(0, end)).trim();
}

function boundedWorkerFailure(value: unknown): WorkerItem["failure"] {
  const record = asRecord(value);
  const code = typeof record.code === "string" ? record.code.trim() : "";
  const message =
    typeof record.message === "string" ? boundedWorkerFailureMessage(record.message) : null;
  if (!/^[A-Za-z0-9._:-]{1,128}$/.test(code) || !message) return null;
  return { code: code.slice(0, WORKER_FAILURE_CODE_MAX_LENGTH), message };
}

/**
 * Extract the API's structured orchestration failure from raw objects, JSON
 * text, or retained MCP CallToolResult wrappers. Legacy flat strings remain
 * unprojected rather than being mistaken for the trusted diagnostic contract.
 */
function workerFailure(value: unknown, depth = 0): WorkerItem["failure"] {
  if (depth > 6 || value === null || value === undefined) return null;
  if (typeof value === "string") {
    const parsed = tryParseJson(value);
    return parsed === value ? null : workerFailure(parsed, depth + 1);
  }
  if (Array.isArray(value)) {
    for (const entry of value) {
      const failure = workerFailure(entry, depth + 1);
      if (failure) return failure;
    }
    return null;
  }
  if (typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  const direct = boundedWorkerFailure(record.error);
  if (direct) return direct;
  for (const key of ["structuredContent", "content", "result", "output"] as const) {
    if (!(key in record)) continue;
    const failure = workerFailure(record[key], depth + 1);
    if (failure) return failure;
  }
  if (record.type === "text" && typeof record.text === "string") {
    return workerFailure(record.text, depth + 1);
  }
  return null;
}

/**
 * Find a session id in orchestration tool arguments or output. Handles raw
 * objects, JSON strings, and MCP tool results (`{ content: [{ type: "text",
 * text: "{...}" }], structuredContent? }`).
 */
export function extractSessionRef(value: unknown, depth = 0): string | null {
  if (depth > 6 || value === null || value === undefined) {
    return null;
  }
  if (typeof value === "string") {
    return extractSessionRef(tryParseJson(value), depth + 1);
  }
  if (Array.isArray(value)) {
    for (const entry of value) {
      const found = extractSessionRef(entry, depth + 1);
      if (found) {
        return found;
      }
    }
    return null;
  }
  if (typeof value !== "object") {
    return null;
  }
  const record = value as Record<string, unknown>;
  const receiptResource = asRecord(record.resource);
  if (
    record.receiptVersion === "mcp-mutation-receipt.v1" &&
    receiptResource.type === "session" &&
    typeof receiptResource.id === "string" &&
    looksLikeId(receiptResource.id)
  ) {
    return receiptResource.id;
  }
  if (typeof record.sessionId === "string" && looksLikeId(record.sessionId)) {
    return record.sessionId;
  }
  if (
    typeof record.id === "string" &&
    looksLikeId(record.id) &&
    ("status" in record || "workspaceId" in record || "initialMessage" in record)
  ) {
    return record.id;
  }
  for (const key of ["structuredContent", "session", "result", "content"] as const) {
    if (key in record) {
      const found = extractSessionRef(record[key], depth + 1);
      if (found) {
        return found;
      }
    }
  }
  if (typeof record.text === "string") {
    return extractSessionRef(tryParseJson(record.text), depth + 1);
  }
  return null;
}

function looksLikeId(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
}
