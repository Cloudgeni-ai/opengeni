import { randomUUID } from "node:crypto";
import {
  claimWorkspaceDeletionCleanups,
  listDueWorkspaceDeletionCleanups,
  sessionListChangesFor,
  settleWorkspaceDeletionCleanups,
  type Database,
  type WorkspaceDeletionCleanupClaim,
} from "@opengeni/db";
import type { ApiRouteDeps } from "@opengeni/core";
import type { Observability } from "@opengeni/observability";
import { startWakeablePump } from "./queue-wake-pump";
import { dropSiteSqlDatabases } from "./site-sql/service";

/**
 * Removes a deleted workspace's objects outside Postgres (docs/site-data.md,
 * "Workspace deletion"): its Site SQL databases in Durable Objects and its
 * stored app package and Site Data files. The deletion transaction records
 * them in `workspace_deletion_cleanup_outbox`, claimed for the request that
 * deleted the workspace, which removes them right after the commit; a pump
 * retries what failed or was not reached.
 */

type WorkspaceDeletionCleanupDependencies = {
  db: Database;
  settings?: ApiRouteDeps["settings"] | undefined;
  objectStorage?: Pick<
    NonNullable<ApiRouteDeps["objectStorage"]>,
    "bucket" | "deleteObject"
  > | null;
  observability?: Pick<Observability, "info" | "warn" | "error"> | undefined;
  /** How long one stored-file removal may take (tests shorten it). */
  objectDeleteTimeoutMs?: number | undefined;
};

export type WorkspaceDeletionCleanupResult = {
  claimed: number;
  removed: number;
  failed: number;
  released: number;
};

/** Stored files removed at once. */
const OBJECT_CONCURRENCY = 8;
/**
 * One stored-file removal gets at most this long. The storage client has no
 * request timeout of its own, and a removal that never answers must not hold
 * the other workspaces, the pump or shutdown.
 */
const OBJECT_DELETE_TIMEOUT_MS = 15_000;
/** No object removal starts after this long; the rest wait for the pump. */
const OBJECT_DEADLINE_MS = 20_000;
const BATCH_SIZE = 64;
const POLL_INTERVAL_MS = 1_000;

/** When a failed removal is due again: the settlement's backoff (30 s doubling, at most an hour). */
function retryMs(attemptCount: number): number {
  return Math.min(3600, 30 * 2 ** Math.min(Math.max(attemptCount - 1, 0), 20)) * 1000;
}

function errorText(error: unknown): string {
  return (error instanceof Error ? `${error.name}: ${error.message}` : String(error)).slice(
    0,
    2000,
  );
}

type Outcome = { removed: string[]; failed: { id: string; error: string }[]; released: string[] };

class ObjectDeleteTimeout extends Error {
  override name = "ObjectDeleteTimeout";
}

/**
 * Settle within `ms`. The storage client takes no abort signal, so a removal
 * that times out may still finish later; removals are idempotent, and its row
 * is kept and retried either way.
 */
async function within(work: Promise<void>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new ObjectDeleteTimeout(`the object store did not answer within ${ms} ms`)),
          ms,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function removeSiteSqlDatabases(
  deps: WorkspaceDeletionCleanupDependencies,
  claims: readonly WorkspaceDeletionCleanupClaim[],
  outcome: Outcome,
): Promise<void> {
  if (claims.length === 0) return;
  const bySite = new Map(claims.map((claim) => [claim.targetKey, claim]));
  // Bounded itself: a few at a time, each call bounded, none started late.
  const result = await dropSiteSqlDatabases(deps, [...bySite.keys()], {
    workspaceId: claims[0]!.workspaceId,
  });
  if (result.status === "not_configured") {
    for (const claim of claims)
      outcome.failed.push({ id: claim.id, error: "Site SQL gateway is not configured" });
    return;
  }
  for (const siteId of result.dropped) outcome.removed.push(bySite.get(siteId)!.id);
  for (const siteId of result.failed)
    outcome.failed.push({
      id: bySite.get(siteId)!.id,
      error: `Site SQL reset failed: ${result.errors[siteId] ?? "unknown error"}`,
    });
  for (const siteId of result.skipped) outcome.released.push(bySite.get(siteId)!.id);
}

async function removeObjects(
  deps: WorkspaceDeletionCleanupDependencies,
  claims: readonly WorkspaceDeletionCleanupClaim[],
  outcome: Outcome,
): Promise<void> {
  const storage = deps.objectStorage;
  const timeoutMs = deps.objectDeleteTimeoutMs ?? OBJECT_DELETE_TIMEOUT_MS;
  const deadline = Date.now() + OBJECT_DEADLINE_MS;
  let next = 0;
  const worker = async () => {
    while (next < claims.length) {
      const claim = claims[next]!;
      next += 1;
      if (!storage || storage.bucket !== claim.bucket) {
        outcome.failed.push({
          id: claim.id,
          error: storage
            ? "the object's bucket is not the configured bucket"
            : "object storage is not configured",
        });
        continue;
      }
      if (Date.now() >= deadline) {
        outcome.released.push(claim.id);
        continue;
      }
      try {
        // Idempotent: a missing object counts as removed. A removal that does
        // not answer in time has failed: its row waits out a backoff.
        await within(storage.deleteObject(claim.targetKey), timeoutMs);
        outcome.removed.push(claim.id);
      } catch (error) {
        outcome.failed.push({ id: claim.id, error: errorText(error) });
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(OBJECT_CONCURRENCY, claims.length) }, worker));
}

