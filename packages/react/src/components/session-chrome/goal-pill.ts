import type { SessionGoal, SessionStatus } from "@opengeni/sdk";
import { formatClockTime } from "../../lib/clock-time";
import type { OpenGeniText } from "../../messages/runtime";
import type { SessionChromeSignalId } from "./types";

export type GoalPillState =
  | "pursuing"
  | "waiting"
  | "scheduled"
  | "session_failed"
  | "blocked"
  | "held"
  | "paused"
  | "invariant_broken"
  | "completed";

const GOAL_LABEL = (t: OpenGeniText): Record<GoalPillState, string> => ({
  pursuing: t("sessionChrome.pursuing"),
  waiting: t("sessionChrome.waiting"),
  scheduled: t("sessionChrome.waiting"),
  blocked: t("sessionChrome.blocked"),
  session_failed: t("sessionChrome.blockedBySessionFailure"),
  held: t("sessionChrome.held"),
  paused: t("sessionChrome.paused"),
  invariant_broken: t("sessionChrome.needsAttention"),
  completed: t("sessionChrome.done"),
});

/**
 * Short pill suffix per `pausedReason`. `max_auto_continuations` is pacing
 * (new input resumes it); `limits` is an unspecified legacy admission gate; `user_pause`/`api` is
 * the human's own override; `agent` is the model declaring it is blocked on a
 * human decision. Unknown or legacy reasons keep the bare "Paused".
 */
const GOAL_PAUSED_REASON_SUFFIX = (t: OpenGeniText): Record<string, string> => ({
  max_auto_continuations: t("sessionChrome.pausedReasonCap"),
  limits: t("sessionChrome.pausedReasonLimits"),
  model_unavailable: t("sessionChrome.pausedReasonModel"),
  model_policy: t("sessionChrome.pausedReasonPolicy"),
  model_plan: t("sessionChrome.pausedReasonPlan"),
  continuation_failed: t("sessionChrome.pausedReasonFailed"),
  continuation_failure_limit: t("sessionChrome.pausedReasonFailures"),
  credits: t("sessionChrome.pausedReasonCredits"),
  budget: t("sessionChrome.pausedReasonBudget"),
  usage_limit: t("sessionChrome.usageLimit"),
  usage_policy: t("sessionChrome.pausedReasonLimits"),
  allowance: t("sessionChrome.pausedReasonAllowance"),
  session_usage_limit: t("sessionChrome.usageLimit"),
  user_pause: t("sessionChrome.pausedReasonManually"),
  api: t("sessionChrome.pausedReasonManually"),
  agent: t("sessionChrome.pausedReasonAgent"),
});

const GOAL_PAUSED_REASON_EXPLANATION = (t: OpenGeniText): Record<string, string> => ({
  max_auto_continuations: t("sessionChrome.pausedAtTheAutomaticContinuation"),
  limits: t("sessionChrome.pausedByAnAdmissionLimit"),
  model_unavailable: t("sessionChrome.theSelectedModelIsUnavailable"),
  model_policy: t("sessionChrome.theSelectedModelIsBlocked"),
  model_plan: t("sessionChrome.noConnectedPlanIncludesThisGoalModel"),
  continuation_failed: t("sessionChrome.pausedAfterAFailedTurn"),
  continuation_failure_limit: t("sessionChrome.pausedAfterRepeatedFailures"),
  credits: t("sessionChrome.insufficientOpengeniCreditsAddCredits"),
  budget: t("sessionChrome.monthlyModelSpendingLimitReached"),
  usage_limit: t("sessionChrome.monthlyAgentRunLimitReached"),
  usage_policy: t("sessionChrome.theApplicationSUsagePolicy"),
  allowance: t("sessionChrome.opengeniUsageAllowanceExhaustedResume"),
  session_usage_limit: t("sessionChrome.pausedAtTheTaskS"),
  user_pause: t("sessionChrome.pausedManuallyByAPerson"),
  api: t("sessionChrome.pausedManuallyByAPerson"),
  agent: t("sessionChrome.pausedByTheAgentIt"),
});

type GoalPillRecord = Pick<SessionGoal, "status" | "pausedReason"> & {
  rationale?: SessionGoal["rationale"];
  continuation?: SessionGoal["continuation"] | null | undefined;
};

/** Pill label, with the pause reason spelled out: "Paused · cap" / "Paused · manually". */
export function sessionChromeGoalPillLabel(
  t: OpenGeniText,
  state: GoalPillState,
  record: GoalPillRecord | null | undefined,
): string {
  if (state !== "paused") return GOAL_LABEL(t)[state];
  const suffix = record?.pausedReason
    ? GOAL_PAUSED_REASON_SUFFIX(t)[record.pausedReason]
    : undefined;
  return suffix ? t("sessionChrome.pausedSuffix", { suffix }) : t("sessionChrome.paused");
}

