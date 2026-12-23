import { describe, expect, test } from "bun:test";
import type { ScheduledTaskBlockerFacts, ScheduledTaskBlockerRun } from "@opengeni/db";
import {
  decideScheduledTaskBlocker,
  scheduledTaskBlockerCadence,
  SCHEDULED_TASK_BLOCKER_STREAK,
} from "../src/scheduled-task-blockers";

const taskId = "11111111-1111-4111-8111-111111111111";
const chatId = "22222222-2222-4222-8222-222222222222";
const edited = new Date("2026-10-01T00:00:00Z");
const hourly = { type: "interval", everySeconds: 3_600 };
const daily = { type: "calendar", hour: 7, minute: 0, timeZone: "Europe/Oslo" };

let sequence = 0;
function run(
  status: string,
  overrides: Partial<ScheduledTaskBlockerRun> = {},
): ScheduledTaskBlockerRun {
  sequence += 1;
  return {
    id: `00000000-0000-4000-8000-${String(sequence).padStart(12, "0")}`,
    status,
    error: null,
    admissionRefusal: null,
    admissionDiagnostic: null,
    sessionId: null,
    createdAt: new Date(edited.getTime() + sequence * 60_000),
    ...overrides,
  };
}

function facts(
  runs: ScheduledTaskBlockerRun[],
  overrides: {
    task?: Partial<ScheduledTaskBlockerFacts["task"]>;
    review?: ScheduledTaskBlockerFacts["review"];
    held?: Partial<NonNullable<ScheduledTaskBlockerFacts["held"]>>;
  } = {},
): ScheduledTaskBlockerFacts {
  return {
    task: {
      id: taskId,
      accountId: "33333333-3333-4333-8333-333333333333",
      workspaceId: "44444444-4444-4444-8444-444444444444",
      name: "Morning review",
      status: "active",
      deleted: false,
      runMode: "reusable_session",
      reusableSessionId: chatId,
      updatedAt: edited,
      schedule: hourly,
      events: null,
      ...overrides.task,
    },
    review: overrides.review ?? null,
    held: { retrying: 0, waiting: 0, untold: 0, reason: null, undecided: 0, ...overrides.held },
    // Newest first, like the database read.
    runs: [...runs].reverse(),
  };
}

function review(
  state: "clear" | "notified" | "paused",
  reviewedRunId: string | null,
): NonNullable<ScheduledTaskBlockerFacts["review"]> {
  return {
    reviewedRunId,
    state,
    reason: state === "clear" ? null : "scheduled_session_not_idle",
    message: state === "clear" ? null : "…",
    blockedRunId: state === "clear" ? null : reviewedRunId,
    blockedSince: state === "clear" ? null : edited,
    noticeSessionId: state === "clear" ? null : chatId,
    noticeKey: state === "clear" ? null : `schedule-${taskId}`,
    noticePending: null,
  };
}

