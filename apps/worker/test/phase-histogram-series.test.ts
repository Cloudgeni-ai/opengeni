import { expect, test } from "bun:test";
import { createObservability, type Observability } from "@opengeni/observability";
import { testSettings } from "@opengeni/testing/settings";
import { AgentStepTiming } from "../src/activities/agent-turn/agent-step-timing";
import {
  recordTurnStartupMilestone,
  recordTurnStartupPhase,
  recordTurnWorkerPreparationTotal,
} from "../src/observability-metrics/turn-startup";

const PHASE = "opengeni_turn_startup_phase_duration_seconds";
const TOOL_CALL = "opengeni_agent_tool_call_phase_seconds";
const STARTUP_BOUNDS = [0.001, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2, 5, 10, 30, 60, 120];

/** What a scrape stores for one histogram: its bucket series and label sets. */
async function scraped(observability: Observability, name: string) {
  const lines = (await observability.prometheusMetrics()).split("\n");
  const buckets = lines.filter((line) => line.startsWith(`${name}_bucket{`));
  const bounds = new Set(buckets.map((line) => /le="([^"]+)"/.exec(line)![1]!));
  return {
    bucketSeries: buckets.length,
    labelSets: lines.filter((line) => line.startsWith(`${name}_count{`)).length,
    finiteBounds: [...bounds].filter((bound) => bound !== "+Inf").map(Number),
  };
}

test("the startup phase metric stores 7 bucket series per label set, not 16", async () => {
  const o = createObservability(testSettings(), { component: "worker" });
  for (const phase of ["claim_atomic", "history_preparation", "stream_bootstrap"] as const) {
    for (const outcome of ["completed", "failed"] as const) {
      for (const durationSeconds of [0.003, 0.3, 45, 300]) {
        recordTurnStartupPhase(o, {
          phase,
          outcome,
          durationSeconds,
          provider: "openai",
          backend: "none",
        });
      }
    }
  }
  expect(await scraped(o, PHASE)).toEqual({
    labelSets: 6,
    bucketSeries: 6 * 7,
    finiteBounds: [0.025, 0.1, 0.5, 2, 10, 60],
  });
});

test("the tool call phase metric stores 8 bucket series per label set, not 16", async () => {
  const o = createObservability(testSettings(), { component: "worker" });
  const timing = new AgentStepTiming(o);
  for (const family of ["shell", "apply_patch", "integration"] as const) {
    for (const ms of [1, 300, 45_000]) timing.onOutputPersisted(family, ms);
  }
  expect(await scraped(o, TOOL_CALL)).toEqual({
    labelSets: 3,
    bucketSeries: 3 * 8,
    finiteBounds: [0.005, 0.025, 0.1, 0.5, 2.5, 10, 60],
  });
});

test("the startup metrics behind the alerts keep their finer buckets", async () => {
  const o = createObservability(testSettings(), { component: "worker" });
  const labels = { provider: "openai", backend: "none", outcome: "completed" } as const;
  recordTurnWorkerPreparationTotal(o, { ...labels, durationSeconds: 1 });
  recordTurnStartupMilestone(o, {
    ...labels,
    milestone: "first_byte",
    durationSeconds: 1,
    sinceAttemptStartSeconds: 1,
  });
  expect(
    (await scraped(o, "opengeni_turn_worker_preparation_duration_seconds")).finiteBounds,
  ).toEqual(STARTUP_BOUNDS);
  for (const name of [
    "opengeni_turn_startup_milestone_duration_seconds",
    "opengeni_turn_startup_since_attempt_start_seconds",
  ]) {
    expect((await scraped(o, name)).finiteBounds).toEqual([
      ...STARTUP_BOUNDS,
      300,
      600,
      1_800,
      3_600,
      7_200,
    ]);
  }
});
