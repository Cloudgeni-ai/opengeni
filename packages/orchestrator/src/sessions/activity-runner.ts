import { ActivityFailure, ApplicationFailure } from "@temporalio/workflow";
import {
  createOrchestratorActivityExecution,
  runInOrchestratorActivityContext,
  type OrchestratorActivityIdentity,
} from "../activity-context";
import { encodeActivityFailure, RetryState } from "../failure-codec";

/**
 * Runs the session loop's control activities in-process, with the retry and
 * timeout options the workflow's `proxyActivities` declare
 * (workflows/activities.ts). Errors reach the loop as the same
 * `ActivityFailure` a workflow sees once Temporal gives up retrying.
 */
export type ControlActivityOptions = {
  startToCloseTimeoutMs: number;
  initialIntervalMs: number;
  backoffCoefficient: number;
  maximumIntervalMs: number;
  /** Unset: retry until the loop stops. */
  maximumAttempts?: number;
};

export const CONTROL_ACTIVITY_OPTIONS: ControlActivityOptions = {
  startToCloseTimeoutMs: 120_000,
  initialIntervalMs: 1_000,
  backoffCoefficient: 2,
  maximumIntervalMs: 30_000,
};

export const PEEK_ACTIVITY_OPTIONS: ControlActivityOptions = {
  startToCloseTimeoutMs: 15_000,
  initialIntervalMs: 1_000,
  backoffCoefficient: 2,
  maximumIntervalMs: 30_000,
};

export const GOAL_ACTIVITY_OPTIONS: ControlActivityOptions = {
  startToCloseTimeoutMs: 30_000,
  initialIntervalMs: 1_000,
  backoffCoefficient: 2,
  maximumIntervalMs: 5_000,
  maximumAttempts: 3,
};

/** The loop stopped (lease lost, fence failed or shutdown); unwind it. */
export class SessionLoopStopped extends Error {
  constructor(readonly reason: string) {
    super(`session loop stopped: ${reason}`);
    this.name = "SessionLoopStopped";
  }
}

type ActivityFn = (...args: never[]) => Promise<unknown>;

/**
 * Lets at most `limit` activity attempts run at once; the others wait in
 * order. Temporal starts an attempt's time limit when a worker has a slot for
 * it. Attempts started here all at once share one database pool, so without
 * this the time spent waiting for a connection counts against the limit: with
 * a slow database every attempt then times out, runs on for nothing, holds up
 * the next ones and is started again.
 */
export class ActivityAttemptGate {
  private running = 0;
  private readonly waiting: Array<() => void> = [];

  constructor(private readonly limit: number) {
    if (!Number.isInteger(limit) || limit < 1) {
      throw new Error("an activity gate must let at least one attempt run");
    }
  }

  /** Wait for a turn; call the result once the attempt ended or was abandoned. */
  async enter(stop: AbortSignal): Promise<() => void> {
    const stopped = () => new SessionLoopStopped(String(stop.reason ?? "stopped"));
    if (stop.aborted) throw stopped();
    if (this.running < this.limit) this.running += 1;
    else {
      await new Promise<void>((resolve, reject) => {
        const onAbort = () => {
          this.waiting.splice(this.waiting.indexOf(start), 1);
          reject(stopped());
        };
        // The attempt that leaves hands its place over, so `running` stays.
        const start = () => {
          stop.removeEventListener("abort", onAbort);
          resolve();
        };
        this.waiting.push(start);
        stop.addEventListener("abort", onAbort, { once: true });
      });
    }
    let left = false;
    return () => {
      if (left) return;
      left = true;
      const next = this.waiting.shift();
      if (next) next();
      else this.running -= 1;
    };
  }
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new SessionLoopStopped(String(signal.reason ?? "stopped")));
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new SessionLoopStopped(String(signal.reason ?? "stopped")));
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export async function runControlActivity<T>(
  fn: ActivityFn,
  args: unknown[],
  options: ControlActivityOptions,
  identity: Omit<OrchestratorActivityIdentity, "attempt">,
  stop: AbortSignal,
  gate?: ActivityAttemptGate,
): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    if (stop.aborted) throw new SessionLoopStopped(String(stop.reason ?? "stopped"));
    // Before the attempt's clock starts, and never held over a retry delay.
    const leave = await gate?.enter(stop);
    const execution = createOrchestratorActivityExecution(
      { ...identity, attempt, startToCloseTimeoutMs: options.startToCloseTimeoutMs },
      { heartbeat: () => undefined },
    );
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const result = await Promise.race([
        runInOrchestratorActivityContext(execution, () =>
          (fn as (...a: unknown[]) => Promise<unknown>)(...args),
        ),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => {
            // An attempt that outlives its bound is abandoned and its result
            // discarded, as Temporal does; it is asked to stop.
            execution.cancel("TIMED_OUT");
            reject(new StartToCloseTimeout());
          }, options.startToCloseTimeoutMs);
        }),
      ]);
      return result as T;
    } catch (error) {
      leave?.();
      if (error instanceof SessionLoopStopped) throw error;
      const encoded =
        error instanceof StartToCloseTimeout
          ? null
          : encodeActivityFailure(error, { cancelRequested: false });
      const nonRetryable =
        encoded?.kind === "application" &&
        (encoded.nonRetryable || (error instanceof ApplicationFailure && error.nonRetryable));
      const exhausted = options.maximumAttempts !== undefined && attempt >= options.maximumAttempts;
      if (nonRetryable || exhausted) {
        const cause =
          error instanceof ApplicationFailure
            ? error
            : error instanceof StartToCloseTimeout
              ? ApplicationFailure.create({ message: error.message, type: "TimeoutFailure" })
              : ApplicationFailure.create({
                  message: encoded?.message ?? String(error),
                  ...(encoded?.kind === "application" && encoded.type
                    ? { type: encoded.type }
                    : {}),
                  nonRetryable: false,
                });
        throw new ActivityFailure(
          "Activity task failed",
          identity.activityType,
          identity.activityId,
          nonRetryable ? RetryState.NON_RETRYABLE_FAILURE : RetryState.MAXIMUM_ATTEMPTS_REACHED,
          "opengeni-postgres-orchestrator",
          cause,
        );
      }
      const delayMs = Math.min(
        options.maximumIntervalMs,
        options.initialIntervalMs * options.backoffCoefficient ** (attempt - 1),
      );
      await sleep(delayMs, stop);
    } finally {
      leave?.();
      clearTimeout(timer);
    }
  }
}

class StartToCloseTimeout extends Error {
  constructor() {
    super("activity StartToClose timeout");
    this.name = "StartToCloseTimeout";
  }
}