describe("decideScheduledTaskBlocker", () => {
  test("a paused chat pauses the schedule and tells the owner in that chat", () => {
    const blocked = run("skipped", { error: "scheduled_session_paused" });
    const decision = decideScheduledTaskBlocker(facts([run("succeeded"), blocked]));
    expect(decision).toMatchObject({
      kind: "block",
      state: "paused",
      reason: "scheduled_session_paused",
      blockedRunId: blocked.id,
      reviewedRunId: blocked.id,
      notice: { sessionId: chatId, key: `schedule-${taskId}` },
    });
    if (decision.kind !== "block") throw new Error("expected a block");
    expect(decision.message).toContain("Resume the chat, then resume the schedule.");
    expect(decision.notice?.payload).toMatchObject({
      title: "Schedule paused itself",
      subtitle: "Morning review",
      urgency: "normal",
    });
  });

  test("an unavailable pinned account or a non-retryable refusal pauses at once", () => {
    const account = run("failed", {
      error: "connection_account_unavailable",
      admissionDiagnostic: { version: 1, reason: "selected_account_unavailable", accounts: [] },
    });
    expect(decideScheduledTaskBlocker(facts([account]))).toMatchObject({
      kind: "block",
      state: "paused",
      reason: "connection_account_unavailable",
    });
    const machine = run("failed", {
      error: "machine_enrollment_inactive",
      admissionRefusal: { reason: "machine_enrollment_inactive", retryable: false },
    });
    expect(decideScheduledTaskBlocker(facts([machine]))).toMatchObject({
      kind: "block",
      state: "paused",
      reason: "machine_enrollment_inactive",
    });
  });

  test("an owner whose saved access changed pauses at once and is told to save it again", () => {
    // The admission fence refuses the run, or the claim fence fails it after
    // admission; both hold for every later run of the same saved revision.
    for (const error of [
      "scheduled_run_authority_proof_rejected",
      "scheduled_causal_membership_changed",
    ]) {
      const refused = run("failed", { error });
      const decision = decideScheduledTaskBlocker(facts([run("succeeded"), refused]));
      expect(decision).toMatchObject({ kind: "block", state: "paused", reason: error });
      if (decision.kind !== "block") throw new Error("expected a block");
      expect(decision.message).toContain("The access it was saved with has changed");
      expect(decision.message).toContain("open it and save it");
      // An owner who left can never save it again; the others are told what is left.
      expect(decision.message).toContain(
        "If its owner has left, it can't run as them again: someone else can set it up as theirs, or delete it.",
      );
    }
    const refusal = run("failed", {
      error: "scheduled_authority_unavailable",
      admissionRefusal: { reason: "scheduled_authority_unavailable", retryable: false },
    });
    const decision = decideScheduledTaskBlocker(facts([refusal]));
    if (decision.kind !== "block") throw new Error("expected a block");
    expect(decision.message).toContain("open it and save it");
  });

  test("a deleted or no longer shared agent pauses at once and says to choose another", () => {
    const refused = run("failed", { error: "scheduled_agent_unavailable" });
    const decision = decideScheduledTaskBlocker(facts([run("succeeded"), refused]));
    expect(decision).toMatchObject({
      kind: "block",
      state: "paused",
      reason: "scheduled_agent_unavailable",
      message:
        "Its agent was deleted or is no longer shared. Choose another agent, then resume the schedule.",
    });
  });

  test("one ended chat does not block a schedule that starts a new chat each run", () => {
    const ended = run("skipped", { error: "session_cancelled", sessionId: chatId });
    expect(
      decideScheduledTaskBlocker(
        facts([ended], { task: { runMode: "new_session_per_run", reusableSessionId: null } }),
      ),
    ).toEqual({ kind: "none", reviewedRunId: ended.id });
    expect(decideScheduledTaskBlocker(facts([ended]))).toMatchObject({
      kind: "block",
      state: "paused",
      reason: "session_cancelled",
    });
  });

  test("transient failures notify only after a streak, and never pause", () => {
    const busy = Array.from({ length: SCHEDULED_TASK_BLOCKER_STREAK }, () =>
      run("skipped", { error: "scheduled_session_not_idle" }),
    );
    expect(decideScheduledTaskBlocker(facts(busy.slice(0, -1)))).toMatchObject({ kind: "none" });
    const decision = decideScheduledTaskBlocker(facts([run("succeeded"), ...busy]));
    expect(decision).toMatchObject({
      kind: "block",
      state: "notified",
      reason: "scheduled_session_not_idle",
      blockedRunId: busy[0]!.id,
      reviewedRunId: busy.at(-1)!.id,
      notice: { payload: { title: "Schedule needs attention" } },
    });
    if (decision.kind !== "block") throw new Error("expected a block");
    expect(decision.message).toContain("The last 3 scheduled runs were skipped");
  });

  test("a previous run's paused chat tells the owner at once, in that chat, and only once", () => {
    const previousChat = "55555555-5555-4555-8555-555555555555";
    const newChatEachRun = {
      task: {
        runMode: "new_session_per_run" as const,
        reusableSessionId: null,
        schedule: { type: "interval", everySeconds: 300 },
      },
    };
    const previous = run("succeeded", { sessionId: previousChat });
    const first = run("skipped", { error: "scheduled_previous_run_paused" });
    // A frequent schedule does not wait for a streak: a Pause never clears by itself.
    const decision = decideScheduledTaskBlocker(facts([previous, first], newChatEachRun));
    expect(decision).toMatchObject({
      kind: "block",
      state: "notified",
      reason: "scheduled_previous_run_paused",
      blockedRunId: first.id,
      reviewedRunId: first.id,
      notice: {
        sessionId: previousChat,
        key: `schedule-${taskId}`,
        payload: { title: "Schedule needs attention" },
      },
    });
    if (decision.kind !== "block") throw new Error("expected a block");
    expect(decision.message).toContain("previous run's chat is paused with that run unfinished");
    expect(decision.message).toContain("Resume that chat or stop its run");
    // Later fires skip the same way and stay quiet: the owner was told once.
    const notified = { ...newChatEachRun, review: review("notified", first.id) };
    const later: ScheduledTaskBlockerRun[] = [];
    for (let fire = 0; fire < 3; fire += 1) {
      later.push(run("skipped", { error: "scheduled_previous_run_paused" }));
      expect(decideScheduledTaskBlocker(facts([previous, first, ...later], notified))).toEqual({
        kind: "none",
        reviewedRunId: later.at(-1)!.id,
      });
    }
    // The chat was resumed and finished: the next run starts and the notice goes.
    const ok = run("succeeded", { sessionId: "66666666-6666-4666-8666-666666666666" });
    expect(decideScheduledTaskBlocker(facts([previous, first, ...later, ok], notified))).toEqual({
      kind: "clear",
      reviewedRunId: ok.id,
    });
  });

  test("runs skipped while the chat waits for a model account name the fix", () => {
    const waiting = Array.from({ length: SCHEDULED_TASK_BLOCKER_STREAK }, (_, index) =>
      run("skipped", {
        // The run that parked the chat may have skipped only as busy.
        error: index === 0 ? "scheduled_session_not_idle" : "scheduled_session_waiting_capacity",
      }),
    );
    const decision = decideScheduledTaskBlocker(facts([run("succeeded"), ...waiting]));
    expect(decision).toMatchObject({
      kind: "block",
      state: "notified",
      reason: "scheduled_session_waiting_capacity",
    });
    if (decision.kind !== "block") throw new Error("expected a block");
    expect(decision.message).toContain("waiting for a model account");
    expect(decision.message).toContain("Pick another model in that chat");
  });

  test("an older model-account wait followed by plain busy skips is not named", () => {
    const skipped = Array.from({ length: SCHEDULED_TASK_BLOCKER_STREAK }, (_, index) =>
      run("skipped", {
        error: index === 0 ? "scheduled_session_waiting_capacity" : "scheduled_session_not_idle",
      }),
    );
    const decision = decideScheduledTaskBlocker(facts([run("succeeded"), ...skipped]));
    if (decision.kind !== "block") throw new Error("expected a block");
    expect(decision.reason).not.toBe("scheduled_session_waiting_capacity");
    expect(decision.message).not.toContain("waiting for a model account");
  });

  test("a turn no subscription plan can run pauses at once, even after the owner was told", () => {
    const planBlocked = {
      code: "subscription_account_refused",
      recoveryHint: "user" as const,
      waitReason: null,
      refusal: "entitlement",
      model: "gpt-5.5",
    };
    const failed = run("failed", { error: "scheduled_turn_failed", turnFailure: planBlocked });
    const decision = decideScheduledTaskBlocker(facts([run("succeeded"), failed]));
    expect(decision).toMatchObject({
      kind: "block",
      state: "paused",
      reason: "subscription_plan_excludes_model",
      blockedRunId: failed.id,
      notice: { payload: { title: "Schedule paused itself" } },
    });
    if (decision.kind !== "block") throw new Error("expected a block");
    expect(decision.message).toBe(
      "Its model isn't in the plan of any subscription it can use. Choose another model or connect a subscription whose plan includes it, then resume the schedule.",
    );
    // An owner already told about earlier failed runs is told again, now that
    // the run says only a person can fix it.
    const earlier = run("failed", { error: "scheduled_turn_failed" });
    const later = run("failed", { error: "scheduled_turn_failed", turnFailure: planBlocked });
    expect(
      decideScheduledTaskBlocker(
        facts([earlier, later], {
          task: { schedule: daily },
          review: review("notified", earlier.id),
        }),
      ),
    ).toMatchObject({ kind: "block", state: "paused", reason: "subscription_plan_excludes_model" });
  });

  test("a turn failure that may clear by itself never pauses the schedule", () => {
    const user = { recoveryHint: "user" as const, waitReason: null };
    for (const turnFailure of [
      // The one account it ran on refused; a later run may get another.
      { ...user, code: "subscription_account_refused", refusal: "entitlement", model: null },
      { ...user, code: "subscription_account_refused", refusal: "sign_in", model: null },
      { ...user, code: "subscription_account_refused", refusal: "forbidden", model: null },
      { ...user, code: "subscription_account_refused", refusal: "access_lost", model: null },
      { ...user, code: "codex_plan_entitlement", refusal: null, model: "gpt-5.5" },
      // Its producer does not say a person must act.
      {
        code: "subscription_account_refused",
        recoveryHint: null,
        waitReason: null,
        refusal: "entitlement",
        model: "gpt-5.5",
      },
      {
        code: "codex_usage_limit_reached",
        recoveryHint: "reset" as const,
        waitReason: null,
        refusal: null,
        model: null,
      },
      {
        code: "provider_rate_limited",
        recoveryHint: "wait" as const,
        waitReason: "rate_limited",
        refusal: null,
        model: null,
      },
    ]) {
      const failed = run("failed", { error: "scheduled_turn_failed", turnFailure });
      expect(
        decideScheduledTaskBlocker(
          facts([run("succeeded"), failed], { task: { schedule: daily } }),
        ),
      ).toMatchObject({ kind: "block", state: "notified" });
      expect(decideScheduledTaskBlocker(facts([run("succeeded"), failed]))).toMatchObject({
        kind: "none",
      });
    }
  });

  test("a failed run's notice says what stopped it, what to do and what became of its event", () => {
    const failed = (
      turnFailure: Partial<NonNullable<ScheduledTaskBlockerRun["turnFailure"]>> & { code: string },
      overrides: Partial<ScheduledTaskBlockerRun> = {},
    ) =>
      run("failed", {
        error: "scheduled_turn_failed",
        turnFailure: {
          recoveryHint: "user",
          waitReason: null,
          refusal: null,
          model: null,
          ...turnFailure,
        },
        ...overrides,
      });
    const message = (runs: ScheduledTaskBlockerRun[], task = {}) => {
      const decision = decideScheduledTaskBlocker(
        facts(runs, { task: { schedule: { type: "manual" }, ...task } }),
      );
      expect(decision).toMatchObject({ kind: "block" });
      if (decision.kind !== "block") throw new Error("expected a block");
      // The chat's notice, the inbox and the automation page say the same.
      expect(String(decision.notice?.payload.body)).toStartWith(decision.message);
      return decision.message;
    };
    const events = { events: { once: false, completed: false } };
    expect(
      message(
        [
          failed(
            { code: "subscription_account_refused", refusal: "access_lost" },
            { event: true, sessionId: chatId },
          ),
        ],
        events,
      ),
    ).toBe(
      "The last run failed because it isn't allowed to use the model account it was given. Choose another model for it. A scheduled or event run can't use anyone's personal account in a shared workspace. It runs again when the next event arrives. The event that started it may not have been handled and isn't tried again.",
    );
    expect(
      message([
        failed({ code: "subscription_capacity_unavailable", waitReason: "no_eligible_capacity" }),
      ]),
    ).toContain("failed because no connected account had capacity for its model. Connect another");
    // A refusal or reason a newer worker added still reads as its general cause.
    expect(message([failed({ code: "subscription_account_refused", refusal: "new" })])).toContain(
      "because its model account can't be used.",
    );
    // A failure this release doesn't word keeps the general text, never the code.
    expect(message([failed({ code: "something_new" })])).toContain(
      "Open the latest run to see why.",
    );
    // A run refused before it started did nothing with its event, paused or not.
    expect(
      message(
        [
          run("failed", {
            error: "scheduled_model_unavailable",
            admissionRefusal: { reason: "scheduled_model_unavailable", retryable: false },
            event: true,
            sessionId: chatId,
          }),
        ],
        events,
      ),
    ).toEndWith("The event that started it wasn't handled and isn't tried again.");
  });

  test("a daily, weekly or one-time schedule tells the owner on its first failed run", () => {
    for (const schedule of [
      daily,
      { ...daily, daysOfWeek: ["MONDAY"] },
      { type: "interval", everySeconds: 86_400 },
    ]) {
      const failed = run("failed", { error: "scheduled_turn_failed" });
      const decision = decideScheduledTaskBlocker(
        facts([run("succeeded"), failed], { task: { schedule } }),
      );
      expect(decision).toMatchObject({
        kind: "block",
        state: "notified",
        blockedRunId: failed.id,
        reviewedRunId: failed.id,
        notice: { payload: { title: "Schedule needs attention" } },
      });
      if (decision.kind !== "block") throw new Error("expected a block");
      expect(decision.message).toBe(
        "The last scheduled run failed or was skipped. Open the latest run to see why. The schedule keeps trying.",
      );
    }
    const once = run("failed", { error: "scheduled_turn_failed" });
    const decision = decideScheduledTaskBlocker(
      facts([once], {
        task: {
          schedule: {
            type: "once",
            runAt: once.createdAt.toISOString(),
            timeZone: "UTC",
          },
        },
      }),
    );
    expect(decision).toMatchObject({ kind: "block", state: "notified" });
    if (decision.kind !== "block") throw new Error("expected a block");
    expect(decision.message).toContain("It has no more runs scheduled.");
  });

  test("a frequent schedule's last run before its end tells the owner at once", () => {
    const failed = run("failed", { error: "scheduled_turn_failed" });
    const endAt = new Date(failed.createdAt.getTime() + 30_000).toISOString();
    expect(scheduledTaskBlockerCadence({ ...hourly, endAt }, failed)).toEqual({
      streak: 1,
      laterRuns: false,
    });
    expect(
      scheduledTaskBlockerCadence(
        {
          ...hourly,
          endAt: new Date(failed.createdAt.getTime() + 3_600_000).toISOString(),
        },
        failed,
      ),
    ).toEqual({ streak: SCHEDULED_TASK_BLOCKER_STREAK, laterRuns: true });
    expect(scheduledTaskBlockerCadence({ type: "unknown" }, failed)).toEqual({
      streak: 1,
      laterRuns: true,
    });
    expect(
      decideScheduledTaskBlocker(facts([failed], { task: { schedule: { ...hourly, endAt } } })),
    ).toMatchObject({
      kind: "block",
      state: "notified",
      reviewedRunId: failed.id,
    });
  });

  test("event triggers decide whether runs follow: repeating ones keep going, a finished once-automation stops", () => {
    const failed = run("failed", { error: "scheduled_turn_failed" });
    const manual = { type: "manual" };
    const spent = { type: "once", runAt: edited.toISOString(), timeZone: "UTC" };
    const message = (schedule: unknown, events: ScheduledTaskBlockerFacts["task"]["events"]) => {
      const decision = decideScheduledTaskBlocker(facts([failed], { task: { schedule, events } }));
      if (decision.kind !== "block") throw new Error("expected a block");
      return decision.message;
    };
    expect(message(manual, { once: true, completed: true })).toBe(
      "The last run failed or was skipped. Open the latest run to see why. It has no more runs scheduled.",
    );
    expect(message(daily, { once: true, completed: true })).toContain(
      "It has no more runs scheduled.",
    );
    expect(message(manual, { once: false, completed: false })).toContain(
      "It runs again when the next event arrives.",
    );
    expect(message(manual, { once: false, completed: false })).toBe(
      "The last run failed or was skipped. Open the latest run to see why. It runs again when the next event arrives.",
    );
    expect(message(spent, { once: false, completed: false })).toContain(
      "It runs again when the next event arrives.",
    );
    expect(message(spent, null)).toContain("It has no more runs scheduled.");
    // A schedule that runs again alongside repeating events keeps both, and its schedule.
    expect(message(daily, { once: false, completed: false })).toBe(
      "The last run failed or was skipped. Open the latest run to see why. It runs again at its next scheduled time or event.",
    );
    expect(message(daily, null)).toBe(
      "The last scheduled run failed or was skipped. Open the latest run to see why. The schedule keeps trying.",
    );
    // Repeating triggers keep a frequent schedule's tolerance for a short streak.
    expect(scheduledTaskBlockerCadence(hourly, failed, { once: false, completed: false })).toEqual({
      streak: SCHEDULED_TASK_BLOCKER_STREAK,
      laterRuns: true,
    });
  });

  test("a paused workspace is told, not a self-pause: the schedule keeps its place", () => {
    const skipped = run("skipped", { error: "scheduled_workspace_paused" });
    const decision = decideScheduledTaskBlocker(facts([skipped], { task: { schedule: daily } }));
    expect(decision).toMatchObject({
      kind: "block",
      state: "notified",
      reason: "scheduled_workspace_paused",
    });
    if (decision.kind !== "block") throw new Error("expected a block");
    expect(decision.message).toBe(
      "The last scheduled run was skipped because the workspace's agent activity was paused. Runs start again once the workspace is resumed.",
    );
  });

  test("a streak before the last edit or resume does not count", () => {
    const old = Array.from({ length: SCHEDULED_TASK_BLOCKER_STREAK }, () =>
      run("failed", { error: "scheduled_turn_failed" }),
    );
    const decision = decideScheduledTaskBlocker(
      facts(old, { task: { updatedAt: new Date(old[1]!.createdAt.getTime() + 1) } }),
    );
    expect(decision).toEqual({ kind: "none", reviewedRunId: old.at(-1)!.id });
  });

  test("an already notified streak stays quiet until a run succeeds, then the notice goes", () => {
    const failed = run("failed", { error: "scheduled_turn_failed" });
    expect(
      decideScheduledTaskBlocker(facts([failed], { review: review("notified", "x") })),
    ).toEqual({ kind: "none", reviewedRunId: failed.id });
    const ok = run("succeeded");
    expect(
      decideScheduledTaskBlocker(facts([failed, ok], { review: review("notified", failed.id) })),
    ).toEqual({ kind: "clear", reviewedRunId: ok.id });
  });

  test("a person resuming, pausing or deleting the schedule clears its blocker", () => {
    const blocked = run("skipped", { error: "scheduled_session_paused" });
    expect(
      decideScheduledTaskBlocker(facts([blocked], { review: review("paused", blocked.id) })),
    ).toEqual({ kind: "clear", reviewedRunId: null });
    expect(
      decideScheduledTaskBlocker(
        facts([blocked], { task: { status: "paused" }, review: review("notified", blocked.id) }),
      ),
    ).toEqual({ kind: "clear", reviewedRunId: null });
    expect(
      decideScheduledTaskBlocker(
        facts([blocked], {
          task: { status: "paused", deleted: true },
          review: review("paused", blocked.id),
        }),
      ),
    ).toEqual({ kind: "clear", reviewedRunId: null });
  });

  test("a reviewed, unsettled or manually paused run is left alone", () => {
    const blocked = run("skipped", { error: "scheduled_session_paused" });
    expect(
      decideScheduledTaskBlocker(facts([blocked], { review: review("clear", blocked.id) })),
    ).toEqual({ kind: "none", reviewedRunId: null });
    expect(decideScheduledTaskBlocker(facts([blocked, run("dispatched")]))).toEqual({
      kind: "none",
      reviewedRunId: null,
    });
    expect(decideScheduledTaskBlocker(facts([blocked], { task: { status: "paused" } }))).toEqual({
      kind: "none",
      reviewedRunId: null,
    });
  });

  test("without any chat to carry it, the blocker is still recorded", () => {
    const blocked = run("failed", {
      error: "scheduled_model_unavailable",
      admissionRefusal: { reason: "scheduled_model_unavailable", retryable: false },
    });
    expect(
      decideScheduledTaskBlocker(
        facts([blocked], { task: { runMode: "new_session_per_run", reusableSessionId: null } }),
      ),
    ).toMatchObject({ kind: "block", state: "paused", notice: null });
  });
});

