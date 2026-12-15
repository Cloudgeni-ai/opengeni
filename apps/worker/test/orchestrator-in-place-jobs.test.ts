import { describe, expect, test } from "bun:test";
import { openPostgresWorkerJobsInPlace } from "../src/orchestrator/jobs/in-place";
import type { PostgresWorkerJobs } from "../src/orchestrator/jobs/worker-jobs";

// P3 follow-up of PR #8574: a worker whose engine started in place routed
// its listed workspaces' starts only once its job lanes, schedule tick and
// internal schedules had all started. While any of those failed, it refused
// those starts at every check, though only the job starter was needed.

/**
 * A dormant runtime's onActivated that tries every step not started yet at
 * each check, in order, without stopping at a failure (the real runtime
 * stops; the steps must not depend on it).
 */
function dormantRuntime() {
  const entries: Array<{
    start: () => Promise<{ close: () => Promise<void> }>;
    started?: { close: () => Promise<void> };
  }> = [];
  return {
    onActivated: (start: () => Promise<{ close: () => Promise<void> }>) =>
      void entries.push({ start }),
    check: async () => {
      for (const entry of entries) {
        if (entry.started) continue;
        try {
          entry.started = await entry.start();
        } catch {
          continue;
        }
      }
      return entries.every((entry) => entry.started);
    },
    stop: async () => {
      for (const entry of [...entries].reverse()) {
        await entry.started?.close();
        delete entry.started;
      }
    },
  };
}

describe("worker job starts opened in place", () => {
  test("workspace starts are routed once the job starter opens, while lanes and schedules that fail are retried", async () => {
    const runtime = dormantRuntime();
    const events: string[] = [];
    const workspaceStarts = {} as NonNullable<PostgresWorkerJobs["workspaceStarts"]>;
    let routed: PostgresWorkerJobs["workspaceStarts"];
    let opens = 0;
    let runs = 0;
    openPostgresWorkerJobsInPlace({
      onActivated: runtime.onActivated,
      open: async () => {
        opens += 1;
        if (opens === 1) throw new Error("pg-boss unavailable");
        return {
          workspaceStarts,
          close: async () => void events.push("jobs closed"),
        } as unknown as PostgresWorkerJobs;
      },
      routed: (starts) => {
        routed = starts;
      },
      run: async () => {
        runs += 1;
        if (runs <= 2) throw new Error("schedules unavailable");
        return { close: async () => void events.push("schedules closed") };
      },
    });
    // The starter fails to open: nothing is routed, and nothing runs on it.
    expect(await runtime.check()).toBe(false);
    expect(routed).toBeUndefined();
    expect(runs).toBe(0);
    // Open; the lanes and schedules fail: the starts are routed anyway.
    expect(await runtime.check()).toBe(false);
    expect(routed).toBe(workspaceStarts);
    expect(await runtime.check()).toBe(false);
    expect(opens).toBe(2);
    expect(runs).toBe(2);
    // They start at a later check, on the same starter.
    expect(await runtime.check()).toBe(true);
    expect(opens).toBe(2);
    expect(routed).toBe(workspaceStarts);
    // The engine stops: lanes and schedules first, then the starter.
    await runtime.stop();
    expect(routed).toBeUndefined();
    expect(events).toEqual(["schedules closed", "jobs closed"]);
  });

  test("a worker without job lanes starts nothing more once its starter opened", async () => {
    const runtime = dormantRuntime();
    let runs = 0;
    openPostgresWorkerJobsInPlace({
      onActivated: runtime.onActivated,
      open: async () => undefined,
      routed: () => undefined,
      run: async () => {
        runs += 1;
        return undefined;
      },
    });
    expect(await runtime.check()).toBe(true);
    expect(runs).toBe(0);
  });
});
