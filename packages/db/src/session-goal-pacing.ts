import { and, eq } from "drizzle-orm";
import { GOAL_CONTINUATION_FAILURE_PAUSED_REASONS } from "@opengeni/contracts";
import type { Database } from "./database";
import * as schema from "./schema";

/** Clear a terminal unchanged-input continuation fence after newer goal truth. */
export const SESSION_GOAL_SUPPRESSION_CLEARED = {
  continuationSuppressedTurnId: null,
} as const;
/** The pause reason written when a per-goal or deployment continuation ceiling is reached. */
export const SESSION_GOAL_CAP_PAUSED_REASON = "max_auto_continuations";

/**
 * Input kinds that are a person or Agent directing the session. Besides the
 * ceiling, they resume a goal paused by a failed continuation: the failure
 * needed someone to act, and a directed message is that act. Automated input
 * (child results, scheduled occurrences, media and command results) does not.
 */
const DIRECTED_INPUT_KINDS: readonly string[] = [
  "human_prompt",
  "agent_message",
  "agent_steer_instruction",
];

/**
 * Column reset applied when a goal re-arms: a fresh continuation epoch starts
 * with zero consecutive no-input continuations and no pointer to a
 * pre-pause continuation turn.
 */
export const SESSION_GOAL_CONTINUATION_EPOCH_RESET = {
  autoContinuations: 0,
  noProgressStreak: 0,
  lastContinuationTurnId: null,
  versionAtLastContinuation: null,
} as const;

export type SessionGoalAutoResumeCause = {
  /** The system-update kind that arrived, or `human_prompt` for a Send/Steer. */
  kind: string;
  updateId?: string;
  turnId?: string;
};

export type SessionGoalAutoResumedByExternalInput = {
  goal: typeof schema.sessionGoals.$inferSelect;
  /** `goal.resumed` payload the caller appends at its next session sequence. */
  payload: {
    goalId: string;
    text: string;
    successCriteria?: string;
    version: number;
    objectiveRevision: number;
    mutationPolicy: string;
    actor: "system";
    reason: "external_input";
    cause: SessionGoalAutoResumeCause;
  };
};

/**
 * Resume a goal that the continuation ceiling paused, because new external
 * input arrived, or that a failed continuation paused, because a person or
 * Agent directed the session (`DIRECTED_INPUT_KINDS`). The ceiling
 * (`max_auto_continuations`) is pacing for consecutive no-input
 * continuations, and a failure pause waits for someone to act; neither is
 * user intent. A `user_pause`, `api`, `agent`, or `limits` pause is
 * deliberately left alone and is never resumed here. Every producer of
 * external input calls this: child results, scheduled occurrences, and media
 * results (`addSessionSystemUpdate*`), Agent messages
 * (`sendAgentMessageInTransaction`), Agent Steer
 * (`steerAgentSessionInTransaction`), and human/API Send/Steer
 * (`submitHumanPromptInTransaction`).
 *
 * Lock contract: the caller already holds the canonical event-write prefix
 * and the session row (`FOR NO KEY UPDATE`); this helper then takes the goal
 * row `FOR UPDATE`, the same order every goal tool uses. It mutates only the
 * goal head and returns the `goal.resumed` payload; the caller must append
 * that event at its next session sequence inside the SAME transaction so the
 * goal mutation and its timeline fact remain one session-sequenced commit.
 * Returns null when the session has no goal or this input does not resume its pause.
 */
export async function autoResumeGoalPausedByCapInTransaction(
  tx: Database,
  input: {
    workspaceId: string;
    sessionId: string;
    cause: SessionGoalAutoResumeCause;
    now: Date;
  },
): Promise<SessionGoalAutoResumedByExternalInput | null> {
  const [existing] = await tx
    .select()
    .from(schema.sessionGoals)
    .where(
      and(
        eq(schema.sessionGoals.workspaceId, input.workspaceId),
        eq(schema.sessionGoals.sessionId, input.sessionId),
      ),
    )
    .for("update")
    .limit(1);
  if (
    !existing ||
    existing.status !== "paused" ||
    !(
      existing.pausedReason === SESSION_GOAL_CAP_PAUSED_REASON ||
      (existing.pausedReason !== null &&
        GOAL_CONTINUATION_FAILURE_PAUSED_REASONS.includes(existing.pausedReason) &&
        DIRECTED_INPUT_KINDS.includes(input.cause.kind))
    )
  ) {
    return null;
  }
  const [resumed] = await tx
    .update(schema.sessionGoals)
    .set({
      status: "active",
      rationale: null,
      pausedReason: null,
      version: existing.version + 1,
      continuationWakeRevision: existing.continuationWakeRevision + 1,
      ...SESSION_GOAL_CONTINUATION_EPOCH_RESET,
      ...SESSION_GOAL_SUPPRESSION_CLEARED,
      updatedAt: input.now,
    })
    .where(eq(schema.sessionGoals.id, existing.id))
    .returning();
  if (!resumed) throw new Error(`Session goal not found: ${input.sessionId}`);
  return {
    goal: resumed,
    payload: {
      goalId: resumed.id,
      text: resumed.text,
      ...(resumed.successCriteria ? { successCriteria: resumed.successCriteria } : {}),
      version: resumed.version,
      objectiveRevision: resumed.objectiveRevision,
      mutationPolicy: resumed.mutationPolicy,
      actor: "system",
      reason: "external_input",
      cause: input.cause,
    },
  };
}
