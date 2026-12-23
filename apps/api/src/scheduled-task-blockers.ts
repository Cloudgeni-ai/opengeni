import {
  NOTIFICATION_SUBTITLE_MAX_CHARS,
  platformNotificationOrigin,
  ScheduledTaskScheduleSpec,
  SessionNotificationPostedPayload,
  SessionNotificationWithdrawnPayload,
} from "@opengeni/contracts";
import {
  appendScheduledTaskBlockerNotice,
  dropScheduledTaskBlockerNotice,
  EVENT_WAITS_FOR_RUN_REASON,
  getPendingScheduledTaskBlockerNotice,
  listScheduledTaskBlockerReviews,
  reviewScheduledTaskBlockers,
  type Database,
  type ScheduledTaskBlockerDecision,
  type ScheduledTaskBlockerFacts,
  type ScheduledTaskBlockerRun,
  type ScheduledTaskBlockerTurnFailure,
  type ScheduledTaskHeldEvents,
} from "@opengeni/db";
import { publishDurableSessionEvents, type EventBus } from "@opengeni/events";
import type { Observability } from "@opengeni/observability";
import { errorMessage } from "@opengeni/contracts/values";

/**
 * A schedule must never stay stuck without its owner knowing. After each
 * settled scheduled run:
 *
 * - When the platform knows no later run can start until a person acts (its
 *   chat is paused or gone, a pinned account or other resource it needs is
 *   unavailable, it was refused as non-retryable, or its turn failed in a way
 *   every later run repeats), the schedule pauses itself with that reason and
 *   its owner is told once.
 * - When a run fails or is skipped for a reason that may clear by itself, the
 *   owner is told once and the schedule keeps running. Only a schedule that
 *   runs at least hourly waits for {@link SCHEDULED_TASK_BLOCKER_STREAK} such
 *   runs in a row, so one busy or flaky moment stays quiet; a daily, weekly or
 *   one-time schedule, and a schedule's last run, tell the owner at once.
 * - A run that ended before it worked on its events gave them back, and they
 *   are tried again for 24 hours. While they are, the automation doesn't pause
 *   itself: a cause that needs a person is told at once, once, and one that
 *   may pass is told only for the events whose 24 hours are over. Those wait
 *   for a person, and the automation then pauses itself if nothing else is
 *   tried again and the same cause still stops every run. A run-once
 *   automation's run that stays open that long is such a cause that may pass.
 *
 * The notice is withdrawn when a later run succeeds or a person resumes,
 * pauses or deletes the schedule. Only scheduled (not manual) runs count, and
 * only runs since the schedule was last edited or resumed.
 */
export const SCHEDULED_TASK_BLOCKER_STREAK = 3;

/** Schedules running at least this often tolerate a short streak before telling. */
export const SCHEDULED_TASK_FREQUENT_INTERVAL_SECONDS = 3_600;

const SETTLED = new Set(["succeeded", "failed", "skipped"]);

/**
 * A `skip` schedule that starts a new chat per run is skipped because its
 * previous run's chat is paused with that run unfinished. It never clears by
 * itself, so the owner is told on the first such skip, however often the
 * schedule runs; the schedule keeps its place and runs again once that chat is
 * resumed and finishes, or is stopped.
 */
const SCHEDULED_PREVIOUS_RUN_PAUSED = "scheduled_previous_run_paused";

type Blocker = { reason: string; text: string };

const RESUME = "then resume the schedule.";

/** A blocker's text for an automation that isn't paused. */
function withoutResume(text: string): string {
  return text.replace(`, ${RESUME}`, ".");
}

/** The reason of a notice that is only about events nobody can tell the fate of. */
const EVENTS_UNDECIDED = "scheduled_events_undecided";

/**
 * The person a schedule runs as no longer holds the exact access it was saved
 * with (their organization membership changed, was suspended, or they left the
 * workspace). Every run is refused until they save it again, which approves it
 * with the access they hold now.
 */
// The same refusal covers an owner who left the workspace or organization, who
// can never save it again: the people who can still act are told what is left.
const OWNER_ACCESS_CHANGED_TEXT = `The access it was saved with has changed, so every run is refused. Its owner can open it and save it to approve it with their current access, ${RESUME} If its owner has left, it can't run as them again: someone else can set it up as theirs, or delete it.`;

