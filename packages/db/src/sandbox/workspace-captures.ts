import type { SessionEvent, SessionEventType } from "@opengeni/contracts";
import { and, eq, sql } from "drizzle-orm";
import * as schema from "../schema";
import { type Database, withSessionActivityRlsContext, withWorkspaceRls } from "../database";
import { withLosslessContentWriteVersion } from "../lossless-json";
import { lockSessionEventWriteRows } from "../session-control/write-lock";
import { advanceChildIdleEpisodeTx } from "../sessions/child-outbox";
import { mapEvent } from "../sessions/event-rows";

// ═══════════════ Workbench v2 turn-end workspace capture ═══════
// The durable index for turn-end workspace captures. `insertWorkspaceCapture`
// mirrors persistWarmSnapshot's epoch-CAS discipline and also requires the exact
// closed, uninterrupted turn attempt. A cancelled attempt or superseded lease
// writes ZERO rows. `revision` is explicit and unique on (session_id, revision).

export type WorkspaceCaptureRow = {
  id: string;
  sessionId: string;
  turnId: string | null;
  revision: number;
  leaseEpoch: number;
  state: string;
  manifestKey: string | null;
  treeIndexKey: string | null;
  blobKeys: string[];
  sizeBytes: number | null;
  stats: Record<string, unknown>;
  capturedAt: string;
};

export type WorkspaceCaptureCommitResult = {
  revision: number;
  events: SessionEvent[];
};

const WORKSPACE_CAPTURE_COLUMNS = sql`
  id, session_id, turn_id, revision, lease_epoch, state,
  manifest_key, tree_index_key, blob_keys, size_bytes, stats, captured_at
`;

function mapWorkspaceCaptureRow(row: {
  id: string;
  session_id: string;
  turn_id: string | null;
  revision: number | string;
  lease_epoch: number | string;
  state: string;
  manifest_key: string | null;
  tree_index_key: string | null;
  blob_keys: unknown;
  size_bytes: number | string | null;
  stats: unknown;
  captured_at: string | Date;
}): WorkspaceCaptureRow {
  return {
    id: row.id,
    sessionId: row.session_id,
    turnId: row.turn_id,
    revision: Number(row.revision),
    leaseEpoch: Number(row.lease_epoch),
    state: row.state,
    manifestKey: row.manifest_key,
    treeIndexKey: row.tree_index_key,
    blobKeys: Array.isArray(row.blob_keys) ? (row.blob_keys as string[]) : [],
    sizeBytes: row.size_bytes === null ? null : Number(row.size_bytes),
    stats: (row.stats && typeof row.stats === "object" ? row.stats : {}) as Record<string, unknown>,
    // postgres-js decodes `timestamptz` as a Date. Keep the public DB contract
    // canonical and driver-independent: capture manifests embed ISO strings and
    // the API compares this identity before it serves any blob.
    capturedAt:
      row.captured_at instanceof Date
        ? row.captured_at.toISOString()
        : new Date(row.captured_at).toISOString(),
  };
}

type CommitWorkspaceCaptureRevisionInput = {
  accountId: string;
  workspaceId: string;
  sessionId: string;
  turnId: string;
  attemptId: string;
  sandboxGroupId: string;
  expectedEpoch: number;
  revision: number;
  state: "available" | "failed";
  manifestKey: string | null;
  treeIndexKey: string | null;
  blobKeys: string[];
  sizeBytes: number;
  stats: Record<string, unknown>;
  capturedAt?: Date;
};

/**
 * Commit the attempt/control/epoch-fenced capture index and its session-scoped
 * announcement as one durable transition. The announcement is metadata rather
 * than model output, so it has no current-turn association, but it still carries
 * the exact attempt/generation that produced the filesystem state.
 */
