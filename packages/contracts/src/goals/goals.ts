import { z } from "zod";
import * as primitives from "../primitives";
import { defineSchema } from "../define-schema";
import { SessionGoalReportRequirements } from "../session-goal-reports";
import { SessionGoalStatus } from "../session-topology-primitives";
import {
  SESSION_GOAL_RATIONALE_MAX_BYTES,
  SessionGoalCreatedBy,
  SessionGoalMutationPolicy,
  SessionGoalRationaleWrite,
  SessionGoalRootConstraintsWrite,
  SessionGoalSuccessCriteriaWrite,
  SessionGoalTextWrite,
  sessionGoalUtf8Bytes,
} from "./goal-values";

export const SessionGoalPausedReason = /* @__PURE__ */ defineSchema(() =>
  z.enum([
    "agent",
    "user_pause",
    "api",
    "no_progress",
    "max_auto_continuations",
    "limits",
    "allowance",
    /** The task's root usage limit is reached; raising it never resumes automatically. */
    "session_usage_limit",
    /**
     * Legacy (#8488): an automatic continuation's model was refused by every
     * usable account's plan. New pauses for that failure use `continuation_failed`;
     * existing rows keep this value.
     */
    "model_plan",
    /** An automatic continuation failed in a way that needs a person (its recovery hint). */
    "continuation_failed",
    /** The goal's last `GOAL_CONTINUATION_FAILURE_LIMIT` automatic continuations all failed. */
    "continuation_failure_limit",
  ]),
);

export type SessionGoalPausedReason = z.infer<typeof SessionGoalPausedReason>;

export const SessionGoalContinuationState = /* @__PURE__ */ defineSchema(() =>
  z.enum(["inactive", "scheduled", "running", "blocked", "invariant_broken"]),
);

export type SessionGoalContinuationState = z.infer<typeof SessionGoalContinuationState>;

export const SessionGoalContinuationReason = /* @__PURE__ */ defineSchema(() =>
  z.enum([
    "goal_inactive",
    "wake_pending",
    "continuation_pending",
    "human_work_pending",
    "goal_turn_running",
    "human_turn_running",
    "workstream_paused",
    "approval_required",
    "provider_backpressure",
    "session_cancelled",
    "system_work_pending",
    "held_for_input",
    // Idle backoff: consecutive no-input continuations are paced, and the next
    // evaluation is armed as a delayed workflow wake at `nextAttemptAt`.
    "backoff_pending",
    // The last turn ended with a terminal context-compaction failure, and the
    // input pending at that failure (this goal's own continuation included)
    // stays held until a person or newer input starts another attempt.
    "compaction_failed",
    "missing_obligation",
  ]),
);

export type SessionGoalContinuationReason = z.infer<typeof SessionGoalContinuationReason>;

/**
 * Why a paused goal became active again. `api` is the operator PATCH. The
 * system resumes a `max_auto_continuations` pause when any new external input
 * arrives (a child result, scheduled occurrence, media result, Agent message,
 * Agent Steer, or human/API Send/Steer), and a failed-continuation pause
 * (`continuation_failed`, `continuation_failure_limit`, legacy `model_plan`)
 * only when a person or Agent directs the session (Send/Steer, Agent message
 * or Steer). The cap and failures are not user intent; a
 * `user_pause`/`api`/`agent`/`limits` pause is never auto-resumed.
 */
export const SessionGoalResumedReason = /* @__PURE__ */ defineSchema(() =>
  z.enum(["api", "external_input"]),
);

export type SessionGoalResumedReason = z.infer<typeof SessionGoalResumedReason>;

export const SessionGoalResumedEventPayload = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      goalId: primitives.uuid,
      actor: z.enum(["api", "system"]),
      reason: SessionGoalResumedReason,
      cause: z
        .object({
          kind: primitives.nonEmptyString,
          updateId: primitives.optionalUuid,
          turnId: primitives.optionalUuid,
        })
        .optional(),
    })
    .passthrough(),
);

