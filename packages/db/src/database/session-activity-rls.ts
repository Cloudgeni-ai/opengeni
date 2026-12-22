import {
  type IdempotentPersistenceTransactionOptions,
  runIdempotentPersistenceTransaction,
} from "../persistence-errors";
import type { RlsTransactionConfig } from "../plan-affinity";
import type { Database, SessionActivityDatabase } from "./client";
import {
  type OrganizationMembershipFence,
  type RlsContext,
  type RlsScopeLock,
  assertRlsContextApplied,
  isTransactionHandle,
  sessionTenancyLock,
  withRlsContext,
  withRlsScope,
  withWorkspaceRls,
} from "./rls-context";

/** Session activity is stamped by the row trigger; retain the scoped writer API. */
export async function withSessionActivityRlsContext<T>(
  db: Database,
  context: RlsContext & { workspaceId: string },
  fn: (db: SessionActivityDatabase) => Promise<T>,
  transactionConfig?: RlsTransactionConfig,
  fenceMode: "shared" | "none" = "shared",
  organizationMembershipFence: OrganizationMembershipFence = false,
): Promise<T> {
  if (typeof context.accountId !== "string" || context.accountId.trim() === "") {
    throw new Error("setRlsContext: a non-empty accountId is required to establish an RLS context");
  }
  return await withSessionActivityRlsScope(
    db,
    { accountId: context.accountId, workspaceId: context.workspaceId },
    fn,
    transactionConfig,
    fenceMode,
    organizationMembershipFence,
  );
}

async function withSessionActivityRlsScope<T>(
  db: Database,
  scope: { accountId: string | null; workspaceId: string; subjectId?: string },
  fn: (db: SessionActivityDatabase) => Promise<T>,
  transactionConfig: RlsTransactionConfig | undefined,
  fenceMode: "shared" | "none",
  organizationMembershipFence: OrganizationMembershipFence,
): Promise<T> {
  // Only callers that reauthorize or mutate under the membership lifecycle
  // lock take it, before even a shared tenancy fence: an exclusive
  // tenancy/control waiter can otherwise complete the same lock cycle. The
  // turn claim deliberately takes no membership fence at all. The scope's
  // setup statement takes both in this order. `true` is exclusive; "shared"
  // is for a transaction whose callback only reads under the fence and never
  // asks for it exclusively (a shared hold must never be upgraded).
  const membershipFenceMode =
    organizationMembershipFence === true ? "exclusive" : organizationMembershipFence;
  const locks: RlsScopeLock[] = [
    ...(membershipFenceMode
      ? [
          {
            key: { accountPrefix: "organization-membership:" },
            mode: membershipFenceMode,
            hash: "extended",
          } satisfies RlsScopeLock,
        ]
      : []),
    ...(fenceMode === "shared" ? [sessionTenancyLock(scope.workspaceId)] : []),
  ];
  return await withRlsScope(
    db,
    {
      accountId: scope.accountId,
      workspaceId: scope.workspaceId,
      ...(scope.subjectId !== undefined ? { subjectId: scope.subjectId } : {}),
      locks,
    },
    async (scopedDb, context) => {
      const value = await fn(scopedDb as SessionActivityDatabase);
      // Keep the tenant proof; removing the activity gate must not weaken RLS.
      await assertRlsContextApplied(scopedDb, context);
      return value;
    },
    transactionConfig,
  );
}

/**
 * `organizationMembershipFence` is required when the callback takes the
 * organization-membership lifecycle lock (for example external-actor
 * reauthorization): that lock precedes the session-tenancy fence and the
 * canonical control/workspace/session prefix, never follows it.
 */
export async function withWorkspaceSessionActivityRls<T>(
  db: Database,
  workspaceId: string,
  fn: (db: SessionActivityDatabase) => Promise<T>,
  transactionConfig?: RlsTransactionConfig,
  organizationMembershipFence: OrganizationMembershipFence = false,
): Promise<T> {
  // The tenant account is resolved inside the scope's setup statement.
  return await withSessionActivityRlsScope(
    db,
    { accountId: null, workspaceId },
    fn,
    transactionConfig,
    "shared",
    organizationMembershipFence,
  );
}

/**
 * Run one of several ordered workspace activity scopes inside a caller-owned
 * transaction. Tenant and actor settings are restored before the next scope.
 */
export async function withRestoredSessionActivityRlsContext<T>(
  db: Database,
  context: RlsContext & { workspaceId: string },
  fn: (db: SessionActivityDatabase) => Promise<T>,
): Promise<T> {
  if (!isTransactionHandle(db)) {
    throw new Error("Sequential workspace activity scopes require a caller-owned transaction");
  }
  return await withRlsContext(db, context, async (scopedDb) => {
    const value = await fn(scopedDb as SessionActivityDatabase);
    await assertRlsContextApplied(scopedDb, context);
    return value;
  });
}

/**
 * Open one nested savepoint without losing the scoped writer brand.
 */
export async function withSessionActivitySavepoint<T>(
  db: SessionActivityDatabase,
  fn: (db: SessionActivityDatabase) => Promise<T>,
): Promise<T> {
  return await db.transaction(async (tx) => await fn(tx as unknown as SessionActivityDatabase));
}

export async function retrySessionActivityRls<T>(
  db: Database,
  workspaceId: string,
  options: IdempotentPersistenceTransactionOptions,
  fn: (db: SessionActivityDatabase) => Promise<T>,
): Promise<T> {
  return await runIdempotentPersistenceTransaction(options, async () => {
    return await withWorkspaceSessionActivityRls(db, workspaceId, fn);
  });
}

export async function retryWorkspacePersistence<T>(
  db: Database,
  workspaceId: string,
  options: IdempotentPersistenceTransactionOptions,
  fn: (db: Database) => Promise<T>,
): Promise<T> {
  return await runIdempotentPersistenceTransaction(options, async () => {
    return await withWorkspaceRls(db, workspaceId, fn);
  });
}

export async function retryRlsPersistence<T>(
  db: Database,
  context: RlsContext,
  options: IdempotentPersistenceTransactionOptions,
  fn: (db: Database) => Promise<T>,
): Promise<T> {
  return await runIdempotentPersistenceTransaction(options, async () => {
    return await withRlsContext(db, context, fn);
  });
}

export async function withWorkspaceSubjectSessionActivityRls<T>(
  db: Database,
  workspaceId: string,
  subjectId: string,
  fn: (db: SessionActivityDatabase) => Promise<T>,
  transactionConfig?: RlsTransactionConfig,
  fenceMode: "shared" | "none" = "shared",
  organizationMembershipFence: OrganizationMembershipFence = false,
): Promise<T> {
  if (!subjectId.trim()) {
    throw new Error("withWorkspaceSubjectSessionActivityRls: a non-empty subjectId is required");
  }
  return await withSessionActivityRlsScope(
    db,
    { accountId: null, workspaceId, subjectId },
    fn,
    transactionConfig,
    fenceMode,
    organizationMembershipFence,
  );
}