async function commitWorkspaceCaptureRevision(
  db: Database,
  input: CommitWorkspaceCaptureRevisionInput,
): Promise<WorkspaceCaptureCommitResult | null> {
  return await withSessionActivityRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) =>
      await scopedDb.transaction(async (tx) => {
        const locks = await lockSessionEventWriteRows(tx as unknown as Database, {
          workspaceId: input.workspaceId,
          controlLock: "share",
          sessionIds: [input.sessionId],
          turnIds: [input.turnId],
          attemptIds: [input.attemptId],
        });
        const session = locks.sessions[0];
        if (!session) throw new Error(`Session not found: ${input.sessionId}`);
        const turn = locks.turns.find((row) => row.id === input.turnId);
        const attempt = locks.attempts.find((row) => row.id === input.attemptId);
        const [interruption] = attempt
          ? await tx
              .select({ id: schema.sessionAttemptInterruptions.id })
              .from(schema.sessionAttemptInterruptions)
              .where(
                and(
                  eq(schema.sessionAttemptInterruptions.workspaceId, input.workspaceId),
                  eq(schema.sessionAttemptInterruptions.sessionId, input.sessionId),
                  eq(schema.sessionAttemptInterruptions.attemptId, input.attemptId),
                ),
              )
              .limit(1)
          : [];
        if (
          !turn ||
          !attempt ||
          turn.sessionId !== input.sessionId ||
          attempt.sessionId !== input.sessionId ||
          attempt.turnId !== input.turnId ||
          turn.accountId !== input.accountId ||
          attempt.accountId !== input.accountId ||
          attempt.executionGeneration !== turn.executionGeneration ||
          attempt.state !== "closed" ||
          (attempt.outcome !== "completed" &&
            attempt.outcome !== "failed" &&
            attempt.outcome !== "requires_action") ||
          interruption ||
          (turn.status !== "completed" &&
            turn.status !== "failed" &&
            turn.status !== "requires_action")
        ) {
          return null;
        }

        // Capture yields when new work is accepted. Its last database call can
        // still be in flight when that cancellation arrives, so serialize this
        // fence with enqueue/claim on the session row and refuse older reviews.
        // Position is priority order, not chronology.
        const successor = await tx.execute<{ id: string }>(sql`
          select id from session_turns
          where workspace_id = ${input.workspaceId}
            and session_id = ${input.sessionId}
            and id <> ${input.turnId}
            and (created_at >= (select created_at from session_turns where id = ${input.turnId})
              or status in ('queued', 'running'))
          limit 1
        `);
        if (successor.length > 0) return null;

        const capturedAt = input.capturedAt ?? new Date();
        const rows = await tx.execute<{ revision: number | string }>(sql`
          insert into workspace_captures
            (account_id, workspace_id, session_id, turn_id, revision, lease_epoch, state,
             manifest_key, tree_index_key, blob_keys, size_bytes, stats, captured_at)
          select
            ${input.accountId}, ${input.workspaceId}, ${input.sessionId}, ${input.turnId},
            ${input.revision}, ${input.expectedEpoch}, ${input.state},
            ${input.manifestKey}, ${input.treeIndexKey},
            ${JSON.stringify(input.blobKeys)}::jsonb, ${input.sizeBytes},
            ${JSON.stringify(input.stats)}::jsonb, ${capturedAt.toISOString()}::timestamptz
          where exists (
            select 1 from sandbox_leases
            where workspace_id = ${input.workspaceId}
              and sandbox_group_id = ${input.sandboxGroupId}
              and lease_epoch = ${input.expectedEpoch}
          )
          returning revision
        `);
        const [capture] = rows;
        if (!capture) return null;

        const revision = Number(capture.revision);
        const type: SessionEventType =
          input.state === "available"
            ? "workspace.revision.captured"
            : "workspace.revision.degraded";
        const payload =
          input.state === "available"
            ? {
                revision,
                turnId: input.turnId,
                capturedAt: capturedAt.toISOString(),
                leaseEpoch: input.expectedEpoch,
                stats: input.stats,
              }
            : {
                revision,
                turnId: input.turnId,
                capturedAt: capturedAt.toISOString(),
                leaseEpoch: input.expectedEpoch,
                reason:
                  typeof input.stats.degradedReason === "string"
                    ? input.stats.degradedReason
                    : "repository_discovery_command_failed",
              };
        const [event] = await tx
          .insert(schema.sessionEvents)
          .values(
            withLosslessContentWriteVersion(
              {
                accountId: session.accountId,
                workspaceId: input.workspaceId,
                sessionId: input.sessionId,
                sequence: session.lastSequence + 1,
                type,
                payload: payload,
                clientEventId: `opengeni:workspace-capture:${revision}`,
                turnId: input.turnId,
                turnGeneration: attempt.executionGeneration,
                turnAttemptId: attempt.id,
                turnAssociation: null,
                duplicateOfEventId: null,
                duplicateReason: null,
                producerId: "workspace-capture",
                producerSeq: revision,
                occurredAt: capturedAt,
              },
              "payload",
              "payloadCodecVersion",
            ),
          )
          .returning();
        if (!event) throw new Error("Workspace capture announcement was not inserted");
        if (session.parentSessionId) {
          await advanceChildIdleEpisodeTx(tx as unknown as Database, session, event.sequence);
        }
        return { revision, events: [mapEvent(event)] };
      }),
  );
}

