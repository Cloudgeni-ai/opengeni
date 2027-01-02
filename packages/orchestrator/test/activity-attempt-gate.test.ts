import { describe, expect, test } from "bun:test";
import {
  ActivityAttemptGate,
  runControlActivity,
  SessionLoopStopped,
  type ControlActivityOptions,
} from "../src/sessions/activity-runner";

const identity = {
  activityId: "a",
  activityType: "peekSessionWork",
  taskQueue: "gate",
  workflowId: "session-gate",
  workflowRunId: "pg:gate",
  workflowType: "sessionWorkflow",
};
const options = (startToCloseTimeoutMs: number): ControlActivityOptions => ({
  startToCloseTimeoutMs,
  initialIntervalMs: 1,
  backoffCoefficient: 1,
  maximumIntervalMs: 1,
});
const live = () => new AbortController().signal;
const settle = () => Bun.sleep(20);

describe("activity attempts wait their turn", () => {
  test("in order, and never more than the limit at once", async () => {
    const gate = new ActivityAttemptGate(2);
    const started: number[] = [];
    const finish: Array<() => void> = [];
    const runs = Array.from({ length: 5 }, (_, index) =>
      runControlActivity(
        () => {
          started.push(index);
          return new Promise<unknown>((resolve) => (finish[index] = () => resolve(index)));
        },
        [],
        options(60_000),
        identity,
        live(),
        gate,
      ),
    );
    await settle();
    expect(started).toEqual([0, 1]);
    finish[1]!();
    await settle();
    expect(started).toEqual([0, 1, 2]);
    finish[0]!();
    finish[2]!();
    await settle();
    expect(started).toEqual([0, 1, 2, 3, 4]);
    finish[3]!();
    finish[4]!();
    expect(await Promise.all(runs)).toEqual([0, 1, 2, 3, 4]);
  });

  test("the wait does not count against the attempt's time limit", async () => {
    const gate = new ActivityAttemptGate(1);
    const leave = await gate.enter(live());
    let attempts = 0;
    const waiting = runControlActivity(
      async () => {
        attempts += 1;
        return "done";
      },
      [],
      options(40),
      identity,
      live(),
      gate,
    );
    await Bun.sleep(200);
    leave();
    expect(await waiting).toBe("done");
    expect(attempts).toBe(1);
  });

  test("an attempt that outlives its limit makes room, also during its retry delay", async () => {
    const gate = new ActivityAttemptGate(1);
    const stop = new AbortController();
    const wedged = runControlActivity(
      () => new Promise<never>(() => undefined),
      [],
      { ...options(20), initialIntervalMs: 60_000, maximumIntervalMs: 60_000 },
      identity,
      stop.signal,
      gate,
    );
    const next = runControlActivity(
      async () => "next",
      [],
      options(60_000),
      identity,
      live(),
      gate,
    );
    expect(await next).toBe("next");
    stop.abort("done");
    await expect(wedged).rejects.toBeInstanceOf(SessionLoopStopped);
  });

  test("a loop that stops while it waits leaves the line and takes no place", async () => {
    const gate = new ActivityAttemptGate(1);
    const leave = await gate.enter(live());
    const stop = new AbortController();
    const stopped = gate.enter(stop.signal);
    const behind = gate.enter(live());
    stop.abort("lease lost");
    await expect(stopped).rejects.toBeInstanceOf(SessionLoopStopped);
    leave();
    leave();
    const leaveBehind = await behind;
    let third = false;
    void gate.enter(live()).then(() => (third = true));
    await settle();
    expect(third).toBe(false);
    leaveBehind();
    await settle();
    expect(third).toBe(true);
  });
});