export type SessionGoalResumedEventPayload = z.infer<typeof SessionGoalResumedEventPayload>;

export const SessionGoalContinuation = /* @__PURE__ */ defineSchema(() =>
  z.object({
    state: SessionGoalContinuationState,
    reason: SessionGoalContinuationReason,
    wakeRevision: primitives.nonnegativeInteger,
    observedRevision: primitives.nonnegativeInteger,
    nextAttemptAt: primitives.string.datetime({ offset: true }).nullable(),
    lastError: primitives.nullableString,
    /**
     * The agent's stated reason for a `held_for_input` hold (`wait_for_input`), so a
     * human can see why the goal is waiting and until when (`nextAttemptAt`).
     * Null for every other state; omitted by older servers.
     */
    holdReason: z.string().nullable().optional(),
  }),
);

export type SessionGoalContinuation = z.infer<typeof SessionGoalContinuation>;

/** New admission pauses are specific; the wire field remains open for older peers. */
export type GoalAdmissionPausedReason =
  | "model_unavailable"
  | "model_policy"
  | "credits"
  | "budget"
  | "usage_limit"
  | "usage_policy"
  | "allowance"
  | "session_usage_limit";

/**
 * Legacy pause reason (#8488) for an automatic continuation refused because no
 * usable model account's plan includes its model. That failure now pauses with
 * `continuation_failed` like every failure that needs a person; existing rows
 * keep this value and resume like it.
 */
export const MODEL_PLAN_GOAL_PAUSED_REASON = "model_plan" as const;

/** Pause reason for an automatic continuation whose failure needs a person. */
export const CONTINUATION_FAILED_GOAL_PAUSED_REASON = "continuation_failed" as const;

/** Pause reason for a run of failed automatic continuations (the backstop). */
export const CONTINUATION_FAILURE_LIMIT_GOAL_PAUSED_REASON = "continuation_failure_limit" as const;

/** Consecutive failed automatic continuations that pause a goal, whatever their code. */
export const GOAL_CONTINUATION_FAILURE_LIMIT = 5;

/** Pause reasons a person's or Agent's directed message resumes (see `SessionGoalResumedReason`). */
export const GOAL_CONTINUATION_FAILURE_PAUSED_REASONS: readonly string[] = [
  CONTINUATION_FAILED_GOAL_PAUSED_REASON,
  CONTINUATION_FAILURE_LIMIT_GOAL_PAUSED_REASON,
  MODEL_PLAN_GOAL_PAUSED_REASON,
];

/**
 * What a failed turn needs to recover, stamped on `turn.failed` as
 * `recoveryHint`: `user` (a person must act; an automatic goal continuation
 * pauses), `reset` (it recovers by itself at `resetsAt`), `automatic` (it
 * may recover by itself; the goal keeps its paced continuation), or `wait`
 * (the turn only waited for model capacity or an account lease and gave up;
 * the goal keeps its paced continuation and the turn does not count toward
 * `GOAL_CONTINUATION_FAILURE_LIMIT`).
 */
export type TurnFailureRecoveryHint = "user" | "reset" | "automatic" | "wait";

const TURN_FAILURE_RECOVERY_HINTS: readonly TurnFailureRecoveryHint[] = [
  "user",
  "reset",
  "automatic",
  "wait",
];

export function isTurnFailureRecoveryHint(value: unknown): value is TurnFailureRecoveryHint {
  return TURN_FAILURE_RECOVERY_HINTS.includes(value as TurnFailureRecoveryHint);
}

/** A `turn.failed` `resetsAt` as a date, or null when absent or not an ISO time. */
export function turnFailureResetsAt(payload: unknown): Date | null {
  const value =
    payload !== null && typeof payload === "object"
      ? (payload as { resetsAt?: unknown }).resetsAt
      : undefined;
  if (typeof value !== "string") return null;
  const time = Date.parse(value);
  return Number.isFinite(time) ? new Date(time) : null;
}

