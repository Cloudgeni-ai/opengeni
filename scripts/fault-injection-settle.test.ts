import { describe, expect, test } from "bun:test";
import type postgres from "postgres";
import { InvariantChecker, type WorkloadRecord } from "../test/fault-injection/invariants";
import type { Timeline } from "../test/fault-injection/timeline";
import type { SentMessage } from "../test/fault-injection/workload";

const NOW = Date.now();

function onceJob(overrides: Partial<SentMessage> = {}): SentMessage {
  return {
    key: "s1.1",
    sessionKey: "s1",
    sessionId: "00000000-0000-4000-8000-000000000001",
    directive: { key: "s1.1", kind: "ok", ms: 0 } as unknown as SentMessage["directive"],
    sentAt: NOW - 5_000,
    respondedAt: NOW - 4_000,
    outcome: "accepted",
    via: "job",
    schedule: "once",
    runAt: NOW + 20_000,
    taskId: "00000000-0000-4000-8000-000000000002",
    ...overrides,
  };
}

/** A checker over a database that holds only these runs of the job. */
function checkerFor(message: SentMessage, runs: Array<{ status: string }> = []) {
  const sql = (async (strings: TemplateStringsArray) =>
    strings.join("").includes("from scheduled_task_runs")
      ? runs.map((run) => ({ task_id: message.taskId, ...run }))
      : []) as unknown as postgres.Sql;
  const workload = {
    sessions: [],
    messages: [message],
    controls: [],
  } as unknown as WorkloadRecord;
  return new InvariantChecker(sql, workload, { record() {} } as unknown as Timeline, "/nowhere", {
    turnLeaseMs: 1,
    sessionLeaseMs: 1,
  });
}

const pendingKinds = async (checker: InvariantChecker) =>
  (await checker.checkStuck(0, false)).map((finding) => finding.kind);

describe("fault injection settling", () => {
  test("waits for an accepted run-once job until it has run", async () => {
    expect(await pendingKinds(checkerFor(onceJob()))).toEqual(["once_job_pending"]);
    // Due, but its run is not there yet.
    expect(await pendingKinds(checkerFor(onceJob({ runAt: NOW - 1_000 })))).toEqual([
      "once_job_pending",
    ]);
    expect(await pendingKinds(checkerFor(onceJob(), [{ status: "queued" }]))).toEqual([
      "once_job_pending",
    ]);
    expect(await pendingKinds(checkerFor(onceJob(), [{ status: "dispatched" }]))).toEqual([]);
  });

  test("does not wait for jobs that will not run", async () => {
    for (const outcome of ["rejected", "unknown"] as const)
      expect(await pendingKinds(checkerFor(onceJob({ outcome })))).toEqual([]);
    // Its time passed before the API answered: dropped by design.
    expect(await pendingKinds(checkerFor(onceJob({ runAt: NOW - 4_500 })))).toEqual([]);
  });

  test("the settle bound runs from the last job's time", () => {
    expect(checkerFor(onceJob()).onceJobDeadline()).toBe(NOW + 20_000);
    expect(checkerFor(onceJob({ outcome: "rejected" })).onceJobDeadline()).toBe(0);
  });

  test("a job that never ran stays checkFinal's finding, and is no suspect while faults run", async () => {
    const checker = checkerFor(onceJob({ runAt: NOW - 1_000 }));
    expect(await checker.checkStuck(0, true)).toEqual([]);
    expect(await checker.checkStuck(60_000, false)).toEqual([]);
  });
});