const NON_RETRYABLE_REFUSAL_TEXT: Record<string, string> = {
  scheduled_authority_unavailable: OWNER_ACCESS_CHANGED_TEXT,
  machine_target_unavailable: `The machine it runs on is no longer available. Choose another machine or reconnect this one, ${RESUME}`,
  machine_enrollment_inactive: `The machine it runs on is disconnected. Reconnect the machine, ${RESUME}`,
  rig_version_unavailable: `Its rig has no usable version. Publish a rig version or edit the schedule, ${RESUME}`,
  scheduled_model_unavailable: `Its model isn't available to it: the model was removed, or only a personal account its runs can't use serves it. Edit the schedule to choose another model, ${RESUME}`,
};

const RETRYABLE_REFUSAL_TEXT: Record<string, string> = {
  machine_enrollment_inactive: "the machine it runs on is disconnected",
  insufficient_credits: "the workspace is out of credits",
  allowance_exhausted: "the usage allowance is used up",
  monthly_model_cost_limit: "the monthly model cost limit was reached",
  monthly_agent_run_limit: "the monthly run limit was reached",
  session_usage_limit: "the schedule reached its usage limit",
  account_denied: "the organization can't run agents after a review",
};

/**
 * A run whose turn failed in a way every later run repeats until a person
 * acts, from the turn's own failure (recorded on the run since 2074).
 *
 * Only a failure its producer marks as needing a person (`recoveryHint`
 * `user`) and that a later run repeats qualifies. Today that is a placement
 * that found no subscription whose plan includes the model
 * (`subscription_account_refused` with refusal `entitlement` and the model
 * named, see `subscriptionCoreCodexPlanBlockedFailure`): it is raised only
 * when no account waits for a reset, so it repeats on every later run until
 * someone changes the model or connects a plan that includes it. A refusal
 * from the one account a turn ran on names no model: that account is set
 * aside and a later run may be placed on another, or waits for one. Quota,
 * rate limits and lost leases clear by themselves and are never here.
 */
function turnFailureHardBlocker(failure: ScheduledTaskBlockerTurnFailure): Blocker | null {
  if (
    failure.recoveryHint === "user" &&
    failure.code === "subscription_account_refused" &&
    failure.refusal === "entitlement" &&
    failure.model
  ) {
    return {
      reason: "subscription_plan_excludes_model",
      text: `Its model isn't in the plan of any subscription it can use. Choose another model or connect a subscription whose plan includes it, ${RESUME}`,
    };
  }
  return null;
}

/** What stopped a turn, as "the run failed because …", and what a person can do about it. */
type FailureText = { cause: string; fix: string };

const RECONNECT_OR_CHOOSE = "Reconnect the account or choose another model for it.";
const CONNECT_OR_CHOOSE = "Connect another account or choose another model for it.";

const ACCOUNT_REFUSAL_TEXT: Record<string, FailureText> = {
  sign_in: { cause: "its model account needs a new sign-in", fix: RECONNECT_OR_CHOOSE },
  forbidden: {
    cause: "its model account refused the request",
    fix: "Check that account or choose another model for it.",
  },
  entitlement: {
    cause: "its model account's plan doesn't include the model",
    fix: "Choose another model for it or connect an account whose plan includes the model.",
  },
  access_lost: {
    cause: "it isn't allowed to use the model account it was given",
    fix: "Choose another model for it. A scheduled or event run can't use anyone's personal account in a shared workspace.",
  },
};

const CAPACITY_FAILURE_TEXT: Record<string, FailureText> = {
  pinned_account_disabled: {
    cause: "the model account it is set to use is turned off",
    fix: "Turn that account on or choose another one.",
  },
  pinned_account_unavailable: {
    cause: "the model account it is set to use had no capacity",
    fix: "Choose another account or let it use any connected account.",
  },
  pinned_account_ineligible: {
    cause: "the model account it is set to use can't run this model",
    fix: "Choose another account or another model for it.",
  },
  no_eligible_capacity: {
    cause: "no connected account had capacity for its model",
    fix: CONNECT_OR_CHOOSE,
  },
  model_not_allowed: {
    cause: "no connected account may run its model",
    fix: "Choose another model for it or change the accounts' model settings.",
  },
  codex_relogin_required: {
    cause: "its Codex account needs a new sign-in",
    fix: RECONNECT_OR_CHOOSE,
  },
  codex_plan_no_capacity: {
    cause: "no connected ChatGPT plan can run its model",
    fix: CONNECT_OR_CHOOSE,
  },
};