/**
 * The recovery a `turn.failed` payload needs. A failure that stopped the
 * session needs a person. Otherwise an explicit `recoveryHint` from the
 * failure's producer wins, then a known reset time, then the long-standing
 * `recovery: "user_message"` marker; anything else may recover by itself.
 */
export function turnFailureRecoveryHint(
  payload: unknown,
  options: { sessionFailed: boolean },
): TurnFailureRecoveryHint {
  if (options.sessionFailed) return "user";
  const record =
    payload !== null && typeof payload === "object"
      ? (payload as { recoveryHint?: unknown; recovery?: unknown })
      : {};
  if (isTurnFailureRecoveryHint(record.recoveryHint)) return record.recoveryHint;
  if (turnFailureResetsAt(payload)) return "reset";
  return record.recovery === "user_message" ? "user" : "automatic";
}

const GOAL_CONTINUATION_FAILED_SESSION_RATIONALE =
  "The goal's last automatic turn failed and stopped the chat. Send a message to continue.";

const GOAL_CONTINUATION_FAILED_RATIONALE =
  "The goal's last automatic turn failed. Send a message or resume the goal to continue.";

const GOAL_CONTINUATION_FAILED_SUFFIX =
  " The goal is paused until you send a message or resume it.";

/**
 * The rationale a goal shows when its continuation's failure needs a person:
 * the failure's own copy, then how the paused goal continues (failure copy
 * describes the turn, not the goal), within the rationale byte limit.
 */
export function goalContinuationFailedRationale(
  payload: unknown,
  options: { sessionFailed: boolean },
): string {
  if (options.sessionFailed) return GOAL_CONTINUATION_FAILED_SESSION_RATIONALE;
  const error =
    payload !== null && typeof payload === "object"
      ? (payload as { error?: unknown }).error
      : undefined;
  const raw = typeof error === "string" ? error : "";
  // A trailing diagnostic envelope (` ({...json})`, as compaction failures
  // carry) is for operators; the rationale keeps the sentence before it.
  const envelope = raw.indexOf(" ({");
  const sentence = (envelope >= 0 ? raw.slice(0, envelope) : raw).trim();
  if (!sentence) return GOAL_CONTINUATION_FAILED_RATIONALE;
  const copy = `${sentence[0]!.toUpperCase()}${sentence.slice(1)}${/[.!?…]$/.test(sentence) ? "" : "."}`;
  const suffixBytes = sessionGoalUtf8Bytes(GOAL_CONTINUATION_FAILED_SUFFIX);
  if (sessionGoalUtf8Bytes(copy) + suffixBytes <= SESSION_GOAL_RATIONALE_MAX_BYTES) {
    return `${copy}${GOAL_CONTINUATION_FAILED_SUFFIX}`;
  }
  // One pass: keep whole code points up to the budget left for the ellipsis.
  const budget = SESSION_GOAL_RATIONALE_MAX_BYTES - sessionGoalUtf8Bytes("…") - suffixBytes;
  let bounded = "";
  let bytes = 0;
  for (const point of copy) {
    const size = sessionGoalUtf8Bytes(point);
    if (bytes + size > budget) break;
    bounded += point;
    bytes += size;
  }
  return `${bounded.trimEnd()}…${GOAL_CONTINUATION_FAILED_SUFFIX}`;
}

/** The rationale a goal shows when the failure backstop pauses it. */
export const GOAL_CONTINUATION_FAILURE_LIMIT_RATIONALE = `The goal's last ${GOAL_CONTINUATION_FAILURE_LIMIT} automatic turns failed. Send a message or resume the goal to continue.`;

/**
 * The rationale a goal shows while its chat is stopped by a failure. Reads
 * project it for active goals whose failure did not pause them.
 */
export const GOAL_SESSION_FAILED_RATIONALE =
  "The chat stopped after a failed turn. Send a message to continue.";

/**
 * How reads show a goal whose chat a failure stopped. An active goal there
 * cannot continue until someone sends a message, so it reads as paused
 * (`continuation_failed`). New failed continuations pause the goal when they
 * settle; this covers goals that stopped before that and failures settled
 * outside the turn settlement (a pre-claim failure, exhausted worker
 * re-dispatch, or a person's own failed turn). The stored row is unchanged:
 * the next message revives the chat and the goal continues.
 * Only the fields the record already has are replaced.
 */
