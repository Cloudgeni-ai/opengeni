import { describe, expect, test } from "bun:test";
import { createObservability } from "@opengeni/observability";
import { testSettings } from "@opengeni/testing/settings";
import {
  initializeWorkerOutcomeMetrics,
  recordWorkerDeathRecoveryMetrics,
} from "../src/observability-metrics/worker-outcomes";
import {
  recordCreditBalanceGauges,
  recordCreditLedgerTotalsCheck,
  recordSessionTurnCreditTotalsCheck,
  sampleAccountIds,
  recordVerifiedSignupTrialDeploymentFlagGauge,
  recordManagedAuthNewSignupsSwitchGauge,
  recordVerifiedSignupTrialSwitchGauge,
} from "../src/observability-metrics/accounts";
import { TurnLifecycleMetrics } from "../src/observability-metrics/turn-lifecycle";

describe("turn lifecycle metrics", () => {
  test("start and finish update inflight gauges and terminal totals", async () => {
    let now = 1_000;
    const observability = createObservability(testSettings(), {
      component: "worker",
      now: () => now,
    });
    const tracker = new TurnLifecycleMetrics(observability, {
      now: () => now,
      refreshIntervalMs: 60_000,
    });

    tracker.start({ attemptId: "attempt-1" });
    now = 4_000;
    tracker.refreshGauges();

    let metrics = await observability.prometheusMetrics();
    expect(metrics).toContain(
      "# HELP opengeni_turns_inflight Current number of in-flight physical agent-turn attempts in this worker process.",
    );
    expect(metrics).toContain(
      "# HELP opengeni_turn_oldest_inflight_age_seconds Age in seconds of the oldest in-flight physical agent-turn attempt in this worker process.",
    );
    expect(metrics).toContain(
      "# HELP opengeni_turn_oldest_no_progress_age_seconds Seconds since durable progress for the least recently progressing in-flight physical agent-turn attempt.",
    );
    expect(metrics).toMatch(/opengeni_turns_inflight\{[^}]*\} 1/);
    expect(metrics).toMatch(/opengeni_turn_oldest_inflight_age_seconds\{[^}]*\} 3/);
    expect(metrics).toMatch(/opengeni_turn_oldest_no_progress_age_seconds\{[^}]*\} 3/);

    tracker.progress({ attemptId: "attempt-1" });
    now = 6_000;
    tracker.refreshGauges();
    metrics = await observability.prometheusMetrics();
    expect(metrics).toMatch(/opengeni_turn_oldest_inflight_age_seconds\{[^}]*\} 5/);
    expect(metrics).toMatch(/opengeni_turn_oldest_no_progress_age_seconds\{[^}]*\} 2/);

    tracker.finish({ attemptId: "attempt-1", outcome: "completed" });

    metrics = await observability.prometheusMetrics();
    expect(metrics).toMatch(/opengeni_turns_inflight\{[^}]*\} 0/);
    expect(metrics).toMatch(/opengeni_turn_oldest_no_progress_age_seconds\{[^}]*\} 0/);
    expect(metrics).toContain("opengeni_turns_total");
    expect(metrics).toContain('outcome="completed"');
    expect(metrics).toContain("opengeni_turn_duration_seconds_bucket");
  });

  test("keeps replacement attempts independent and clears unclassified predecessors", async () => {
    let now = 1_000;
    const observability = createObservability(testSettings(), {
      component: "worker",
      now: () => now,
    });
    const tracker = new TurnLifecycleMetrics(observability, {
      now: () => now,
      refreshIntervalMs: 60_000,
    });

    tracker.start({ attemptId: "attempt-1" });
    now = 5_000;
    tracker.start({ attemptId: "attempt-2" });
    now = 6_000;
    tracker.progress({ attemptId: "attempt-2" });

    // Failure settlement may itself fail after the durable control plane has
    // replaced the attempt. Physical activity finalization must still remove
    // only that predecessor without erasing the live replacement.
    tracker.finish({ attemptId: "attempt-1", outcome: null });
    now = 8_000;
    tracker.refreshGauges();

    let metrics = await observability.prometheusMetrics();
    expect(metrics).toMatch(/opengeni_turns_inflight\{[^}]*\} 1/);
    expect(metrics).toMatch(/opengeni_turn_oldest_inflight_age_seconds\{[^}]*\} 3/);
    expect(metrics).toMatch(/opengeni_turn_oldest_no_progress_age_seconds\{[^}]*\} 2/);

    tracker.finish({ attemptId: "attempt-2", outcome: "completed" });
    metrics = await observability.prometheusMetrics();
    expect(metrics).toMatch(/opengeni_turns_inflight\{[^}]*\} 0/);
    expect(metrics).toMatch(/opengeni_turn_oldest_no_progress_age_seconds\{[^}]*\} 0/);
  });

  test("records credit balance gauges by account", async () => {
    const observability = createObservability(testSettings(), { component: "worker" });
    const accountA = "11111111-1111-4111-8111-111111111111";
    const accountB = "22222222-2222-4222-8222-222222222222";

    recordCreditBalanceGauges(observability, [
      { accountId: accountA, balanceMicros: 25_000 },
      { accountId: accountB, balanceMicros: -500 },
    ]);

    let metrics = await observability.prometheusMetrics();
    expect(metrics).toMatch(
      new RegExp(`opengeni_credit_balance_micros\\{[^}]*account_id="${accountA}"[^}]*\\} 25000`),
    );
    expect(metrics).toMatch(
      new RegExp(`opengeni_credit_balance_micros\\{[^}]*account_id="${accountB}"[^}]*\\} -500`),
    );

    recordCreditBalanceGauges(observability, [{ accountId: accountA, balanceMicros: 10_000 }]);

    metrics = await observability.prometheusMetrics();
    expect(metrics).toMatch(
      new RegExp(`opengeni_credit_balance_micros\\{[^}]*account_id="${accountA}"[^}]*\\} 10000`),
    );
    expect(metrics).toMatch(
      new RegExp(`opengeni_credit_balance_micros\\{[^}]*account_id="${accountB}"[^}]*\\} 0`),
    );
  });

  test("records sampled session turn credit totals drift as a gauge and a warning", async () => {
    const observability = createObservability(testSettings(), { component: "worker-control" });
    const warnings: unknown[] = [];
    const warn = observability.warn.bind(observability);
    observability.warn = (message, fields) => {
      warnings.push({ message, fields });
      warn(message, fields);
    };

    recordSessionTurnCreditTotalsCheck(observability, {
      checked: 16,
      mismatchedTurnIds: ["22222222-2222-4222-8222-222222222222"],
    });
    let metrics = await observability.prometheusMetrics();
    expect(metrics).toMatch(/opengeni_session_turn_credit_totals_mismatched_turns\{[^}]*\} 1/);
    expect(warnings).toEqual([
      {
        message: "session turn credit totals differ from a full recount",
        fields: { checked: 16, turnIds: "22222222-2222-4222-8222-222222222222" },
      },
    ]);

    recordSessionTurnCreditTotalsCheck(observability, { checked: 16, mismatchedTurnIds: [] });
    metrics = await observability.prometheusMetrics();
    expect(metrics).toMatch(/opengeni_session_turn_credit_totals_mismatched_turns\{[^}]*\} 0/);
    expect(metrics).toMatch(/opengeni_session_turn_credit_totals_checked_turns\{[^}]*\} 16/);
    expect(metrics).toMatch(/opengeni_session_turn_credit_totals_skipped_turns\{[^}]*\} 0/);
    expect(warnings).toHaveLength(1);

    // Nothing compared is visible as such.
    recordSessionTurnCreditTotalsCheck(observability, {
      checked: 0,
      skipped: 2,
      mismatchedTurnIds: [],
    });
    metrics = await observability.prometheusMetrics();
    expect(metrics).toMatch(/opengeni_session_turn_credit_totals_checked_turns\{[^}]*\} 0/);
    expect(metrics).toMatch(/opengeni_session_turn_credit_totals_skipped_turns\{[^}]*\} 2/);

    // A check that could not run is never read as "no drift".
    recordSessionTurnCreditTotalsCheck(observability, null);
    metrics = await observability.prometheusMetrics();
    expect(metrics).toMatch(/opengeni_session_turn_credit_totals_mismatched_turns\{[^}]*\} -1/);
    expect(metrics).toMatch(/opengeni_session_turn_credit_totals_checked_turns\{[^}]*\} -1/);
    expect(metrics).toMatch(/opengeni_session_turn_credit_totals_skipped_turns\{[^}]*\} -1/);
    expect(warnings).toHaveLength(1);
  });

  test("records sampled credit ledger totals drift as a gauge", async () => {
    const observability = createObservability(testSettings(), { component: "worker-control" });

    recordCreditLedgerTotalsCheck(observability, {
      checked: 8,
      mismatchedAccountIds: ["11111111-1111-4111-8111-111111111111"],
    });
    let metrics = await observability.prometheusMetrics();
    expect(metrics).toMatch(/opengeni_credit_ledger_totals_mismatched_accounts\{[^}]*\} 1/);

    recordCreditLedgerTotalsCheck(observability, { checked: 8, mismatchedAccountIds: [] });
    metrics = await observability.prometheusMetrics();
    expect(metrics).toMatch(/opengeni_credit_ledger_totals_mismatched_accounts\{[^}]*\} 0/);

    const ids = Array.from({ length: 20 }, (_, index) => `account-${index}`);
    const sample = sampleAccountIds(ids, 8);
    expect(sample).toHaveLength(8);
    expect(new Set(sample).size).toBe(8);
    expect(sample.every((id) => ids.includes(id))).toBe(true);
    expect(sampleAccountIds(ids.slice(0, 3), 8).sort()).toEqual(ids.slice(0, 3).sort());
  });

  test("records the verified signup trial runtime switch as a 0/1 gauge", async () => {
    const observability = createObservability(testSettings(), { component: "worker-control" });

    recordVerifiedSignupTrialSwitchGauge(observability, true);
    let metrics = await observability.prometheusMetrics();
    expect(metrics).toContain(
      "# HELP opengeni_verified_signup_trial_credits_runtime_enabled Whether the runtime switch allows new verified signup trial credit grants (1) or blocks them (0).",
    );
    expect(metrics).toMatch(/opengeni_verified_signup_trial_credits_runtime_enabled\{[^}]*\} 1/);

    recordVerifiedSignupTrialSwitchGauge(observability, false);
    metrics = await observability.prometheusMetrics();
    expect(metrics).toMatch(/opengeni_verified_signup_trial_credits_runtime_enabled\{[^}]*\} 0/);
  });

  test("records the managed auth new-signups runtime switch as a 0/1 gauge", async () => {
    const observability = createObservability(testSettings(), { component: "worker-control" });

    recordManagedAuthNewSignupsSwitchGauge(observability, true);
    let metrics = await observability.prometheusMetrics();
    expect(metrics).toContain(
      "# HELP opengeni_managed_auth_new_signups_runtime_enabled Whether the runtime switch allows new managed account sign-ups (1) or has paused them (0).",
    );
    expect(metrics).toMatch(/opengeni_managed_auth_new_signups_runtime_enabled\{[^}]*\} 1/);

    recordManagedAuthNewSignupsSwitchGauge(observability, false);
    metrics = await observability.prometheusMetrics();
    expect(metrics).toMatch(/opengeni_managed_auth_new_signups_runtime_enabled\{[^}]*\} 0/);
  });

  test("records the verified signup trial deployment master opt-in as its own 0/1 gauge", async () => {
    const observability = createObservability(testSettings(), { component: "worker-control" });

    recordVerifiedSignupTrialSwitchGauge(observability, true);
    recordVerifiedSignupTrialDeploymentFlagGauge(observability, false);
    let metrics = await observability.prometheusMetrics();
    expect(metrics).toContain(
      "# HELP opengeni_verified_signup_trial_credits_deployment_enabled Whether the OPENGENI_VERIFIED_SIGNUP_TRIAL_CREDITS_ENABLED master opt-in is on (1) or off (0) in this deployment's configuration.",
    );
    // A live runtime switch alone must not read as an active trial.
    expect(metrics).toMatch(/opengeni_verified_signup_trial_credits_deployment_enabled\{[^}]*\} 0/);
    expect(metrics).toMatch(/opengeni_verified_signup_trial_credits_runtime_enabled\{[^}]*\} 1/);

    recordVerifiedSignupTrialDeploymentFlagGauge(observability, true);
    metrics = await observability.prometheusMetrics();
    expect(metrics).toMatch(/opengeni_verified_signup_trial_credits_deployment_enabled\{[^}]*\} 1/);
  });

  test("records fenced worker-death recovery and terminal exhaustion outcomes", async () => {
    const observability = createObservability(testSettings(), { component: "worker-control" });
    initializeWorkerOutcomeMetrics(observability);

    recordWorkerDeathRecoveryMetrics(observability, {
      outcome: "recovering",
      timeoutType: "HEARTBEAT",
    });
    recordWorkerDeathRecoveryMetrics(observability, {
      outcome: "exhausted",
      timeoutType: "HEARTBEAT",
    });

    const metrics = await observability.prometheusMetrics();
    expect(metrics).toMatch(
      /opengeni_turn_worker_death_recoveries_total\{[^}]*outcome="recovering"[^}]*timeout_type="heartbeat"[^}]*\} 1/,
    );
    expect(metrics).toMatch(
      /opengeni_turn_worker_death_recoveries_total\{[^}]*outcome="exhausted"[^}]*timeout_type="heartbeat"[^}]*\} 1/,
    );
    expect(metrics).toMatch(/opengeni_turns_total\{[^}]*outcome="recovering"[^}]*\} 1/);
    expect(metrics).toMatch(/opengeni_turns_total\{[^}]*outcome="failed"[^}]*\} 1/);
  });

  test("publishes zero outcome series before the first rare failure", async () => {
    const observability = createObservability(testSettings(), { component: "worker-turn" });

    initializeWorkerOutcomeMetrics(observability);

    const metrics = await observability.prometheusMetrics();
    for (const outcome of ["completed", "failed", "cancelled", "recovering"]) {
      expect(metrics).toMatch(
        new RegExp(`opengeni_turns_total\\{[^}]*outcome="${outcome}"[^}]*\\} 0`),
      );
    }
    for (const outcome of ["recovering", "exhausted"]) {
      for (const timeoutType of ["heartbeat", "schedule_to_start"]) {
        expect(metrics).toMatch(
          new RegExp(
            `opengeni_turn_worker_death_recoveries_total\\{[^}]*outcome="${outcome}"[^}]*timeout_type="${timeoutType}"[^}]*\\} 0`,
          ),
        );
      }
    }
  });
});

test("customer provider failures stay observable without hiding platform failures on the same worker", async () => {
  const obs = createObservability(testSettings(), { component: "worker" });
  initializeWorkerOutcomeMetrics(obs);
  const tracker = new TurnLifecycleMetrics(obs);
  tracker.finish({ attemptId: "quota", outcome: "failed", failureOrigin: "customer_provider" });
  tracker.finish({ attemptId: "invalid-tool-name", outcome: "failed" });
  recordWorkerDeathRecoveryMetrics(obs, { outcome: "exhausted", timeoutType: "HEARTBEAT" });
  const lines = (await obs.prometheusMetrics())
    .split("\n")
    .filter((line) => line.startsWith("opengeni_turns_total{"));
  expect(lines.find((line) => line.includes('failure_origin="customer_provider"'))).toEndWith(" 1");
  expect(lines.find((line) => line.includes('failure_origin="platform"'))).toEndWith(" 2");
});
