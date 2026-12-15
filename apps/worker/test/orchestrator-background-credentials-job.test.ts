import { describe, expect, test } from "bun:test";
import type { JobStepContext, JobStepFailure } from "@opengeni/orchestrator/jobs";
import {
  BACKGROUND_CREDENTIAL_RENEWAL_FAILURE_RETRY_MS,
  BACKGROUND_CREDENTIAL_RENEWAL_MAX_FAILURES,
  type BackgroundCommandCredentialsState,
} from "../src/background-command-credentials-contract";
import { JOB_WORKFLOW_DEFINITIONS } from "../src/orchestrator/jobs/definitions";

// The Postgres port of workflows/background-command-credentials.ts: renew
// until the box runs no background command, retry a failed renewal after a
// minute, and give up after a run of failures, as the Temporal workflow does.

const renew = JOB_WORKFLOW_DEFINITIONS.backgroundCommandCredentialsWorkflow!.renew!;

const initial = {
  target: { sessionId: "session-1" },
  renewAt: "2026-12-13T12:00:00.000Z",
  usableUntil: null,
  clouds: ["gcp"],
} as unknown as BackgroundCommandCredentialsState;

function context(options: {
  state?: unknown;
  renewal?: (state: BackgroundCommandCredentialsState) => Promise<unknown>;
  warnings?: string[];
}): JobStepContext {
  return {
    data: {} as JobStepContext["data"],
    input: initial,
    state: options.state ?? null,
    attempt: 1,
    activity: (name: string) => {
      expect(name).toBe("renewBackgroundCommandCredentials");
      return async (state: BackgroundCommandCredentialsState) => options.renewal!(state);
    },
    jobs: {} as JobStepContext["jobs"],
    log: { info: () => {}, warn: (message) => options.warnings?.push(message) },
    nowMs: () => 0,
  };
}

const failure = { error: new Error("box unreachable") } as JobStepFailure;

describe("background command credentials job", () => {
  test("a renewal continues with the returned state after its sleep; a stop ends the run", async () => {
    const renewed = { ...initial, renewAt: "2026-12-13T12:45:00.000Z" };
    const seen: BackgroundCommandCredentialsState[] = [];
    const first = await renew.run(
      context({
        renewal: async (state) => {
          seen.push(state);
          return { action: "continue", state: renewed, sleepMs: 45 * 60_000 };
        },
      }),
    );
    expect(seen).toEqual([initial]);
    expect(first).toMatchObject({
      kind: "next",
      step: "renew",
      delayMs: 45 * 60_000,
      state: { renewal: renewed, failures: 0 },
    });

    const second = await renew.run(
      context({
        state: { renewal: renewed, failures: 3 },
        renewal: async (state) => {
          seen.push(state);
          return { action: "stop" };
        },
      }),
    );
    expect(seen.at(-1)).toEqual(renewed);
    expect(second).toEqual({ kind: "done", status: "completed" });
  });

  test("a failed renewal is retried after a minute and given up after a run of failures", async () => {
    const retried = await renew.onFailure!(context({}), failure);
    expect(retried).toMatchObject({
      kind: "next",
      step: "renew",
      delayMs: BACKGROUND_CREDENTIAL_RENEWAL_FAILURE_RETRY_MS,
      state: { renewal: initial, failures: 1 },
    });

    const warnings: string[] = [];
    const gaveUp = await renew.onFailure!(
      context({
        state: { renewal: initial, failures: BACKGROUND_CREDENTIAL_RENEWAL_MAX_FAILURES - 1 },
        warnings,
      }),
      failure,
    );
    expect(gaveUp).toEqual({ kind: "done", status: "completed" });
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("background command credential renewal gave up");
  });
});