const TURN_FAILURE_TEXT: Record<string, FailureText> = {
  subscription_account_refused: {
    cause: "its model account can't be used",
    fix: "Check that account or choose another model for it.",
  },
  subscription_capacity_unavailable: {
    cause: "no model account was available",
    fix: CONNECT_OR_CHOOSE,
  },
  subscription_failover_exhausted: {
    cause: "none of the model accounts it tried could finish the work",
    fix: "Check the connected accounts or choose another model for it.",
  },
  codex_usage_limit_reached: {
    cause: "its model account has no usage left",
    fix: "Wait for the usage to reset or choose another model for it.",
  },
  codex_included_usage_exhausted: {
    cause: "its model account has no usage left",
    fix: "Wait for the usage to reset or choose another model for it.",
  },
  provider_billing_error: {
    cause: "its model provider reported a billing problem",
    fix: "Check billing with that provider or choose another model for it.",
  },
};

/** Plain words for a turn's failure, or null for one this release doesn't word. */
function turnFailureText(
  failure: ScheduledTaskBlockerTurnFailure | null | undefined,
): FailureText | null {
  if (!failure) return null;
  return (
    (failure.code === "subscription_account_refused"
      ? ACCOUNT_REFUSAL_TEXT[failure.refusal ?? ""]
      : failure.code === "subscription_capacity_unavailable"
        ? CAPACITY_FAILURE_TEXT[failure.waitReason ?? ""]
        : undefined) ??
    TURN_FAILURE_TEXT[failure.code] ??
    null
  );
}

/**
 * What became of the events these runs used up, or nothing when none did. One
 * that failed under way may have done part of the work. Events that came back
 * from their run are told of while they are tried again, or once they aren't.
 */
function eventsText(runs: readonly ScheduledTaskBlockerRun[]): string {
  const used = runs.filter((run) => run.event && !run.gaveBack);
  const count = used.length;
  if (count === 0) return "";
  const started = used.some((run) => run.error === "scheduled_turn_failed");
  if (count === 1) {
    return started
      ? " The event that started it may not have been handled and isn't tried again."
      : " The event that started it wasn't handled and isn't tried again.";
  }
  return started
    ? ` The ${count} events that started them may not have been handled and aren't tried again.`
    : ` The ${count} events that started them weren't handled and aren't tried again.`;
}

/**
 * How many failed or skipped runs in a row the owner can afford to wait for
 * after `run`, and whether a later run is due at all. Unknown or unparseable
 * specs tell at once. Repeating event triggers keep an automation running
 * after its schedule's last run, and a run-once automation that completed has
 * no later run whatever its schedule says.
 */
export function scheduledTaskBlockerCadence(
  schedule: unknown,
  run: Pick<ScheduledTaskBlockerRun, "createdAt">,
  events: ScheduledTaskBlockerFacts["task"]["events"] = null,
): { streak: number; laterRuns: boolean } {
  if (events?.once && events.completed) return { streak: 1, laterRuns: false };
  const cadence = scheduleCadence(schedule, run);
  return events && !events.once ? { ...cadence, laterRuns: true } : cadence;
}

function scheduleCadence(
  schedule: unknown,
  run: Pick<ScheduledTaskBlockerRun, "createdAt">,
): { streak: number; laterRuns: boolean } {
  const parsed = ScheduledTaskScheduleSpec.safeParse(schedule);
  if (!parsed.success) return { streak: 1, laterRuns: true };
  const spec = parsed.data;
  if (spec.type === "once") return { streak: 1, laterRuns: false };
  if (spec.type !== "interval") return { streak: 1, laterRuns: true };
  const laterRuns =
    spec.endAt === undefined ||
    run.createdAt.getTime() + spec.everySeconds * 1_000 <= Date.parse(spec.endAt);
  return {
    streak:
      laterRuns && spec.everySeconds <= SCHEDULED_TASK_FREQUENT_INTERVAL_SECONDS
        ? SCHEDULED_TASK_BLOCKER_STREAK
        : 1,
    laterRuns,
  };
}