/**
 * Fenced insert of a capture revision at an EXPLICIT revision (the caller
 * assigns it as prevRevision+1 so the manifest blob — written before this insert
 * — can embed the same number). Writes ONLY when a warm lease with the expected
 * epoch still exists for the sandbox group (the same supersession guard
 * persistWarmSnapshot uses, expressed as an EXISTS on sandbox_leases). Returns
 * the assigned revision, or null when the fence rejected the write (interrupted
 * attempt, cancelled/superseded turn, or released/superseded lease). Captures for
 * one session are serialized (one turn at a time), so the explicit revision never
 * races the unique (session_id, revision) index.
 */
export async function insertWorkspaceCapture(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    sessionId: string;
    turnId: string;
    attemptId: string;
    sandboxGroupId: string;
    expectedEpoch: number;
    revision: number;
    manifestKey: string;
    blobKeys: string[];
    sizeBytes: number;
    stats: Record<string, unknown>;
    capturedAt?: Date;
  },
): Promise<WorkspaceCaptureCommitResult | null> {
  return await commitWorkspaceCaptureRevision(db, {
    ...input,
    state: "available",
    // The tree index is embedded in the manifest; no separate tree object.
    treeIndexKey: null,
  });
}

/**
 * Persist an epoch-fenced degraded capture marker.
 *
 * Repository discovery is part of the capture's authority boundary: if the
 * platform cannot prove discovery completed, it must not publish an
 * authoritative-looking `available` capture with zero repositories. The
 * marker deliberately has no manifest/blob keys, so readers fall back to the
 * live box while still receiving an explicit degraded reason.
 */
export async function insertFailedWorkspaceCapture(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    sessionId: string;
    turnId: string;
    attemptId: string;
    sandboxGroupId: string;
    expectedEpoch: number;
    revision: number;
    stats: Record<string, unknown>;
    capturedAt?: Date;
  },
): Promise<WorkspaceCaptureCommitResult | null> {
  return await commitWorkspaceCaptureRevision(db, {
    ...input,
    state: "failed",
    manifestKey: null,
    treeIndexKey: null,
    blobKeys: [],
    sizeBytes: 0,
  });
}

/** The newest capture for a session (highest revision), or null if none. */
export async function latestWorkspaceCapture(
  db: Database,
  workspaceId: string,
  sessionId: string,
): Promise<WorkspaceCaptureRow | null> {
  return await withWorkspaceRls(db, workspaceId, async (scopedDb) => {
    const rows = await scopedDb.execute<Parameters<typeof mapWorkspaceCaptureRow>[0]>(sql`
      select ${WORKSPACE_CAPTURE_COLUMNS} from workspace_captures
      where session_id = ${sessionId}
      order by revision desc
      limit 1
    `);
    return rows.length ? mapWorkspaceCaptureRow(rows[0]!) : null;
  });
}

export type SessionWorkspaceCaptureLookup = {
  sessionExists: boolean;
  capture: WorkspaceCaptureRow | null;
};

/**
 * Resolve session existence and its newest capture in one RLS-scoped query.
 *
 * The capture metadata endpoint only needs existence for its 404 contract. Using
 * `getSession` there mapped the complete session, MCP metadata, and control
 * projection before issuing a second transaction for the capture. A lateral
 * lookup preserves the exact absent-session / absent-capture distinction without
 * loading unrelated session state or adding another database round trip.
 */
