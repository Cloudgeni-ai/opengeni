import { sql } from "drizzle-orm";
import * as schema from "../schema";
import type { Database } from "../database";
import { nestedPostgresSqlState } from "../persistence-errors";
import { sent } from "../sent-together";
import { lockSiteRuntimeAdmission } from "../site-runtime-admission";
import { SessionControlInvariantError } from "./errors";
import type { WorkspaceControlLockMode, WorkspaceControlRow } from "./types";

function lockClause(mode: WorkspaceControlLockMode) {
  if (mode === "none") return sql.empty();
  return mode === "update" ? sql.raw("for update") : sql.raw("for share");
}

/**
 * Default bounded control-prefix wait for request-scoped API mutations (Send,
 * Steer, queued Steer, Pause/Resume/Cancel, workspace Pause/Resume, realtime
 * sync). The bound is one budget across every lock step of the admission
 * (advisory lock, row lock, and the savepoint escalation of a paused branch),
 * not a per-statement timeout. A request that cannot enter the workspace
 * control prefix within the budget fails with the typed, retryable
 * `WorkspaceControlBusyError` before any write instead of holding a pooled
 * connection and a snapshot for as long as the HTTP client (or ingress) keeps
 * the socket open. Worker settlement, claims, and event appends never pass a
 * bound: a legitimate wait there must not become a failed settlement.
 * The deployment value is `OPENGENI_WORKSPACE_CONTROL_LOCK_TIMEOUT_MS`, parsed
 * and validated once at boot by `@opengeni/config`
 * (`settings.workspaceControlLockTimeoutMs`) and handed to this module through
 * `configureWorkspaceControlRequestLockTimeoutMs` when the API app is built.
 * This module never reads `process.env` per request.
 */
export const WORKSPACE_CONTROL_REQUEST_LOCK_TIMEOUT_MS = 20_000;

let configuredRequestLockTimeoutMs = WORKSPACE_CONTROL_REQUEST_LOCK_TIMEOUT_MS;

/**
 * Install the validated request-scoped budget for this process. The value is
 * process-global and last-writer-wins: the API calls this exactly once from
 * its settings at app composition (`createApp`), and every later
 * `workspaceControlRequestLockTimeoutMs()` read observes that value. Workers
 * never call it because they never pass a bound. A non-positive or
 * non-integer value is a programming error here (the config layer already
 * rejected it at boot).
 */
export function configureWorkspaceControlRequestLockTimeoutMs(lockTimeoutMs: number): void {
  if (!Number.isSafeInteger(lockTimeoutMs) || lockTimeoutMs <= 0) {
    throw new Error("Workspace control request lock timeout must be a positive integer (ms)");
  }
  configuredRequestLockTimeoutMs = lockTimeoutMs;
}

/** The request-scoped budget in milliseconds currently configured for this process. */
export function workspaceControlRequestLockTimeoutMs(): number {
  return configuredRequestLockTimeoutMs;
}

export class WorkspaceControlBusyError extends Error {
  readonly code = "WORKSPACE_CONTROL_BUSY";

  constructor(
    readonly workspaceId: string,
    readonly lockTimeoutMs: number,
  ) {
    super("The workspace control row is busy; retry shortly");
    this.name = "WorkspaceControlBusyError";
  }
}

/**
 * One wall-clock budget shared by every lock step of one control-prefix
 * acquisition. Each step sets `lock_timeout` to the remaining budget, so the
 * total wait never exceeds the requested bound even when the advisory lock,
 * the row lock, and a savepoint escalation each wait in turn.
 */
export type WorkspaceControlLockBudget = {
  readonly totalMs: number;
  readonly deadlineAt: number;
};

export function workspaceControlLockBudget(lockTimeoutMs: number): WorkspaceControlLockBudget {
  if (!Number.isFinite(lockTimeoutMs) || lockTimeoutMs <= 0) {
    throw new Error("Workspace control lockTimeoutMs must be a positive number");
  }
  const totalMs = Math.max(1, Math.floor(lockTimeoutMs));
  return { totalMs, deadlineAt: Date.now() + totalMs };
}

export type WorkspaceControlLockOptions = {
  /**
   * Bound the whole prefix acquisition in milliseconds. Omit for
   * worker/lifecycle writers. The previous `lock_timeout` is restored once the
   * prefix is held.
   */
  lockTimeoutMs?: number;
  /** Share an already running budget (used by the admission helper). */
  budget?: WorkspaceControlLockBudget;
};

function advisoryLockFunction(mode: Exclude<WorkspaceControlLockMode, "none">) {
  return mode === "update"
    ? sql.raw("pg_advisory_xact_lock")
    : sql.raw("pg_advisory_xact_lock_shared");
}

function lockBudgetFor(options: WorkspaceControlLockOptions): WorkspaceControlLockBudget | null {
  if (options.budget) return options.budget;
  if (options.lockTimeoutMs === undefined) return null;
  return workspaceControlLockBudget(options.lockTimeoutMs);
}

