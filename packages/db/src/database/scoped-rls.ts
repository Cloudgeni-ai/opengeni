import { sql } from "drizzle-orm";
import type { RlsTransactionConfig } from "../plan-affinity";
import type { Database } from "./client";
import { rawRows } from "./raw-rows";
import {
  type RlsContext,
  sessionTenancyLock,
  withRlsContext,
  withRlsScope,
  withWorkspaceRls,
} from "./rls-context";

/**
 * Personal workspace data needs both tenant and authenticated-principal GUCs.
 * `session_pins` uses this helper so FORCE RLS rejects another member's rows
 * even if a future query accidentally omits its explicit subject predicate.
 */
export async function withWorkspaceSubjectRls<T>(
  db: Database,
  workspaceId: string,
  subjectId: string,
  fn: (db: Database) => Promise<T>,
  transactionConfig?: RlsTransactionConfig,
  sessionTenancyFence: "shared" | "none" = "shared",
): Promise<T> {
  if (!subjectId.trim()) {
    throw new Error("withWorkspaceSubjectRls: a non-empty subjectId is required");
  }
  return await withRlsScope(
    db,
    {
      accountId: null,
      workspaceId,
      subjectId,
      locks: sessionTenancyFence === "shared" ? [sessionTenancyLock(workspaceId)] : [],
    },
    (scoped) => fn(scoped),
    transactionConfig,
  );
}

/**
 * A read of one chat, its access or its running turn, for the workspace or for
 * one subject. Every statement in it finds its rows by id, so it keeps its plans
 * (see plan-affinity.ts): planning these costs several times their execution.
 */
export async function withSessionReadRls<T>(
  db: Database,
  scope: { workspaceId: string; subjectId?: string; sharedRead?: boolean },
  fn: (db: Database) => Promise<T>,
): Promise<T> {
  const config: RlsTransactionConfig = {
    planFamily: "session-read",
    sharedRead: scope.sharedRead ?? false,
  };
  return scope.subjectId === undefined
    ? await withWorkspaceRls(db, scope.workspaceId, fn, config)
    : await withWorkspaceSubjectRls(db, scope.workspaceId, scope.subjectId, fn, config);
}

/** Apply and verify actor-private RLS on an already transaction-pinned handle,
 * in one statement that sets the subject and reads it back. */
export async function setSubjectRlsContext(db: Database, subjectId: string): Promise<void> {
  if (!subjectId.trim()) {
    throw new Error("setSubjectRlsContext: a non-empty subjectId is required");
  }
  const [applied] = await rawRows<{ subject_id: string | null }>(
    db,
    sql`with applied as materialized (
      select set_config('opengeni.subject_id', ${subjectId}::text, true) as subject_id
    ) select current_setting('opengeni.subject_id', true) as subject_id from applied`,
  );
  if ((applied?.subject_id ?? "") !== subjectId) {
    throw new Error("Authenticated subject RLS context was not applied on the active backend");
  }
}

export async function withWorkspaceUsageLock<T>(
  db: Database,
  workspaceId: string,
  fn: (db: Database) => Promise<T>,
): Promise<T> {
  return await withRlsScope(
    db,
    {
      accountId: null,
      workspaceId,
      locks: [
        sessionTenancyLock(workspaceId),
        { key: `usage:${workspaceId}`, mode: "exclusive", hash: "text" },
      ],
    },
    (scoped) => fn(scoped),
  );
}

export async function withAccountRls<T>(
  db: Database,
  accountId: string,
  fn: (db: Database) => Promise<T>,
): Promise<T> {
  return await withRlsContext(db, { accountId, workspaceId: null }, fn);
}

/** `withRlsContext` for a read of a few rows by their keys, which may share its
 * transaction with other such reads (see `RlsTransactionConfig.sharedRead`). */
export async function readInRlsContext<T>(
  db: Database,
  context: RlsContext,
  read: (db: Database) => Promise<T>,
): Promise<T> {
  return await withRlsContext(db, context, read, { sharedRead: true });
}

/** `withWorkspaceRls` for such a read. */
export async function readInWorkspace<T>(
  db: Database,
  workspaceId: string,
  read: (db: Database) => Promise<T>,
): Promise<T> {
  return await withWorkspaceRls(db, workspaceId, read, { sharedRead: true });
}

/** `readInRlsContext` for a read that also keeps its plans (see `withSessionReadRls`). */
export async function readByIdInRlsContext<T>(
  db: Database,
  context: RlsContext,
  read: (db: Database) => Promise<T>,
): Promise<T> {
  return await withRlsContext(db, context, read, { sharedRead: true, planFamily: "session-read" });
}