/**
 * One human sentence explaining WHY the goal is not pursuing right now: the
 * pause reason, the agent's own `wait_for_input` hold (reason + deadline), or the
 * next idle-backoff check time. Null when the state needs no explanation.
 */
export function sessionChromeGoalPillExplanation(
  t: OpenGeniText,
  state: GoalPillState,
  record: GoalPillRecord | null | undefined,
): string | null {
  const continuation = record?.continuation ?? null;
  if (state === "session_failed") {
    return t("sessionChrome.resolveTheSessionFailureThen");
  }
  if (state === "paused") {
    const rationale = record?.rationale?.trim();
    if (rationale) return rationale;
    return record?.pausedReason
      ? (GOAL_PAUSED_REASON_EXPLANATION(t)[record.pausedReason] ?? null)
      : null;
  }
  if (state === "scheduled") {
    return continuation?.nextAttemptAt
      ? t("sessionChrome.continuesAtClocktime", {
          clockTime: formatClockTime(t, continuation.nextAttemptAt),
        })
      : t("sessionChrome.waitingToContinueAutomatically");
  }
  if (state === "waiting" && continuation?.reason === "system_work_pending") {
    return t("sessionChrome.waitingForOtherSessionWork");
  }
  if (state === "blocked" && continuation?.reason === "compaction_failed") {
    return t("sessionChrome.compactionFailedGoalHeld");
  }
  if (state === "held" && continuation?.reason === "held_for_input") {
    const reason = continuation.holdReason?.trim();
    const until = continuation.nextAttemptAt
      ? ` until ${formatClockTime(t, continuation.nextAttemptAt)}`
      : "";
    return t("sessionChrome.waitingForInputValueUntil", {
      value: reason ? `: ${reason}` : "",
      until,
    });
  }
  return null;
}

/**
 * First uncontrolled segment. An existing authoritative queue opens itself
 * when the host did not pick another default; optimistic-only occupancy
 * stays collapsed so a live Send does not shove a drawer under the pointer.
 */
export function sessionChromeInitialActive(input: {
  defaultActive: SessionChromeSignalId | null;
  authoritativeQueuedCount: number;
}): SessionChromeSignalId | null {
  if (input.defaultActive != null) return input.defaultActive;
  return input.authoritativeQueuedCount >= 1 ? "queue" : null;
}

/**
 * Whether idle chrome should offer the queue panel. A dismissed session
 * stays collapsed until occupancy drains. Controlled hosts own this.
 */
export function sessionChromeShouldOfferQueue(input: {
  controlled: boolean;
  active: SessionChromeSignalId | null;
  activityOpen: boolean;
  authoritativeQueuedCount: number;
  suppressed: boolean;
}): boolean {
  return (
    !input.controlled &&
    input.active === null &&
    !input.activityOpen &&
    input.authoritativeQueuedCount >= 1 &&
    !input.suppressed
  );
}

/** Select pill state from the goal's authoritative continuation projection. */
export function sessionChromeGoalPillState(
  goalStatus: "active" | "paused" | "completed",
  continuation: SessionGoal["continuation"] | null | undefined,
  sessionStatus?: SessionStatus,
  pausedReason?: string | null,
): GoalPillState {
  if (goalStatus === "completed") return "completed";
  // A goal a failed continuation paused, in a chat that failure stopped,
  // continues through the chat (a message or Continue), not goal Resume.
  if (
    sessionStatus === "failed" &&
    (goalStatus === "active" || pausedReason === "continuation_failed")
  ) {
    return "session_failed";
  }
  if (goalStatus === "paused") return "paused";
  if (!continuation) return "invariant_broken";
  if (continuation.state === "running") {
    return continuation.reason === "goal_turn_running"
      ? "pursuing"
      : continuation.reason === "human_turn_running"
        ? "waiting"
        : "invariant_broken";
  }
  // `backoff_pending` (idle pacing between consecutive no-input continuations,
  // next evaluation at `nextAttemptAt`) is an ordinary scheduled state.
  if (continuation.state === "scheduled") return "scheduled";
  if (continuation.state === "blocked") {
    if (
      continuation.reason === "human_turn_running" ||
      continuation.reason === "system_work_pending"
    ) {
      return "waiting";
    }
    // `held_for_input` is the agent's own wait_for_input hold (waiting for child
    // results / external input until a deadline); it shares the Held pill.
    return continuation.reason === "workstream_paused" || continuation.reason === "held_for_input"
      ? "held"
      : "blocked";
  }
  return "invariant_broken";
}