export function projectGoalStoppedBySessionFailure<
  T extends { status: string; pausedReason?: string | null; rationale?: string | null },
>(goal: T, sessionStatus: string): T {
  if (goal.status !== "active" || sessionStatus !== "failed") return goal;
  return {
    ...goal,
    status: "paused",
    ...("pausedReason" in goal ? { pausedReason: CONTINUATION_FAILED_GOAL_PAUSED_REASON } : {}),
    ...("rationale" in goal ? { rationale: GOAL_SESSION_FAILED_RATIONALE } : {}),
  };
}

/**
 * Whether a failure stopped this goal's chat, so goal Resume cannot continue
 * it: only a message (or Retry) revives the chat. Covers an active goal
 * (read as paused) and one its failed continuation paused.
 */
export function goalStoppedWithFailedChat(
  goal: { status: string; pausedReason?: string | null },
  sessionStatus: string | null | undefined,
): boolean {
  return (
    sessionStatus === "failed" &&
    (goal.status === "active" ||
      (goal.status === "paused" && goal.pausedReason === CONTINUATION_FAILED_GOAL_PAUSED_REASON))
  );
}

export const SessionGoal = /* @__PURE__ */ defineSchema(() =>
  z.object({
    id: primitives.uuid,
    accountId: primitives.uuid,
    workspaceId: primitives.uuid,
    sessionId: primitives.uuid,
    status: SessionGoalStatus,
    text: primitives.string,
    successCriteria: primitives.nullableString,
    rootConstraints: z.array(primitives.nonEmptyString).default([]),
    reportRequirements: SessionGoalReportRequirements.default([]),
    evidence: primitives.nullableString,
    rationale: primitives.nullableString,
    pausedReason: primitives.nullableString,
    createdBy: SessionGoalCreatedBy,
    version: primitives.positiveInteger,
    objectiveRevision: primitives.positiveInteger,
    mutationPolicy: SessionGoalMutationPolicy,
    autoContinuations: primitives.nonnegativeInteger,
    noProgressStreak: primitives.nonnegativeInteger,
    maxAutoContinuations: z.number().int().positive().nullable(),
    metadata: z.record(primitives.string, z.unknown()),
    // Optional for source compatibility with older clients; the API always
    // supplies this authoritative continuation projection.
    continuation: SessionGoalContinuation.optional(),
    createdAt: primitives.string,
    updatedAt: primitives.string,
  }),
);

export type SessionGoal = z.infer<typeof SessionGoal>;

export const GoalSpec = /* @__PURE__ */ defineSchema(() =>
  z.object({
    text: SessionGoalTextWrite,
    successCriteria: SessionGoalSuccessCriteriaWrite.optional(),
    rootConstraints: SessionGoalRootConstraintsWrite.optional(),
    reportRequirements: SessionGoalReportRequirements.optional(),
    maxAutoContinuations: z.number().int().positive().optional(),
    mutationPolicy: SessionGoalMutationPolicy.optional(),
  }),
);

export type GoalSpec = z.infer<typeof GoalSpec>;

export const UpdateSessionGoalRequest = /* @__PURE__ */ defineSchema(() =>
  z.union([
    z.object({
      status: z.enum(["paused", "active"]),
      rationale: SessionGoalRationaleWrite.optional(),
    }),
    z.object({
      text: SessionGoalTextWrite,
      successCriteria: SessionGoalSuccessCriteriaWrite.nullable().optional(),
      rootConstraints: SessionGoalRootConstraintsWrite.optional(),
      mutationPolicy: SessionGoalMutationPolicy.optional(),
      rationale: SessionGoalRationaleWrite,
      expectedObjectiveRevision: primitives.positiveInteger,
    }),
  ]),
);

export type UpdateSessionGoalRequest = z.infer<typeof UpdateSessionGoalRequest>;