/** A blocker no later run can get past until a person acts, or null. */
export function scheduledRunHardBlocker(
  task: Pick<ScheduledTaskBlockerFacts["task"], "runMode">,
  run: ScheduledTaskBlockerRun,
): Blocker | null {
  if (run.admissionDiagnostic) {
    return {
      reason: "connection_account_unavailable",
      text: `A connected account it needs can no longer be used. Reconnect that account or refresh the schedule's access, ${RESUME}`,
    };
  }
  if (run.admissionRefusal && !run.admissionRefusal.retryable) {
    const reason = run.admissionRefusal.reason;
    return {
      reason,
      text:
        NON_RETRYABLE_REFUSAL_TEXT[reason] ??
        `Every run is refused before it starts (${reason}). Fix that, ${RESUME}`,
    };
  }
  switch (run.error) {
    case "scheduled_session_paused":
      return {
        reason: run.error,
        text: `Its chat is paused, so no run can start there. Resume the chat, ${RESUME}`,
      };
    case "session_cancelled":
      // A run that starts a new chat each time is not blocked by one ended chat.
      return task.runMode === "new_session_per_run"
        ? null
        : {
            reason: run.error,
            text: `The chat it runs in has ended, so no run can start there. Point the schedule at another chat or let it start a new chat each run, ${RESUME}`,
          };
    case "scheduled_target_session_unavailable":
      return {
        reason: run.error,
        text: `The chat it runs in no longer exists. Point the schedule at another chat or let it start a new chat each run, ${RESUME}`,
      };
    case "scheduled_model_unavailable":
      return { reason: run.error, text: NON_RETRYABLE_REFUSAL_TEXT.scheduled_model_unavailable! };
    // Its chat can't be started with an agent that is gone, or that became
    // Only me where the run isn't its owner's Only me chat; no later run can.
    case "scheduled_agent_unavailable":
      return {
        reason: run.error,
        text: `Its agent was deleted or is no longer shared. Choose another agent, ${RESUME}`,
      };
    // The database admission and claim fences refuse every run of a task
    // revision whose saved owner authority no longer holds. That stays true
    // for every later run until a person saves the schedule again.
    case "scheduled_run_authority_proof_rejected":
    case "scheduled_causal_membership_changed":
      return { reason: run.error, text: OWNER_ACCESS_CHANGED_TEXT };
    case "scheduled_turn_failed":
      return run.turnFailure ? turnFailureHardBlocker(run.turnFailure) : null;
    default:
      return null;
  }
}

/** Whether the schedule itself, events aside, has another run after this one. */
function scheduleRunsAgain(schedule: unknown, run: Pick<ScheduledTaskBlockerRun, "createdAt">) {
  const parsed = ScheduledTaskScheduleSpec.safeParse(schedule);
  if (parsed.success && parsed.data.type === "manual") return false;
  return scheduleCadence(schedule, run).laterRuns;
}

/** What starts the runs a streak message speaks of. */
type StreakStarts = { events: boolean; eventsRepeat: boolean; scheduleRepeats: boolean };