export async function sessionLatestWorkspaceCapture(
  db: Database,
  workspaceId: string,
  sessionId: string,
): Promise<SessionWorkspaceCaptureLookup> {
  return await withWorkspaceRls(db, workspaceId, async (scopedDb) => {
    const rows = await scopedDb.execute<{
      found_session_id: string;
      capture_id: string | null;
      capture_session_id: string | null;
      capture_turn_id: string | null;
      capture_revision: number | string | null;
      capture_lease_epoch: number | string | null;
      capture_state: string | null;
      capture_manifest_key: string | null;
      capture_tree_index_key: string | null;
      capture_blob_keys: unknown;
      capture_size_bytes: number | string | null;
      capture_stats: unknown;
      capture_captured_at: string | Date | null;
    }>(sql`
      select
        sessions.id as found_session_id,
        capture.id as capture_id,
        capture.session_id as capture_session_id,
        capture.turn_id as capture_turn_id,
        capture.revision as capture_revision,
        capture.lease_epoch as capture_lease_epoch,
        capture.state as capture_state,
        capture.manifest_key as capture_manifest_key,
        capture.tree_index_key as capture_tree_index_key,
        capture.blob_keys as capture_blob_keys,
        capture.size_bytes as capture_size_bytes,
        capture.stats as capture_stats,
        capture.captured_at as capture_captured_at
      from sessions
      left join lateral (
        select ${WORKSPACE_CAPTURE_COLUMNS}
        from workspace_captures
        where workspace_captures.session_id = sessions.id
        order by workspace_captures.revision desc
        limit 1
      ) capture on true
      where sessions.workspace_id = ${workspaceId} and sessions.id = ${sessionId}
      limit 1
    `);
    const row = rows[0];
    if (!row) return { sessionExists: false, capture: null };
    if (!row.capture_id) return { sessionExists: true, capture: null };
    return {
      sessionExists: true,
      capture: mapWorkspaceCaptureRow({
        id: row.capture_id,
        session_id: row.capture_session_id!,
        turn_id: row.capture_turn_id,
        revision: row.capture_revision!,
        lease_epoch: row.capture_lease_epoch!,
        state: row.capture_state!,
        manifest_key: row.capture_manifest_key,
        tree_index_key: row.capture_tree_index_key,
        blob_keys: row.capture_blob_keys,
        size_bytes: row.capture_size_bytes,
        stats: row.capture_stats,
        captured_at: row.capture_captured_at!,
      }),
    };
  });
}

/** A specific capture revision for a session (the M2 file route with an explicit
 *  `?revision=`), or null if that revision was never captured / already GC'd. */
export async function workspaceCaptureAtRevision(
  db: Database,
  workspaceId: string,
  sessionId: string,
  revision: number,
): Promise<WorkspaceCaptureRow | null> {
  return await withWorkspaceRls(db, workspaceId, async (scopedDb) => {
    const rows = await scopedDb.execute<Parameters<typeof mapWorkspaceCaptureRow>[0]>(sql`
      select ${WORKSPACE_CAPTURE_COLUMNS} from workspace_captures
      where session_id = ${sessionId} and revision = ${revision}
      limit 1
    `);
    return rows.length ? mapWorkspaceCaptureRow(rows[0]!) : null;
  });
}

/**
 * Plan the keep-latest-N GC for a session. Pure read + set-difference (no
 * mutation): returns the evicted rows' ids, the per-revision manifest/tree blob
 * keys (unshared — always deletable), and the after-image blob keys owned ONLY
 * by evicted revisions (union(evicted) minus union(surviving) — a content-
 * addressed blob shared with a surviving revision is NEVER deleted). The caller
 * deletes storage first (idempotent), then deletes the rows (F9 ordering — the
 * new revision is already committed by the time GC runs).
 */
export type WorkspaceCaptureGcRow = {
  id: string;
  manifestKey: string | null;
  treeIndexKey: string | null;
  blobKeys: string[];
};

export type WorkspaceCaptureGcPlan = {
  evictedRowIds: string[];
  deleteBlobKeys: string[];
  deletePerRevisionKeys: string[];
};

/**
 * Pure keep-latest-N set-difference (extracted for direct unit testing). `rows`
 * MUST be ordered newest-revision-first. The first keepN survive; the rest are
 * evicted. A content-addressed after-image blob key owned by an evicted revision
 * is deleted ONLY when NO surviving revision also references it (shared blobs are
 * never deleted); per-revision manifest/tree keys are unshared → always deleted.
 */
