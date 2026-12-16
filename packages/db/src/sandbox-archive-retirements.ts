import { sql } from "drizzle-orm";
import { rawRows, withRlsContext, type Database } from "./database";

/**
 * Retirement of workspace archive tars nothing references any more (migration
 * 2029, docs/workspace-archive-storage.md "Retiring unreferenced archives").
 *
 * The sandbox reaper lists `sandbox-archives/v1/` in object storage and hands
 * each page's keys to {@link observeSandboxArchiveObjects}, per workspace. In
 * that workspace's RLS scope the definer decides which keys no lease (CURRENT
 * or PREVIOUS), session envelope or portable copy selection names and whose
 * group is not busy, and records them in the quarantine ledger. In enforce
 * mode {@link claimSandboxArchiveRetirements} claims keys that stayed
 * unreferenced for the whole quarantine, checking their references again
 * under the lease row locks publication takes; the worker deletes exactly
 * those keys and settles each one.
 *
 * The routines are SECURITY DEFINER: the worker cannot read every session's
 * envelope or audit record itself, and the ledger is private. Until a
 * migration grants them to the runtime the retirement is unavailable.
 */
export const SANDBOX_ARCHIVE_RETIREMENT_ROUTINES = [
  "opengeni_private.observe_sandbox_archive_objects_v1(jsonb, bigint)",
  "opengeni_private.sandbox_archive_retirement_due_v1(bigint, bigint, integer)",
  "opengeni_private.claim_sandbox_archive_retirements_v1(uuid, integer, bigint, bigint)",
  "opengeni_private.settle_sandbox_archive_retirement_v1(text, uuid, boolean, text, bigint)",
  "opengeni_private.prune_sandbox_archive_retirements_v1(bigint, integer)",
  "opengeni_private.sandbox_archive_retirement_summary_v1(bigint, integer)",
] as const;

export type SandboxArchiveListedObject = {
  key: string;
  bytes: number;
  lastModified: Date;
};

export type SandboxArchiveObservation = {
  /** Entries the page carried for this workspace. */
  listed: number;
  /** Not a canonical archive key of this workspace. */
  ignored: number;
  /** Younger than the minimum age. */
  tooYoung: number;
  referenced: number;
  busy: number;
  /** Newly quarantined. */
  quarantined: number;
  /** Already quarantined; seen again. */
  refreshed: number;
  /** Quarantined before and referenced again: its quarantine ended. */
  released: number;
  /** Referenced again while its deletion was claimed. */
  referencedWhileDeleting: number;
};

export type SandboxArchiveRetirementClaim = {
  objectKey: string;
  bytes: number;
  deleteAttempts: number;
};

export type SandboxArchiveRetirementWorkspace = { accountId: string; workspaceId: string };

export type SandboxArchiveRetirementTotals = { objects: number; bytes: number };

export type SandboxArchiveRetirementSummary = {
  /** Ledger rows by state (`quarantined`, `deleting`, `deleted`, `delete_failed`). */
  states: Partial<Record<SandboxArchiveRetirementState, SandboxArchiveRetirementTotals>>;
  /** What enforce mode would delete now. */
  deletableNow: SandboxArchiveRetirementTotals;
  /** Rows not yet deleted, by how long they have been unreferenced. */
  byAge: Array<SandboxArchiveRetirementTotals & { age: string }>;
  /** The groups holding the most unreferenced bytes. */
  topGroups: Array<
    SandboxArchiveRetirementTotals & {
      accountId: string;
      workspaceId: string;
      sandboxGroupId: string;
    }
  >;
};

export const sandboxArchiveRetirementStates = [
  "quarantined",
  "deleting",
  "deleted",
  "delete_failed",
] as const;
export type SandboxArchiveRetirementState = (typeof sandboxArchiveRetirementStates)[number];

/** False while the deployment's database withholds any of the routines. */
export async function sandboxArchiveRetirementAvailable(db: Database): Promise<boolean> {
  const checks = SANDBOX_ARCHIVE_RETIREMENT_ROUTINES.map(
    (routine) =>
      sql`coalesce(has_function_privilege(to_regprocedure(${routine})::oid, 'EXECUTE'), false)`,
  );
  const [row] = await rawRows<{ available: boolean | null }>(
    db,
    sql`select (${sql.join(checks, sql` and `)}) as available`,
  );
  return row?.available === true;
}

/**
 * Record one listing page's objects of one workspace. Only canonical keys of
 * this workspace older than `minAgeMs` (never under six hours, whatever is
 * passed) are considered.
 */
export async function observeSandboxArchiveObjects(
  db: Database,
  input: SandboxArchiveRetirementWorkspace & {
    objects: readonly SandboxArchiveListedObject[];
    minAgeMs: number;
  },
): Promise<SandboxArchiveObservation> {
  const objects = input.objects.map((object) => ({
    key: object.key,
    bytes: object.bytes,
    last_modified: object.lastModified.toISOString(),
  }));
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scoped) => {
      const [row] = await rawRows<{ observed: Partial<SandboxArchiveObservation> | null }>(
        scoped,
        sql`select opengeni_private.observe_sandbox_archive_objects_v1(
          ${JSON.stringify(objects)}::jsonb, ${Math.trunc(input.minAgeMs)}::bigint
        ) as observed`,
      );
      const observed = row?.observed ?? {};
      return {
        listed: Number(observed.listed ?? 0),
        ignored: Number(observed.ignored ?? 0),
        tooYoung: Number(observed.tooYoung ?? 0),
        referenced: Number(observed.referenced ?? 0),
        busy: Number(observed.busy ?? 0),
        quarantined: Number(observed.quarantined ?? 0),
        refreshed: Number(observed.refreshed ?? 0),
        released: Number(observed.released ?? 0),
        referencedWhileDeleting: Number(observed.referencedWhileDeleting ?? 0),
      };
    },
  );
}