function streakBlocker(
  streak: readonly ScheduledTaskBlockerRun[],
  laterRuns: boolean,
  starts: StreakStarts,
): Blocker {
  const count = streak.length;
  // Runs an automation with events starts aren't all "scheduled" to its owner.
  const kind = starts.events ? "" : "scheduled ";
  const runs = count === 1 ? `The last ${kind}run was` : `The last ${count} ${kind}runs were`;
  const keepsTrying = !laterRuns
    ? "It has no more runs scheduled."
    : starts.eventsRepeat && starts.scheduleRepeats
      ? "It runs again at its next scheduled time or event."
      : starts.eventsRepeat
        ? "It runs again when the next event arrives."
        : "The schedule keeps trying.";
  // A chat parked on a model account (for example a Codex plan out of usage
  // or no longer connected) stays busy until capacity returns or the chat
  // moves to another model. The newest skip must still say so: an older wait
  // followed by plain busy skips means the chat has moved on.
  if (
    streak[0]?.error === "scheduled_session_waiting_capacity" &&
    streak.every(
      (run) =>
        run.error === "scheduled_session_waiting_capacity" ||
        run.error === "scheduled_session_not_idle",
    )
  ) {
    return {
      reason: "scheduled_session_waiting_capacity",
      text: `${runs} skipped because its chat is waiting for a model account, such as a Codex plan with no usage left or none connected. Pick another model in that chat to continue it. ${keepsTrying}`,
    };
  }
  // The previous run's chat is paused with that run unfinished. Only a person
  // ends that: resuming the chat lets the run finish, stopping it frees the
  // schedule. The newest skip says so; older busy skips were the same chat.
  if (
    streak[0]?.error === SCHEDULED_PREVIOUS_RUN_PAUSED &&
    streak.every(
      (run) =>
        run.error === SCHEDULED_PREVIOUS_RUN_PAUSED || run.error === "scheduled_session_not_idle",
    )
  ) {
    return {
      reason: SCHEDULED_PREVIOUS_RUN_PAUSED,
      text: `${runs} skipped because the previous run's chat is paused with that run unfinished. Resume that chat or stop its run, and new runs start again. ${keepsTrying}`,
    };
  }
  if (streak.every((run) => run.error === "scheduled_session_not_idle")) {
    return {
      reason: "scheduled_session_not_idle",
      text: `${runs} skipped because its chat was still busy with earlier work. Check whether that chat is stuck. ${keepsTrying}`,
    };
  }
  if (streak.every((run) => run.error === "scheduled_workspace_paused")) {
    return {
      reason: "scheduled_workspace_paused",
      text: `${runs} skipped because the workspace's agent activity was paused. ${
        laterRuns ? "Runs start again once the workspace is resumed." : keepsTrying
      }`,
    };
  }
  const refusal = streak[0]?.admissionRefusal;
  if (
    refusal?.retryable &&
    streak.every(
      (run) => run.admissionRefusal?.retryable && run.admissionRefusal.reason === refusal.reason,
    )
  ) {
    return {
      reason: refusal.reason,
      text: `${runs} skipped because ${
        RETRYABLE_REFUSAL_TEXT[refusal.reason] ?? `they were refused (${refusal.reason})`
      }. ${laterRuns ? "Runs start again once that clears." : keepsTrying}`,
    };
  }
  const latest = streak[0]!;
  const failure = turnFailureText(latest.turnFailure);
  if (failure) {
    return {
      reason: latest.error ?? latest.status,
      text: `${
        count === 1
          ? `The last ${kind}run failed because`
          : `The last ${count} ${kind}runs failed or were skipped, the latest because`
      } ${failure.cause}. ${failure.fix} ${keepsTrying}`,
    };
  }
  return {
    reason: latest.error ?? latest.status,
    text: `${
      count === 1
        ? `The last ${kind}run failed or was skipped.`
        : `The last ${count} ${kind}runs failed or were skipped.`
    } Open the latest run to see why. ${keepsTrying}`,
  };
}

export function scheduledTaskBlockerNoticeKey(taskId: string): string {
  return `schedule-${taskId}`;
}

/**
 * The origin of a schedule's owner notice, from what its review recorded.
 * Set when the notice is delivered rather than kept in the stored notice, so
 * a notice stored by one release can be delivered by another.
 */
export function scheduledTaskBlockerNoticeOrigin(
  taskId: string,
  blocker: { state: "notified" | "paused"; reason: string | null; taskName: string | null },
) {
  return platformNotificationOrigin(
    blocker.state === "paused" ? "schedule_paused" : "schedule_blocked",
    {
      taskId,
      taskName: blocker.taskName?.trim() ?? "",
      reason: blocker.reason ?? "unknown",
    },
  );
}

