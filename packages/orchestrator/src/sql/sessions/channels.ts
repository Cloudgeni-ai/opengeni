import type { Database } from "@opengeni/db";
import { sendOrchestratorHint } from "../../wake/hints";

/**
 * SQL for the Postgres-native orchestrator (docs/postgres-orchestrator.md
 * §2.1, §2.2, §3; migration 2013). Only processes that run the Postgres
 * engine call these; with the default OPENGENI_ORCHESTRATOR=temporal nothing
 * here runs.
 *
 * Every statement is a single autocommit statement. None of them calls
 * NOTIFY: a notifying commit takes a database-wide lock, so state changes
 * commit first and their wake-up hints follow from the per-process hint
 * sender (wake/hints.ts), with the polls as the correctness path.
 * Timestamps come back as epoch milliseconds read from the
 * database clock, and counters as numbers, so callers never compare against
 * their own clock or parse bigint strings.
 */

export const ORCHESTRATOR_WAKE_CHANNEL = "opengeni_orchestrator_wake";

export const ORCHESTRATOR_DISPATCH_CHANNEL = "opengeni_orchestrator_dispatch";

export const ORCHESTRATOR_CANCEL_CHANNEL = "opengeni_orchestrator_cancel";

/** The workflow-wake outbox has committed revisions to deliver. */
export const ORCHESTRATOR_WAKE_OUTBOX_CHANNEL = "opengeni_orchestrator_wake_outbox";

/** A pg-boss job is due on the queue in `taskQueue` (a start from a process without that lane). */
export const ORCHESTRATOR_JOB_CHANNEL = "opengeni_orchestrator_job";

/**
 * The key in a pg-boss job's output holding when a worker without the job's
 * step first put it back (OrchestratorJobs.postpone). Here, not in the
 * pg-boss module, so the stuck-work checker can read it without loading
 * pg-boss.
 */
export const ORCHESTRATOR_JOB_PUT_BACK_SINCE = "putBackSince";

/** When a waiting job was first put back by a worker without its step, from its output. */
export function orchestratorJobPutBackSince(output: unknown): Date | undefined {
  if (output === null || typeof output !== "object" || Array.isArray(output)) return undefined;
  const value = (output as Record<string, unknown>)[ORCHESTRATOR_JOB_PUT_BACK_SINCE];
  if (typeof value !== "string") return undefined;
  const since = new Date(value);
  return Number.isNaN(since.getTime()) ? undefined : since;
}

export const ORCHESTRATOR_CHANNELS = [
  ORCHESTRATOR_WAKE_CHANNEL,
  ORCHESTRATOR_DISPATCH_CHANNEL,
  ORCHESTRATOR_CANCEL_CHANNEL,
  ORCHESTRATOR_WAKE_OUTBOX_CHANNEL,
  ORCHESTRATOR_JOB_CHANNEL,
] as const;

export type OrchestratorChannel = (typeof ORCHESTRATOR_CHANNELS)[number];

export type OrchestratorBackend = "temporal" | "postgres";

/** Ask the outbox pump to deliver committed workflow-wake revisions. */
export async function notifyOrchestratorWakeOutbox(db: Database): Promise<void> {
  sendOrchestratorHint(db, ORCHESTRATOR_WAKE_OUTBOX_CHANNEL, {});
}
