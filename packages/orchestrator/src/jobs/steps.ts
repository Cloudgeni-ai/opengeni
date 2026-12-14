import { ApplicationFailure, CancelledFailure } from "@temporalio/activity";
import type { OrchestratorJobData, OrchestratorJobs, OrchestratorStepPolicy } from "../sql/jobs";

/**
 * A job workflow is a chain of steps (docs/postgres-orchestrator.md, "Jobs").
 * A step makes one activity call with that activity's Temporal options and
 * says what comes next: another step, after an optional delay, or the end.
 * The workflows themselves are defined by the worker.
 */

// Activity functions are called exactly as the Temporal workflows call them.
// oxlint-disable-next-line typescript/no-explicit-any
type ActivityFunction = (...args: any[]) => Promise<any>;
export type JobActivities = Record<string, ActivityFunction | unknown>;

export type JobLogger = {
  info(message: string, attributes?: Record<string, unknown>): void;
  warn(message: string, attributes?: Record<string, unknown>): void;
};

/** Why a step's last attempt failed, in the terms the Temporal workflows use. */
export type JobStepFailure = {
  error: unknown;
  /** ApplicationFailure type, "worker_stopped" or "processing_failed" (recordings' failureCode). */
  code: string;
  message: string;
  /** What ended the retries; "attempts" is Temporal's MAXIMUM_ATTEMPTS_REACHED. */
  exhaustedBy: "attempts" | "non_retryable" | "worker_stopped" | "timeout";
};

export type JobStepOutcome =
  | {
      kind: "next";
      step: string;
      policy: OrchestratorStepPolicy;
      input?: unknown;
      state?: unknown;
      delayMs?: number;
      extraAttempts?: number;
    }
  | { kind: "done"; status: "completed" | "failed"; result?: unknown; error?: string };

export type JobStepContext = {
  data: OrchestratorJobData;
  // oxlint-disable-next-line typescript/no-explicit-any
  input: any;
  // oxlint-disable-next-line typescript/no-explicit-any
  state: any;
  attempt: number;
  activity(name: string): ActivityFunction;
  jobs: OrchestratorJobs;
  log: JobLogger;
  nowMs(): number;
};

export type JobStepDefinition = {
  /** The activity the step calls, for the activity Context's identity. */
  activityType: string;
  run(context: JobStepContext): Promise<JobStepOutcome>;
  /** Runs instead of failing the workflow once the step's attempts are exhausted. */
  onFailure?(
    context: JobStepContext,
    failure: JobStepFailure,
  ): Promise<JobStepOutcome> | JobStepOutcome;
};

export const next = (
  step: string,
  policy: OrchestratorStepPolicy,
  options: { state?: unknown; input?: unknown; delayMs?: number; extraAttempts?: number } = {},
): JobStepOutcome => ({
  kind: "next",
  step,
  policy,
  ...(options.state !== undefined ? { state: options.state } : {}),
  ...(options.input !== undefined ? { input: options.input } : {}),
  ...(options.delayMs !== undefined && options.delayMs > 0 ? { delayMs: options.delayMs } : {}),
  ...(options.extraAttempts ? { extraAttempts: options.extraAttempts } : {}),
});

export const done = (result?: unknown): JobStepOutcome => ({
  kind: "done",
  status: "completed",
  ...(result !== undefined ? { result } : {}),
});

export const failed = (error: string): JobStepOutcome => ({
  kind: "done",
  status: "failed",
  error,
});

const WORKER_STOPPED_MESSAGE =
  "the worker stopped mid-attempt every time (most often for lack of memory)";

/** recordings.ts failureCode/failureMessage for a job step's failure. */
export function jobStepFailure(
  error: unknown,
  exhaustedBy: JobStepFailure["exhaustedBy"],
): JobStepFailure {
  if (exhaustedBy === "worker_stopped") {
    return { error, code: "worker_stopped", message: WORKER_STOPPED_MESSAGE, exhaustedBy };
  }
  const code =
    error instanceof ApplicationFailure && error.type
      ? error.type.slice(0, 128)
      : "processing_failed";
  const message = error instanceof Error && error.message ? error.message : "processing failed";
  return { error, code, message, exhaustedBy };
}

export function nonRetryableJobError(error: unknown): boolean {
  return error instanceof ApplicationFailure && error.nonRetryable === true;
}

/**
 * What a log shows of an activity's error: its class and failure code, never
 * its message, which may carry user or provider content (pg-boss keeps the
 * message on the job).
 */
export function jobStepErrorFacts(error: unknown): string {
  const name = error instanceof Error ? error.name : typeof error;
  return `${name}/${jobStepFailure(error, "attempts").code}`;
}

export function cancelledJobError(error: unknown): error is CancelledFailure {
  return error instanceof CancelledFailure;
}