describe("events that came back from their run", () => {
  const events = { once: false, completed: false };
  const listening = { schedule: { type: "manual" }, events, runMode: "new_session_per_run" };
  const gaveBack = (error: string, overrides: Partial<ScheduledTaskBlockerRun> = {}) =>
    run("failed", { error, event: true, gaveBack: true, ...overrides });
  const refusedModel = () =>
    gaveBack("scheduled_model_unavailable", {
      admissionRefusal: { reason: "scheduled_model_unavailable", retryable: false },
    });
  const told = (reason: string, runId: string) => ({ ...review("notified", runId), reason });
  const block = (decision: ReturnType<typeof decideScheduledTaskBlocker>) => {
    if (decision.kind !== "block") throw new Error(`expected a block, got ${decision.kind}`);
    return decision;
  };

  test("a cause that needs a person is told at once, once, and nothing pauses while events are tried", () => {
    const first = refusedModel();
    const decision = block(
      decideScheduledTaskBlocker(facts([first], { task: listening, held: { retrying: 1 } })),
    );
    expect(decision).toMatchObject({ state: "notified", reviewedRunId: first.id });
    expect(decision.message).toContain("choose another model.");
    expect(decision.message).toContain("tried again for up to 24 hours");
    expect(decision.message).not.toContain("resume the schedule");
    expect(decision.message).not.toContain("isn't tried again");
    const again = refusedModel();
    expect(
      decideScheduledTaskBlocker(
        facts([first, again], {
          task: listening,
          held: { retrying: 2 },
          review: told("scheduled_model_unavailable", first.id),
        }),
      ),
    ).toEqual({ kind: "none", reviewedRunId: again.id });
    // Another cause is told too.
    expect(
      decideScheduledTaskBlocker(
        facts([first, gaveBack("scheduled_agent_unavailable")], {
          task: listening,
          held: { retrying: 2 },
          review: told("scheduled_model_unavailable", first.id),
        }),
      ),
    ).toMatchObject({ kind: "block", reason: "scheduled_agent_unavailable" });
  });

  test("a cause that may pass is told only when the events' 24 hours are over", () => {
    const skipped = run("skipped", {
      error: "scheduled_workspace_paused",
      event: true,
      gaveBack: true,
    });
    expect(
      decideScheduledTaskBlocker(facts([skipped], { task: listening, held: { retrying: 1 } })),
    ).toEqual({ kind: "none", reviewedRunId: skipped.id });
    const over = block(
      decideScheduledTaskBlocker(
        facts([skipped], {
          task: listening,
          held: { waiting: 2, untold: 2, reason: "scheduled_workspace_paused" },
          review: review("clear", skipped.id),
        }),
      ),
    );
    expect(over).toMatchObject({ state: "notified", eventsTold: true, requireInboxNotice: true });
    expect(over.message).toBe(
      "The last attempt was skipped because the workspace's agent activity was paused. 2 events weren't handled within 24 hours and aren't tried again by themselves. Open the automation to run or dismiss them.",
    );
  });

  test("more waiting events change the count without telling the owner again", () => {
    const latest = refusedModel();
    const decision = block(
      decideScheduledTaskBlocker(
        facts([latest], {
          task: listening,
          held: { retrying: 1, waiting: 3, untold: 1, reason: "scheduled_model_unavailable" },
          review: told("scheduled_model_unavailable", latest.id),
        }),
      ),
    );
    expect(decision).toMatchObject({ notice: null, eventsTold: true, reviewedRunId: null });
    expect(decision.message).toContain("3 events weren't handled");
  });

  test("it pauses itself only when nothing is tried any more and the same cause is still there", () => {
    const over = { waiting: 1, untold: 1, reason: "scheduled_model_unavailable" };
    const latest = refusedModel();
    const paused = block(
      decideScheduledTaskBlocker(facts([latest], { task: listening, held: over })),
    );
    expect(paused).toMatchObject({ state: "paused", reviewedRunId: latest.id });
    expect(paused.message).toContain("Once the automation is on again, you can run or dismiss it");
    for (const other of [
      facts([latest], { task: listening, held: { ...over, retrying: 1 } }),
      facts([refusedModel(), run("succeeded")], { task: listening, held: over }),
      facts([refusedModel()], { task: { ...listening, updatedAt: new Date() }, held: over }),
    ]) {
      expect(block(decideScheduledTaskBlocker(other)).state).toBe("notified");
    }
  });

  test("events held back by a run that stays open are told once, about that run", () => {
    const once = { ...listening, events: { once: true, completed: false } };
    const openRun = { id: run("running").id, sessionId: chatId, createdAt: edited };
    const held = { waiting: 2, untold: 2, reason: "scheduled_run_still_open", openRun };
    // Also when nobody can tell what became of another event.
    expect(
      block(decideScheduledTaskBlocker(facts([], { task: once, held: { ...held, undecided: 1 } })))
        .blockedRunId,
    ).toBe(openRun.id);
    // A run by hand isn't among the reviewed ones; an earlier refusal isn't the cause.
    for (const runs of [[], [refusedModel()]]) {
      const decision = block(decideScheduledTaskBlocker(facts(runs, { task: once, held })));
      expect(decision).toMatchObject({
        state: "notified",
        reason: "scheduled_run_still_open",
        blockedRunId: openRun.id,
        reviewedRunId: null,
        requireInboxNotice: true,
        eventsTold: true,
      });
      expect(decision.notice?.sessionId).toBe(chatId);
      expect(decision.message).toBe(
        "This automation runs once, and its run was still open. 2 events weren't handled within 24 hours and aren't tried again by themselves. Open the automation to run or dismiss them.",
      );
    }
  });

  test("a success keeps the notice while events wait for a person", () => {
    const failed = refusedModel();
    const succeeded = run("succeeded", { event: true });
    const after = (waiting: number) =>
      decideScheduledTaskBlocker(
        facts([failed, succeeded], {
          task: listening,
          held: { waiting },
          review: told("scheduled_model_unavailable", failed.id),
        }),
      );
    expect(after(1)).toEqual({ kind: "none", reviewedRunId: succeeded.id });
    expect(after(0)).toEqual({ kind: "clear", reviewedRunId: succeeded.id });
  });

  test("events whose chat can't be checked are told as maybe not handled", () => {
    const succeeded = run("succeeded", { event: true });
    const decision = block(
      decideScheduledTaskBlocker(facts([succeeded], { task: listening, held: { undecided: 1 } })),
    );
    expect(decision).toMatchObject({ state: "notified", eventsTold: true });
    expect(decision.message).toStartWith("1 event may not have been handled");
  });
});