export function computeWorkspaceCaptureGcPlan(
  rows: WorkspaceCaptureGcRow[],
  keepN: number,
): WorkspaceCaptureGcPlan {
  const survivors = rows.slice(0, Math.max(0, keepN));
  const evicted = rows.slice(Math.max(0, keepN));
  const survivingBlobKeys = new Set<string>();
  for (const r of survivors) for (const k of r.blobKeys) survivingBlobKeys.add(k);
  const deleteBlobKeys = new Set<string>();
  const deletePerRevisionKeys: string[] = [];
  const evictedRowIds: string[] = [];
  for (const r of evicted) {
    evictedRowIds.push(r.id);
    if (r.manifestKey) deletePerRevisionKeys.push(r.manifestKey);
    if (r.treeIndexKey) deletePerRevisionKeys.push(r.treeIndexKey);
    for (const k of r.blobKeys) if (!survivingBlobKeys.has(k)) deleteBlobKeys.add(k);
  }
  return {
    evictedRowIds,
    deleteBlobKeys: [...deleteBlobKeys],
    deletePerRevisionKeys,
  };
}

export async function planWorkspaceCaptureGc(
  db: Database,
  input: { workspaceId: string; sessionId: string; keepN: number },
): Promise<WorkspaceCaptureGcPlan> {
  return await withWorkspaceRls(db, input.workspaceId, async (scopedDb) => {
    const rows = await scopedDb.execute<{
      id: string;
      revision: number | string;
      manifest_key: string | null;
      tree_index_key: string | null;
      blob_keys: unknown;
    }>(sql`
      select id, revision, manifest_key, tree_index_key, blob_keys
      from workspace_captures
      where session_id = ${input.sessionId}
      order by revision desc
    `);
    return computeWorkspaceCaptureGcPlan(
      rows.map(
        (r: {
          id: string;
          manifest_key: string | null;
          tree_index_key: string | null;
          blob_keys: unknown;
        }) => ({
          id: r.id,
          manifestKey: r.manifest_key,
          treeIndexKey: r.tree_index_key,
          blobKeys: Array.isArray(r.blob_keys) ? (r.blob_keys as string[]) : [],
        }),
      ),
      input.keepN,
    );
  });
}

/**
 * Storage that older releases left on capture rows and that no reader uses:
 *
 * - `tree`: the separate tree-index object (`tree_index_key`). The same tree is
 *   embedded in the manifest, which is the only thing readers load.
 * - `failed_capture`: objects of a `failed` row whose manifest no reader can
 *   load. The capture route never serves a failed row, and the file route only
 *   parses manifests up to WORKSPACE_CAPTURE_MANIFEST_MAX_BYTES, so a failed
 *   row whose manifest is larger (or gone) has no reachable object: its
 *   manifest goes, and so do its blobs, except on the session's newest
 *   revision, whose blobs the next capture may reuse. A failed row with a
 *   readable manifest is left exactly as it is. Current releases write failed
 *   rows with no keys at all.
 *
 * Keys any other kept row names are never planned for deletion.
 */
export type WorkspaceCaptureLegacyStorageReason = "tree" | "failed_capture";

export type WorkspaceCaptureStorageRefRow = {
  id: string;
  revision: number;
  state: "available" | "failed";
  manifestKey: string | null;
  treeIndexKey: string | null;
  blobKeys: string[];
};

export type WorkspaceCaptureLegacyStorageClear = {
  id: string;
  clearTree: boolean;
  clearManifest: boolean;
  clearBlobs: boolean;
  /** The row's keys as planned; the clear is skipped if they changed since. */
  expected: { manifestKey: string | null; treeIndexKey: string | null; blobKeys: string[] };
};

export type WorkspaceCaptureLegacyStoragePlan = {
  clears: WorkspaceCaptureLegacyStorageClear[];
  deletes: Array<{ key: string; reason: WorkspaceCaptureLegacyStorageReason }>;
  /** Every key some row still names after the plan is applied. */
  keep: Set<string>;
};