/** Run one lock-acquiring statement under the remaining budget. */
export async function boundedLockStep<T>(
  db: Database,
  workspaceId: string,
  budget: WorkspaceControlLockBudget | null,
  step: () => Promise<T>,
): Promise<T> {
  if (!budget) return await step();
  const remainingMs = budget.deadlineAt - Date.now();
  if (remainingMs <= 0) throw new WorkspaceControlBusyError(workspaceId, budget.totalMs);
  await db.execute(
    sql`select set_config('lock_timeout', ${`${Math.max(1, Math.floor(remainingMs))}ms`}, true)`,
  );
  try {
    return await step();
  } catch (error) {
    if (nestedPostgresSqlState(error) === "55P03") {
      // Deliberately no `cause`: the 55P03 must not stay reachable through the
      // cause chain, or persistence-retry classification and the delete-tree
      // `live_sandboxes` 55P03 mapping would reclassify this typed busy error.
      throw new WorkspaceControlBusyError(workspaceId, budget.totalMs);
    }
    throw error;
  }
}

/**
 * Lock the mandatory workspace inference-control row.
 *
 * `share` and `update` first take a transaction-scoped advisory lock on
 * `hashtextextended('workspace-control:<workspace id>', 0)` in the matching
 * mode and only then the row lock. The advisory lock is what makes the prefix
 * fair: PostgreSQL row locks let a new FOR SHARE requester join a share-locked
 * tuple without queueing behind an already waiting FOR UPDATE, so under
 * continuous share traffic (claims, settlement, appends across many sessions)
 * a genuine control mutation can starve indefinitely. Heavyweight locks have a
 * FIFO wait queue: a shared request conflicts with a waiting exclusive request
 * and queues behind it, so a mutator waits only for the holders that preceded
 * it, and sharers keep flowing between mutations. The row lock is retained
 * unchanged for FK/consistency semantics and for SQL-function writers that
 * lock the row directly (session-create triggers and capability functions).
 *
 * Invariant: a transaction that locks this row through any other path (a
 * SECURITY DEFINER function, a trigger, raw SQL) must already hold the prefix
 * through this helper or must never call this helper afterwards for the same
 * workspace. Requesting the advisory lock after holding the row lock can
 * deadlock against a mutator that holds the advisory lock and waits for the
 * row. Every current SQL-function locker either runs in its own transaction or
 * runs after this helper in the same transaction.
 */
export async function lockWorkspaceInferenceControl(
  db: Database,
  workspaceId: string,
  mode: WorkspaceControlLockMode,
  options: WorkspaceControlLockOptions = {},
): Promise<WorkspaceControlRow> {
  // Some admission commands acquire control before the session writer helper.
  // Keep the Site conversation -> control -> session order on those paths too.
  // A projection takes no lock, so it has no order to keep.
  if (mode !== "none") await lockSiteRuntimeAdmission(db, workspaceId);
  const budget = lockBudgetFor(options);
  if (!budget && mode !== "none") return await sendWorkspaceControlLock(db, workspaceId, mode);
  // A budgeted lock sets lock_timeout per step and stays sequential.
  const [prior] = budget
    ? await db.execute<{ value: string }>(sql`select current_setting('lock_timeout') as value`)
    : [];
  if (mode !== "none") {
    await boundedLockStep(db, workspaceId, budget, () =>
      workspaceControlAdvisoryLock(db, workspaceId, mode),
    );
  }
  const rows = await boundedLockStep(db, workspaceId, budget, () =>
    workspaceControlRowLock(db, workspaceId, mode),
  );
  if (budget) {
    await db.execute(sql`select set_config('lock_timeout', ${prior?.value ?? "0"}, true)`);
  }
  return requiredWorkspaceControl(workspaceId, rows);
}

/**
 * Sends the advisory lock and then the row lock before it returns. The server
 * runs them in this order, so the row lock is requested only once the advisory
 * lock is held.
 */
export function sendWorkspaceControlLock(
  db: Database,
  workspaceId: string,
  mode: "share" | "update",
): Promise<WorkspaceControlRow> {
  const advisory = sent(workspaceControlAdvisoryLock(db, workspaceId, mode));
  const row = sent(workspaceControlRowLock(db, workspaceId, mode));
  return sent(advisory.then(async () => requiredWorkspaceControl(workspaceId, await row)));
}

function workspaceControlAdvisoryLock(db: Database, workspaceId: string, mode: "share" | "update") {
  return db.execute(
    sql`select ${advisoryLockFunction(mode)}(hashtextextended(${`workspace-control:${workspaceId}`}, 0))`,
  );
}

function workspaceControlRowLock(
  db: Database,
  workspaceId: string,
  mode: WorkspaceControlLockMode,
) {
  return db.execute<WorkspaceControlRow>(sql`
      select
        workspace_id as "workspaceId",
        account_id as "accountId",
        revision,
        workspace_state as "workspaceState",
        workspace_pause_revision as "workspacePauseRevision",
        timer_id as "timerId", timer_action as "timerAction",
        timer_due_at as "timerDueAt", timer_pause_for_seconds as "timerPauseForSeconds",
        timer_pause_revision as "timerPauseRevision",
        reason,
        changed_by as "changedBy",
        changed_at as "changedAt"
      from ${schema.workspaceInferenceControls}
      where workspace_id = ${workspaceId}
      ${lockClause(mode)}
    `);
}

/** The control row for a projection: no lock, and empty when there is none. */
export function readWorkspaceControlRows(
  db: Database,
  workspaceId: string,
): PromiseLike<WorkspaceControlRow[]> {
  return workspaceControlRowLock(db, workspaceId, "none");
}

export function requiredWorkspaceControl(
  workspaceId: string,
  rows: WorkspaceControlRow[],
): WorkspaceControlRow {
  const row = rows[0];
  if (!row) {
    throw new SessionControlInvariantError(
      `Workspace ${workspaceId} has no mandatory inference-control row`,
    );
  }
  return row;
}
