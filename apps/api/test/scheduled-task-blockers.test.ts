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
    chatsNotToNotify?: string[];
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
      ownerSubjectId: "user:55555555-5555-4555-8555-555555555555",
      updatedAt: edited,
      schedule: hourly,
      events: null,
      ...overrides.task,
    },
    review: overrides.review ?? null,
    chatsNotToNotify: overrides.chatsNotToNotify ?? [],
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

  test("runs a newer one replaced neither make nor break a failure streak", () => {
    const replaced = () => run("skipped", { error: "scheduled_replaced_by_newer_run" });
    const failed = () => run("failed", { error: "scheduled_turn_failed" });
    const waiting = Array.from({ length: SCHEDULED_TASK_BLOCKER_STREAK * 2 }, replaced);
    expect(decideScheduledTaskBlocker(facts(waiting))).toMatchObject({ kind: "none" });
    const mixed = Array.from({ length: SCHEDULED_TASK_BLOCKER_STREAK }, () => [
      replaced(),
      failed(),
    ]).flat();
    expect(decideScheduledTaskBlocker(facts(mixed.slice(2)))).toMatchObject({ kind: "none" });
    expect(decideScheduledTaskBlocker(facts(mixed))).toMatchObject({
      kind: "block",
      state: "notified",
      reason: "scheduled_turn_failed",
    });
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
    // Closed for hours, for a day or until there is credit: only the run says which.
    expect(message([failed({ code: "sandbox_compute_unavailable" })])).toContain(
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

  const cardRequired = (overrides: Partial<ScheduledTaskBlockerRun> = {}) =>
    run("failed", {
      error: "scheduled_turn_failed",
      turnFailure: {
        code: "sandbox_card_required",
        recoveryHint: "user",
        waitReason: null,
        refusal: null,
        model: null,
      },
      ...overrides,
    });
  test("a scheduled run stopped for want of a verified card says who can verify one and where", () => {
    // Told, never paused: the next run works once the card is verified.
    expect(
      decideScheduledTaskBlocker(facts([cardRequired()], { task: { schedule: daily } })),
    ).toMatchObject({
      kind: "block",
      state: "notified",
      message:
        "The last scheduled run failed because the organization needs a verified card to use sandboxes. The organization's owner can verify one on the web, under Billing in the organization settings. The schedule keeps trying.",
    });
  });

  test("an event's run stopped for want of a verified card says the same and what became of the event", () => {
    expect(
      decideScheduledTaskBlocker(
        facts([cardRequired({ event: true, sessionId: chatId })], {
          task: { schedule: { type: "manual" }, events: { once: false, completed: false } },
        }),
      ),
    ).toMatchObject({
      kind: "block",
      state: "notified",
      message:
        "The last run failed because the organization needs a verified card to use sandboxes. The organization's owner can verify one on the web, under Billing in the organization settings. It runs again when the next event arrives. The event that started it may not have been handled and isn't tried again.",
    });
  });

  test("a chat its owner can't use never pauses the schedule", () => {
    const unusable = run("failed", {
      error: "scheduled_target_chat_unavailable",
      admissionRefusal: {
        version: 1,
        reason: "scheduled_target_chat_unavailable",
        retryable: false,
      },
    });
    expect(
      decideScheduledTaskBlocker(facts([unusable], { task: { schedule: daily } })),
    ).toMatchObject({ kind: "block", state: "notified" });
  });

  const cardPause =
    "The last 3 scheduled runs failed because the organization needs a verified card to use sandboxes and its free sandbox time is used up. Once the organization's owner has verified one on the web, under Billing in the organization settings, resume the schedule.";
  const usedUp = () => true;
  const onEvents = {
    task: { schedule: { type: "manual" }, events: { once: false, completed: false } },
  };

  test("three runs in a row stopped for want of a verified card pause the schedule once the free time is used up", () => {
    const runs = [run("succeeded"), cardRequired(), cardRequired(), cardRequired()];
    // The owner may already have been told that the runs fail.
    for (const before of [null, review("notified", runs[1]!.id)]) {
      const input = facts(runs, { review: before });
      expect(decideScheduledTaskBlocker(input, usedUp)).toMatchObject({
        kind: "block",
        state: "paused",
        reason: "sandbox_card_required",
        message: cardPause,
        blockedRunId: runs[1]!.id,
        blockedSince: runs[1]!.createdAt,
        reviewedRunId: runs[3]!.id,
        notice: { sessionId: chatId, payload: { title: "Schedule paused itself" } },
      });
      // Time left, unknown, or a caller that can't tell: never paused.
      const other = decideScheduledTaskBlocker(input, () => false);
      expect(other).toEqual(decideScheduledTaskBlocker(input));
      expect(other.kind === "block" ? other.state : other.kind).toBe(before ? "none" : "notified");
    }
  });

  test("an automation started by events pauses the same way and says what happens to events", () => {
    const failed = () => cardRequired({ event: true, sessionId: chatId });
    const decision = decideScheduledTaskBlocker(
      facts([failed(), failed(), failed()], onEvents),
      usedUp,
    );
    expect(decision).toMatchObject({ kind: "block", state: "paused" });
    expect(decision.kind === "block" && decision.message).toBe(
      "The last 3 runs failed because the organization needs a verified card to use sandboxes and its free sandbox time is used up. Once the organization's owner has verified one on the web, under Billing in the organization settings, resume the schedule. Events that arrive while it is paused aren't handled. The 3 events that started them may not have been handled and aren't tried again.",
    );
  });

  test("the free time is asked about only after three card failures in a row since the last edit", () => {
    const other = run("failed", { error: "scheduled_turn_failed" });
    const lookAlike = run("failed", {
      error: "scheduled_turn_failed",
      turnFailure: {
        code: "something_else",
        recoveryHint: "sandbox_card_required",
        waitReason: "sandbox_card_required",
        refusal: "sandbox_card_required",
        model: "sandbox_card_required",
      },
    });
    const two = () => [cardRequired(), cardRequired()];
    const never: Record<string, ScheduledTaskBlockerFacts> = {
      "two failures": facts(two()),
      "a success between": facts([cardRequired(), run("succeeded"), ...two()]),
      "another failure between": facts([cardRequired(), other, ...two()]),
      "another failure last": facts([cardRequired(), ...two(), other]),
      "the code only in other fields": facts([...two(), lookAlike]),
      "a skip between": facts([
        cardRequired(),
        run("skipped", { error: "insufficient_credits" }),
        ...two(),
      ]),
      "a run still going": facts([cardRequired(), ...two(), run("queued")]),
      "one before the last edit or resume": facts([
        cardRequired({ createdAt: new Date(edited.getTime() - 1) }),
        ...two(),
      ]),
      "already paused": facts([cardRequired(), ...two()], { task: { status: "paused" } }),
      deleted: facts([cardRequired(), ...two()], { task: { deleted: true } }),
      "no later run": facts([cardRequired(), ...two()], {
        task: { schedule: { ...hourly, endAt: edited.toISOString() } },
      }),
      "one event only": facts([cardRequired(), ...two()], {
        task: { schedule: { type: "manual" }, events: { once: true, completed: true } },
      }),
    };
    for (const [name, input] of Object.entries(never)) {
      let asked = 0;
      const decision = decideScheduledTaskBlocker(input, () => {
        asked += 1;
        return true;
      });
      expect([name, asked]).toEqual([name, 0]);
      expect([name, decision.kind === "block" && decision.state === "paused"]).toEqual([
        name,
        false,
      ]);
    }
    // A run that only gave way to a newer one is no attempt.
    expect(
      decideScheduledTaskBlocker(
        facts([
          cardRequired(),
          run("skipped", { error: "scheduled_replaced_by_newer_run" }),
          ...two(),
        ]),
        usedUp,
      ),
    ).toMatchObject({ kind: "block", state: "paused", reason: "sandbox_card_required" });
  });

  test("a run a tool server refused says so and what to check, for a schedule and an event", () => {
    const refused = (overrides: Partial<ScheduledTaskBlockerRun> = {}) =>
      run("failed", {
        error: "scheduled_turn_failed",
        turnFailure: {
          code: "mcp_server_access_refused",
          recoveryHint: "user",
          waitReason: null,
          refusal: null,
          model: null,
        },
        ...overrides,
      });
    // Told, never paused: the next run works once the server lets it in.
    expect(
      decideScheduledTaskBlocker(facts([refused()], { task: { schedule: daily } })),
    ).toMatchObject({
      kind: "block",
      state: "notified",
      message:
        "The last scheduled run failed because a tool server it needs refused access. Check the sign-in or permissions for that server. The schedule keeps trying.",
    });
    expect(
      decideScheduledTaskBlocker(
        facts([refused({ event: true, sessionId: chatId })], {
          task: { schedule: { type: "manual" }, events: { once: false, completed: false } },
        }),
      ),
    ).toMatchObject({
      kind: "block",
      state: "notified",
      message:
        "The last run failed because a tool server it needs refused access. Check the sign-in or permissions for that server. It runs again when the next event arrives. The event that started it may not have been handled and isn't tried again.",
    });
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