export function computeWorkspaceCaptureLegacyStoragePlan(
  rows: WorkspaceCaptureStorageRefRow[],
  /** Whether readers can load this manifest (exists and within the reader cap). */
  manifestReadable: (key: string) => boolean,
): WorkspaceCaptureLegacyStoragePlan {
  const newestRevision = rows.reduce((max, row) => Math.max(max, row.revision), -Infinity);
  const keep = new Set<string>();
  const clears: WorkspaceCaptureLegacyStorageClear[] = [];
  const candidates = new Map<string, WorkspaceCaptureLegacyStorageReason>();
  for (const row of rows) {
    const unreadableFailed =
      row.state === "failed" && !(row.manifestKey && manifestReadable(row.manifestKey));
    const clearTree = row.treeIndexKey !== null;
    const clearManifest = unreadableFailed && row.manifestKey !== null;
    const clearBlobs =
      unreadableFailed && row.revision !== newestRevision && row.blobKeys.length > 0;
    if (row.treeIndexKey) candidates.set(row.treeIndexKey, "tree");
    if (row.manifestKey) {
      if (clearManifest) candidates.set(row.manifestKey, "failed_capture");
      else keep.add(row.manifestKey);
    }
    for (const key of row.blobKeys) {
      if (clearBlobs) candidates.set(key, "failed_capture");
      else keep.add(key);
    }
    if (clearTree || clearManifest || clearBlobs) {
      clears.push({
        id: row.id,
        clearTree,
        clearManifest,
        clearBlobs,
        expected: {
          manifestKey: row.manifestKey,
          treeIndexKey: row.treeIndexKey,
          blobKeys: row.blobKeys,
        },
      });
    }
  }
  const deletes: WorkspaceCaptureLegacyStoragePlan["deletes"] = [];
  for (const [key, reason] of candidates) {
    if (!keep.has(key)) deletes.push({ key, reason });
  }
  return { clears, deletes, keep };
}

/** Every capture row of one session with the object keys it names. */
export async function listWorkspaceCaptureStorageRefs(
  db: Database,
  input: { workspaceId: string; sessionId: string },
): Promise<WorkspaceCaptureStorageRefRow[]> {
  return await withWorkspaceRls(db, input.workspaceId, async (scopedDb) => {
    const rows = await scopedDb.execute<{
      id: string;
      revision: number | string;
      state: "available" | "failed";
      manifest_key: string | null;
      tree_index_key: string | null;
      blob_keys: unknown;
    }>(sql`
      select id, revision, state, manifest_key, tree_index_key, blob_keys
      from workspace_captures
      where workspace_id = ${input.workspaceId} and session_id = ${input.sessionId}
      order by revision desc
    `);
    return rows.map(
      (row: {
        id: string;
        revision: number | string;
        state: "available" | "failed";
        manifest_key: string | null;
        tree_index_key: string | null;
        blob_keys: unknown;
      }) => ({
        id: row.id,
        revision: Number(row.revision),
        state: row.state,
        manifestKey: row.manifest_key,
        treeIndexKey: row.tree_index_key,
        blobKeys: Array.isArray(row.blob_keys) ? (row.blob_keys as string[]) : [],
      }),
    );
  });
}

/**
 * Clear the legacy keys of one capture row, only when the row still names
 * exactly the planned keys. Clearing a manifest or blobs applies to failed rows
 * only.
 * Returns whether the row was updated.
 */
export async function clearWorkspaceCaptureLegacyKeys(
  db: Database,
  input: { workspaceId: string } & WorkspaceCaptureLegacyStorageClear,
): Promise<boolean> {
  return await withWorkspaceRls(db, input.workspaceId, async (scopedDb) => {
    const result = await scopedDb.execute<{ id: string }>(sql`
      update workspace_captures
      set tree_index_key = case when ${input.clearTree} then null else tree_index_key end,
          manifest_key = case when ${input.clearManifest} then null else manifest_key end,
          blob_keys = case when ${input.clearBlobs} then '[]'::jsonb else blob_keys end
      where id = ${input.id}
        and workspace_id = ${input.workspaceId}
        and tree_index_key is not distinct from ${input.expected.treeIndexKey}
        and manifest_key is not distinct from ${input.expected.manifestKey}
        and blob_keys = ${JSON.stringify(input.expected.blobKeys)}::jsonb
        and (not (${input.clearManifest} or ${input.clearBlobs}) or state = 'failed')
      returning id
    `);
    return result.length === 1;
  });
}

/** Delete evicted capture rows by id (call AFTER their storage blobs are gone). */
export async function deleteWorkspaceCaptureRows(
  db: Database,
  input: { workspaceId: string; rowIds: string[] },
): Promise<number> {
  if (input.rowIds.length === 0) return 0;
  return await withWorkspaceRls(db, input.workspaceId, async (scopedDb) => {
    const result = await scopedDb.execute<{ id: string }>(sql`
      delete from workspace_captures
      where id in (${sql.join(
        input.rowIds.map((id) => sql`${id}`),
        sql`, `,
      )})
      returning id
    `);
    return result.length;
  });
}