/**
 * Remove the claimed objects and settle their rows: removed rows are deleted,
 * failed ones wait out a backoff, untried ones are released at once. Every
 * removal is idempotent, so a claim that expired mid-way is safe to repeat.
 */
export async function processWorkspaceDeletionCleanupClaims(
  deps: WorkspaceDeletionCleanupDependencies,
  claims: readonly WorkspaceDeletionCleanupClaim[],
  onRetryAt?: (at: number) => void,
): Promise<WorkspaceDeletionCleanupResult> {
  const groups = new Map<string, WorkspaceDeletionCleanupClaim[]>();
  for (const claim of claims) {
    const key = `${claim.accountId}:${claim.workspaceId}:${claim.claimId}`;
    groups.set(key, [...(groups.get(key) ?? []), claim]);
  }
  const totals: WorkspaceDeletionCleanupResult = {
    claimed: claims.length,
    removed: 0,
    failed: 0,
    released: 0,
  };
  for (const group of groups.values()) {
    const outcome: Outcome = { removed: [], failed: [], released: [] };
    await Promise.all([
      removeSiteSqlDatabases(
        deps,
        group.filter((claim) => claim.kind === "site_sql"),
        outcome,
      ),
      removeObjects(
        deps,
        group.filter((claim) => claim.kind === "object"),
        outcome,
      ),
    ]);
    const first = group[0]!;
    try {
      await settleWorkspaceDeletionCleanups(deps.db, {
        accountId: first.accountId,
        workspaceId: first.workspaceId,
        claimId: first.claimId,
        ...outcome,
      });
    } catch (error) {
      // The claim expires and the pump takes the rows again.
      deps.observability?.error("Workspace deletion cleanup settlement failed", {
        workspaceId: first.workspaceId,
        error: errorText(error),
      });
    }
    if (outcome.failed.length > 0) {
      const attempts = new Map(group.map((claim) => [claim.id, claim.attemptCount]));
      for (const failure of outcome.failed)
        onRetryAt?.(Date.now() + retryMs(attempts.get(failure.id) ?? 1));
      deps.observability?.warn("A deleted workspace's objects will be removed later", {
        workspaceId: first.workspaceId,
        failed: outcome.failed.length,
        firstError: outcome.failed[0]!.error,
      });
    }
    totals.removed += outcome.removed.length;
    totals.failed += outcome.failed.length;
    totals.released += outcome.released.length;
  }
  return totals;
}

/** Claim and process one bounded batch of due cleanups across workspaces. */
export async function drainWorkspaceDeletionCleanups(
  deps: WorkspaceDeletionCleanupDependencies,
  onRetryAt?: (at: number) => void,
): Promise<WorkspaceDeletionCleanupResult> {
  const due = await listDueWorkspaceDeletionCleanups(deps.db, BATCH_SIZE);
  const byWorkspace = new Map<string, { accountId: string; workspaceId: string; ids: string[] }>();
  for (const row of due) {
    const entry = byWorkspace.get(row.workspaceId) ?? {
      accountId: row.accountId,
      workspaceId: row.workspaceId,
      ids: [],
    };
    entry.ids.push(row.id);
    byWorkspace.set(row.workspaceId, entry);
  }
  const claims: WorkspaceDeletionCleanupClaim[] = [];
  for (const entry of byWorkspace.values()) {
    claims.push(
      ...(await claimWorkspaceDeletionCleanups(deps.db, { ...entry, claimId: randomUUID() })),
    );
  }
  return await processWorkspaceDeletionCleanupClaims(deps, claims, onRetryAt);
}

/**
 * One non-overlapping retry loop per API replica. Claims coordinate replicas;
 * a crash only delays a row until its claim expires. Idle, it waits for the
 * database's hint that a workspace was deleted (see `startWakeablePump`).
 */
export function startWorkspaceDeletionCleanupPump(
  deps: WorkspaceDeletionCleanupDependencies,
  options: { intervalMs?: number; idleMaxMs?: number } = {},
): () => Promise<void> {
  return startWakeablePump({
    queues: ["workspace_deletion_cleanup"],
    source: sessionListChangesFor(deps.db),
    intervalMs: Math.max(100, options.intervalMs ?? POLL_INTERVAL_MS),
    ...(options.idleMaxMs === undefined ? {} : { idleMaxMs: options.idleMaxMs }),
    pass: async (context) => {
      try {
        const result = await drainWorkspaceDeletionCleanups(deps, (at) => context.retryAt(at));
        if (result.claimed > 0) {
          deps.observability?.info("Workspace deletion cleanup batch settled", result);
        }
        return result.claimed > 0;
      } catch (error) {
        deps.observability?.error("Workspace deletion cleanup claim failed", {
          error: errorText(error),
        });
        return true;
      }
    },
  });
}