function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1).trimEnd()}…`;
}

function notice(
  facts: ScheduledTaskBlockerFacts,
  run: Pick<ScheduledTaskBlockerRun, "id" | "sessionId" | "createdAt">,
  state: "notified" | "paused",
  blocker: Blocker,
): Extract<ScheduledTaskBlockerDecision, { kind: "block" }>["notice"] {
  // The chat the owner opens from the notice: the blocked run's own, else the
  // chat the schedule runs in, else the most recent run's.
  const sessionId =
    run.sessionId ??
    facts.task.reusableSessionId ??
    facts.runs.find((candidate) => candidate.sessionId !== null)?.sessionId ??
    null;
  if (!sessionId) return null;
  const key = scheduledTaskBlockerNoticeKey(facts.task.id);
  const payload = SessionNotificationPostedPayload.parse({
    key,
    title: state === "paused" ? "Schedule paused itself" : "Schedule needs attention",
    subtitle: clip(facts.task.name.trim() || "Scheduled task", NOTIFICATION_SUBTITLE_MAX_CHARS),
    body:
      state === "paused"
        ? `${blocker.text} It stays paused until someone resumes it.`
        : blocker.text,
    urgency: "normal",
    replaced: false,
  });
  return { sessionId, key, payload };
}

function withEvents<B extends Blocker | null>(
  blocker: B,
  runs: readonly ScheduledTaskBlockerRun[],
): B {
  return blocker && { ...blocker, text: `${blocker.text}${eventsText(runs)}` };
}

const NOTHING_HELD: ScheduledTaskHeldEvents = {
  retrying: 0,
  waiting: 0,
  untold: 0,
  reason: null,
  undecided: 0,
};

/** Why the last attempt for a held event ended, for a cause that isn't a hard blocker. */
function lastAttemptText(
  reason: string | null,
  latest: ScheduledTaskBlockerRun | undefined,
): string {
  const failure = latest?.error === reason ? turnFailureText(latest?.turnFailure) : null;
  if (failure) return `The last attempt failed because ${failure.cause}. ${failure.fix}`;
  if (reason === "scheduled_workspace_paused") {
    return "The last attempt was skipped because the workspace's agent activity was paused.";
  }
  const refusal = RETRYABLE_REFUSAL_TEXT[reason ?? ""];
  return refusal
    ? `The last attempt was skipped because ${refusal}.`
    : "The last attempt couldn't start.";
}

/**
 * Tell the owner about events whose 24 hours are over: only a person can start
 * them now. Told once while some of them wait; more of them only change the
 * count the automation shows.
 */
function waitingEventsDecision(
  facts: ScheduledTaskBlockerFacts,
  held: ScheduledTaskHeldEvents,
  hardCause: Blocker | null,
  latest: ScheduledTaskBlockerRun | undefined,
): ScheduledTaskBlockerDecision {
  const { review } = facts;
  const waitsForRun = held.reason === EVENT_WAITS_FOR_RUN_REASON;
  const about = (waitsForRun ? held.openRun : null) ?? latest;
  // Without any run to point at, the automation itself still shows them.
  if (!about) return { kind: "none", reviewedRunId: null, eventsTold: true };
  // What an earlier run ended with isn't what holds these events back.
  const hard = waitsForRun ? null : hardCause;
  const sameCause = hard !== null && latest?.error === held.reason;
  const pauses = sameCause && held.retrying === 0;
  const one = held.waiting === 1;
  const events = `${
    one
      ? "1 event wasn't handled within 24 hours and isn't tried again by itself."
      : `${held.waiting} events weren't handled within 24 hours and aren't tried again by themselves.`
  } ${pauses ? "Once the automation is on again, you can" : "Open the automation to"} run or dismiss ${one ? "it" : "them"}${pauses ? " there" : ""}.`;
  const cause = waitsForRun
    ? "This automation runs once, and its run was still open."
    : sameCause
      ? pauses
        ? hard.text
        : withoutResume(hard.text)
      : lastAttemptText(held.reason, latest);
  const blocker = {
    reason: hard?.reason ?? held.reason ?? latest?.error ?? latest?.status ?? "unknown",
    text: `${cause} ${events}`,
  };
  const state = pauses ? "paused" : "notified";
  const known = held.waiting > held.untold;
  if (!pauses && known && review?.state === "notified" && review.blockedRunId) {
    return {
      kind: "block",
      state,
      reason: review.reason ?? blocker.reason,
      message: blocker.text,
      blockedRunId: review.blockedRunId,
      blockedSince: review.blockedSince ?? about.createdAt,
      reviewedRunId: null,
      notice: null,
      eventsTold: true,
    };
  }
  return {
    kind: "block",
    state,
    reason: blocker.reason,
    message: blocker.text,
    blockedRunId: about.id,
    blockedSince: about.createdAt,
    // Unless it pauses, the latest run is still judged by itself.
    reviewedRunId: pauses ? about.id : null,
    notice: notice(facts, about, state, blocker),
    requireInboxNotice: true,
    eventsTold: true,
  };
}

/** Add to a decision that nobody can tell whether some events were handled. */
function withUndecidedEvents(
  facts: ScheduledTaskBlockerFacts,
  undecided: number,
  decision: ScheduledTaskBlockerDecision,
): ScheduledTaskBlockerDecision {
  // A notice is withdrawn first; these events are told at the next review.
  if (decision.kind === "clear") return decision;
  const latest = facts.runs[0]!;
  // Its own text already says that the event may not have been handled.
  if (decision.kind === "block" && latest.event && !latest.gaveBack) {
    return { ...decision, eventsTold: true };
  }
  const text =
    undecided === 1
      ? "1 event may not have been handled: the chat it ran in can't be checked, so it isn't tried again."
      : `${undecided} events may not have been handled: the chats they ran in can't be checked, so they aren't tried again.`;
  if (decision.kind === "none" && facts.review?.reason === EVENTS_UNDECIDED) {
    return { ...decision, eventsTold: true };
  }
  const blocker = {
    reason: decision.kind === "block" ? decision.reason : EVENTS_UNDECIDED,
    text: decision.kind === "block" ? `${decision.message} ${text}` : text,
  };
  const state = decision.kind === "block" ? decision.state : "notified";
  return {
    kind: "block",
    state,
    reason: blocker.reason,
    message: blocker.text,
    blockedRunId: decision.kind === "block" ? decision.blockedRunId : latest.id,
    blockedSince: decision.kind === "block" ? decision.blockedSince : latest.createdAt,
    reviewedRunId: decision.reviewedRunId,
    notice: notice(facts, latest, state, blocker),
    requireInboxNotice: true,
    eventsTold: true,
  };
}

/** The pure review of one schedule's newest settled scheduled run and the events it holds. */
export function decideScheduledTaskBlocker(
  facts: ScheduledTaskBlockerFacts,
): ScheduledTaskBlockerDecision {
  const undecided = facts.held?.undecided ?? 0;
  const decision = decideWithoutUndecidedEvents(facts);
  if (undecided === 0 || facts.task.status !== "active" || facts.task.deleted) return decision;
  return facts.runs.length === 0
    ? decision.kind === "block"
      ? decision
      : { kind: "none", reviewedRunId: null, eventsTold: true }
    : withUndecidedEvents(facts, undecided, decision);
}

function decideWithoutUndecidedEvents(
  facts: ScheduledTaskBlockerFacts,
): ScheduledTaskBlockerDecision {
  const held = facts.held ?? NOTHING_HELD;
  const { task, review, runs } = facts;
  const blocked = review !== null && review.state !== "clear";
  // A person acted: resumed a self-paused schedule, or paused or deleted one
  // they were told about. Keep the reviewed run; a new one is reviewed next.
  if (task.deleted) return blocked ? { kind: "clear", reviewedRunId: null } : none(null);
  if (review?.state === "paused" && task.status === "active") {
    return { kind: "clear", reviewedRunId: null };
  }
  if (review?.state === "notified" && task.status !== "active") {
    return { kind: "clear", reviewedRunId: null };
  }
  if (task.status !== "active") return none(null);
  const latest = runs[0];
  // Runs before the last edit or resume say nothing about the schedule now.
  const current = (run: ScheduledTaskBlockerRun) => run.createdAt >= task.updatedAt;
  const hardCause = latest && current(latest) ? scheduledRunHardBlocker(task, latest) : null;
  if (held.untold > 0) return waitingEventsDecision(facts, held, hardCause, latest);
  if (!latest || !SETTLED.has(latest.status) || latest.id === review?.reviewedRunId) {
    return none(null);
  }
  if (latest.status === "succeeded") {
    // Events only a person can start keep their notice until one does.
    return review?.state === "notified" && held.waiting === 0
      ? { kind: "clear", reviewedRunId: latest.id }
      : none(latest.id);
  }
  const hard = withEvents(hardCause, [latest]);
  if (hard && (latest.gaveBack || held.retrying > 0)) {
    if (review?.state === "notified" && review.reason === hard.reason) return none(latest.id);
    const told = {
      reason: hard.reason,
      text: `${withoutResume(hard.text)} Its waiting events are tried again for up to 24 hours, so they are handled once that is fixed.`,
    };
    return {
      kind: "block",
      state: "notified",
      reason: told.reason,
      message: told.text,
      blockedRunId: latest.id,
      blockedSince: latest.createdAt,
      reviewedRunId: latest.id,
      notice: notice(facts, latest, "notified", told),
    };
  }
  if (hard) {
    return {
      kind: "block",
      state: "paused",
      reason: hard.reason,
      message: hard.text,
      blockedRunId: latest.id,
      blockedSince: latest.createdAt,
      reviewedRunId: latest.id,
      notice: notice(facts, latest, "paused", hard),
    };
  }
  // It may pass, and its events are tried again until then.
  if (review?.state === "notified" || latest.gaveBack) return none(latest.id);
  const cadence = scheduledTaskBlockerCadence(task.schedule, latest, task.events);
  const streak: ScheduledTaskBlockerRun[] = [];
  for (const run of runs) {
    if (!SETTLED.has(run.status) || run.status === "succeeded" || !current(run)) break;
    streak.push(run);
  }
  if (streak.length < cadence.streak && latest.error !== SCHEDULED_PREVIOUS_RUN_PAUSED) {
    return none(latest.id);
  }
  const soft = withEvents(
    streakBlocker(streak, cadence.laterRuns, {
      events: Boolean(task.events),
      eventsRepeat: Boolean(task.events && !task.events.once),
      scheduleRepeats: scheduleRunsAgain(task.schedule, latest),
    }),
    streak,
  );
  const first = streak.at(-1)!;
  return {
    kind: "block",
    state: "notified",
    reason: soft.reason,
    message: soft.text,
    blockedRunId: first.id,
    blockedSince: first.createdAt,
    reviewedRunId: latest.id,
    notice: notice(facts, latest, "notified", soft),
  };
}

function none(reviewedRunId: string | null): ScheduledTaskBlockerDecision {
  return { kind: "none", reviewedRunId };
}

type Dependencies = {
  db: Database;
  bus: EventBus;
  observability?: Pick<Observability, "error"> | undefined;
};

function sessionMissing(error: unknown): boolean {
  return error instanceof Error && /^Session not found: /u.test(error.message);
}

/**
 * Post or withdraw the owner notice a review left pending. Every API process
 * runs this, so the notice is taken and written in one transaction: exactly
 * one of them posts it.
 */
export async function deliverScheduledTaskBlockerNotice(
  deps: Dependencies,
  workspaceId: string,
  taskId: string,
): Promise<void> {
  const pending = await getPendingScheduledTaskBlockerNotice(deps.db, workspaceId, taskId);
  if (!pending) return;
  const event =
    pending.pending === "post"
      ? {
          type: "session.notification.posted" as const,
          payload: SessionNotificationPostedPayload.parse({
            ...pending.payload,
            ...(pending.blocker
              ? { origin: scheduledTaskBlockerNoticeOrigin(taskId, pending.blocker) }
              : {}),
          }),
        }
      : {
          type: "session.notification.withdrawn" as const,
          payload: SessionNotificationWithdrawnPayload.parse({ key: pending.key }),
        };
  try {
    const appended = await appendScheduledTaskBlockerNotice(deps.db, workspaceId, taskId, pending, [
      event,
    ]);
    await publishDurableSessionEvents(deps.bus, workspaceId, pending.sessionId, appended);
  } catch (error) {
    // A deleted chat cannot carry the notice; the schedule page still shows why.
    if (!sessionMissing(error)) throw error;
    await dropScheduledTaskBlockerNotice(deps.db, workspaceId, taskId, pending);
  }
}

/**
 * The owner ran or dismissed the events that waited for them, so the notice
 * about them goes at once. If the cause is still there, the next attempt says
 * so again.
 */
export async function withdrawAnsweredHeldEventsNotice(
  deps: Dependencies,
  workspaceId: string,
  taskId: string,
): Promise<void> {
  try {
    const { noticePending } = await reviewScheduledTaskBlockers(
      deps.db,
      workspaceId,
      taskId,
      ({ review, runs }) =>
        review?.state === "notified"
          ? { kind: "clear", reviewedRunId: runs[0]?.id ?? null }
          : { kind: "none", reviewedRunId: null },
    );
    if (noticePending) await deliverScheduledTaskBlockerNotice(deps, workspaceId, taskId);
  } catch (error) {
    // The events are answered either way; a later review clears the notice.
    deps.observability?.error("Held events notice could not be withdrawn", {
      taskId,
      error: errorMessage(error),
    });
  }
}

/** One bounded pass over schedules with a run to review or a notice to deliver. */
/** True when some review failed or the page was full: more may be due now. */
export async function reviewScheduledTaskBlockerInventory(deps: Dependencies): Promise<boolean> {
  const candidates = await listScheduledTaskBlockerReviews(deps.db);
  let failed = false;
  for (const candidate of candidates) {
    try {
      await reviewScheduledTaskBlockers(
        deps.db,
        candidate.workspace_id,
        candidate.id,
        decideScheduledTaskBlocker,
      );
      await deliverScheduledTaskBlockerNotice(deps, candidate.workspace_id, candidate.id);
    } catch (error) {
      failed = true;
      deps.observability?.error("Scheduled task blocker review will retry", {
        taskId: candidate.id,
        error: errorMessage(error),
      });
    }
  }
  return failed || candidates.length >= 32;
}