/** The workspaces holding rows due for deletion, longest unreferenced first. */
export async function listSandboxArchiveRetirementWorkspaces(
  db: Database,
  input: { quarantineMs: number; claimTtlMs: number; limit: number },
): Promise<SandboxArchiveRetirementWorkspace[]> {
  const rows = await rawRows<{ account_id: string; workspace_id: string }>(
    db,
    sql`select account_id, workspace_id
      from opengeni_private.sandbox_archive_retirement_due_v1(
        ${Math.trunc(input.quarantineMs)}::bigint, ${Math.trunc(input.claimTtlMs)}::bigint,
        ${Math.trunc(input.limit)}::integer)`,
  );
  return rows.map((row) => ({ accountId: row.account_id, workspaceId: row.workspace_id }));
}

/**
 * Claim up to `limit` of one workspace's keys that stayed unreferenced for the
 * whole quarantine, after checking their references and groups again. Delete
 * exactly the returned keys, then settle each with the same claim id.
 */
export async function claimSandboxArchiveRetirements(
  db: Database,
  input: SandboxArchiveRetirementWorkspace & {
    claimId: string;
    limit: number;
    quarantineMs: number;
    claimTtlMs: number;
  },
): Promise<SandboxArchiveRetirementClaim[]> {
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scoped) => {
      const rows = await rawRows<{
        object_key: string;
        bytes: string | number;
        delete_attempts: number;
      }>(
        scoped,
        sql`select object_key, bytes, delete_attempts
          from opengeni_private.claim_sandbox_archive_retirements_v1(
            ${input.claimId}::uuid, ${Math.trunc(input.limit)}::integer,
            ${Math.trunc(input.quarantineMs)}::bigint, ${Math.trunc(input.claimTtlMs)}::bigint)`,
      );
      return rows.map((row) => ({
        objectKey: row.object_key,
        bytes: Number(row.bytes),
        deleteAttempts: Number(row.delete_attempts),
      }));
    },
  );
}

/** Settle one claimed key. False when the claim no longer holds it. */
export async function settleSandboxArchiveRetirement(
  db: Database,
  input: {
    objectKey: string;
    claimId: string;
    deleted: boolean;
    error?: string;
    retryAfterMs: number;
  },
): Promise<boolean> {
  const [row] = await rawRows<{ settled: boolean | null }>(
    db,
    sql`select opengeni_private.settle_sandbox_archive_retirement_v1(
      ${input.objectKey}, ${input.claimId}::uuid, ${input.deleted},
      ${input.error ?? null}, ${Math.trunc(input.retryAfterMs)}::bigint) as settled`,
  );
  return row?.settled === true;
}

/** Drop up to `limit` tombstones of objects deleted over `retentionMs` ago. */
export async function pruneSandboxArchiveRetirements(
  db: Database,
  retentionMs: number,
  limit: number,
): Promise<number> {
  const [row] = await rawRows<{ pruned: number | null }>(
    db,
    sql`select opengeni_private.prune_sandbox_archive_retirements_v1(
      ${Math.trunc(retentionMs)}::bigint, ${Math.trunc(limit)}::integer) as pruned`,
  );
  return Number(row?.pruned ?? 0);
}

/** The ledger's totals, what enforce would delete now, ages and top groups. */
export async function summarizeSandboxArchiveRetirements(
  db: Database,
  input: { quarantineMs: number; topGroups: number },
): Promise<SandboxArchiveRetirementSummary> {
  const [row] = await rawRows<{ summary: Record<string, unknown> | null }>(
    db,
    sql`select opengeni_private.sandbox_archive_retirement_summary_v1(
      ${Math.trunc(input.quarantineMs)}::bigint, ${Math.trunc(input.topGroups)}::integer
    ) as summary`,
  );
  const summary = row?.summary ?? {};
  const totals = (value: unknown): SandboxArchiveRetirementTotals => {
    const record = (value ?? {}) as { objects?: unknown; bytes?: unknown };
    return { objects: Number(record.objects ?? 0), bytes: Number(record.bytes ?? 0) };
  };
  const states: SandboxArchiveRetirementSummary["states"] = {};
  const rawStates = (summary.states ?? {}) as Record<string, unknown>;
  for (const state of sandboxArchiveRetirementStates) {
    if (rawStates[state] !== undefined) states[state] = totals(rawStates[state]);
  }
  const list = (value: unknown) => (Array.isArray(value) ? value : []) as Array<
    Record<string, unknown>
  >;
  return {
    states,
    deletableNow: totals(summary.deletableNow),
    byAge: list(summary.byAge).map((entry) => ({ age: String(entry.age), ...totals(entry) })),
    topGroups: list(summary.topGroups).map((entry) => ({
      accountId: String(entry.accountId),
      workspaceId: String(entry.workspaceId),
      sandboxGroupId: String(entry.sandboxGroupId),
      ...totals(entry),
    })),
  };
}
