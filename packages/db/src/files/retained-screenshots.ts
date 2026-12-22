import type { FileAsset } from "@opengeni/contracts";
import { and, eq, inArray, or, sql } from "drizzle-orm";
import * as schema from "../schema";
import {
  type Database,
  rawRows,
  retryRlsPersistence,
  withRlsContext,
  withSessionRlsActorContext,
  withWorkspaceRls,
} from "../database";
import { assertReadThroughFilesHiddenFromEarlierReleases } from "../file-read-authority";
import { lockSessionEventWriteRows } from "../session-control/write-lock";
import { mapFile } from "./files";

export type RetainedScreenshotArtifactStatus =
  | "pending"
  | "reconciling"
  | "ready"
  | "cleanup_queued"
  | "cleanup_pending"
  | "failed"
  | "expired"
  | "deleted";

export type RetainedScreenshotQuotaState = "reserved" | "ready" | "released";

export type RetainedScreenshotArtifact = {
  artifactId: string;
  accountId: string;
  workspaceId: string;
  sessionId: string | null;
  turnId: string | null;
  attemptId: string | null;
  settlementKey: string;
  toolCallId: string;
  toolOutputId: string;
  status: RetainedScreenshotArtifactStatus;
  quotaState: RetainedScreenshotQuotaState;
  mediaType: string;
  sizeBytes: number;
  sha256: string;
  /** Null for audio. */
  width: number | null;
  height: number | null;
  /** Null for media kept with its chat until the chat is deleted (recording excerpts). */
  retentionExpiresAt: Date | null;
  readyAt: Date | null;
  cleanupReason: string | null;
  lastError: string | null;
  maintenanceClaimId: string | null;
  maintenanceClaimedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
  file: FileAsset;
};

export class RetainedScreenshotQuotaExceededError extends Error {
  readonly code = "retained_screenshot_workspace_quota_exceeded";

  constructor(
    readonly quotaBytes: number,
    readonly usedBytes: number,
    readonly requestedBytes: number,
  ) {
    super(
      `Retained screenshot workspace quota exceeded: ${usedBytes} + ${requestedBytes} > ${quotaBytes}`,
    );
    this.name = "RetainedScreenshotQuotaExceededError";
  }
}

export type PrepareRetainedScreenshotArtifactInput = {
  artifactId: string;
  accountId: string;
  workspaceId: string;
  sessionId: string;
  turnId: string;
  attemptId: string;
  settlementKey: string;
  toolCallId: string;
  toolOutputId: string;
  mediaType: "image/png" | "image/jpeg" | "image/webp" | "audio/mpeg" | "audio/wav";
  sizeBytes: number;
  sha256: string;
  /** Null for audio. */
  width: number | null;
  height: number | null;
  /** Null keeps it with its chat until the chat is deleted (recording excerpts). */
  retentionExpiresAt: Date | null;
  bucket: string;
  objectKey: string;
  workspaceQuotaBytes: number;
  /** The file's name; a computer screenshot's unless given. */
  filename?: string | undefined;
  /**
   * Recording excerpts: the file's only read authority is its chat
   * (`read_through_session_id`), so whoever can read the chat sees it and no
   * read by file id serves it, instead of it becoming the turn's private file
   * owner's. Other media keep the turn's private file owner, as before.
   */
  followsChatVisibility?: boolean | undefined;
};

/**
 * Queue the workspace's oldest ready images for cleanup until at least
 * `neededBytes` are on their way out, counting images already queued. Runs
 * inside the caller's workspace-scoped transaction, which holds the quota row
 * lock, through the migration's workspace-checked SECURITY DEFINER seam: the
 * quota is workspace-wide, so eviction must see images in every session.
 * Returns the bytes leaving, which may be less than needed.
 */
async function makeRoomForRetainedScreenshot(
  tx: Database,
  input: { accountId: string; workspaceId: string; neededBytes: number },
): Promise<number> {
  const [row] = await rawRows<{ leaving: string | number }>(
    tx,
    sql`select opengeni_private.make_room_for_retained_screenshot(
      ${input.accountId}::uuid, ${input.workspaceId}::uuid, ${input.neededBytes}::bigint
    ) as leaving`,
  );
  return Number(row?.leaving ?? 0);
}

/**
 * Reserve quota and create one deterministic pending file/artifact pair.
 * Replays return the original row only when every immutable identity and byte
 * fact matches; a UUID/settlement collision fails closed.
 */
export async function prepareRetainedScreenshotArtifact(
  db: Database,
  input: PrepareRetainedScreenshotArtifactInput,
): Promise<{ artifact: RetainedScreenshotArtifact; created: boolean }> {
  return await retryRlsPersistence(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    {
      stage: "retained_screenshot_prepare",
      correlationId: input.settlementKey,
    },
    async (scopedDb) =>
      await scopedDb.transaction(async (txRaw) => {
        const tx = txRaw as unknown as Database;
        const locks = await lockSessionEventWriteRows(tx, {
          workspaceId: input.workspaceId,
          controlLock: "none",
          sessionIds: [input.sessionId],
          turnIds: [input.turnId],
          attemptIds: [input.attemptId],
        });
        if (!locks.sessions[0] || !locks.turns[0] || !locks.attempts[0]) {
          throw new Error(
            `Retained screenshot parent rows missing: ${input.sessionId}/${input.turnId}/${input.attemptId}`,
          );
        }
        await tx
          .insert(schema.workspaceScreenshotQuotas)
          .values({
            accountId: input.accountId,
            workspaceId: input.workspaceId,
          })
          .onConflictDoNothing({
            target: schema.workspaceScreenshotQuotas.workspaceId,
          });

        const [existing] = await tx
          .select({
            artifact: schema.retainedScreenshotArtifacts,
            file: schema.files,
          })
          .from(schema.retainedScreenshotArtifacts)
          .innerJoin(
            schema.files,
            and(
              eq(schema.files.workspaceId, schema.retainedScreenshotArtifacts.workspaceId),
              eq(schema.files.id, schema.retainedScreenshotArtifacts.artifactId),
            ),
          )
          .where(eq(schema.retainedScreenshotArtifacts.settlementKey, input.settlementKey))
          .for("update")
          .limit(1);
        if (existing) {
          const artifact = mapRetainedScreenshotArtifact(existing.artifact, existing.file);
          assertRetainedScreenshotReplayMatches(artifact, input);
          return { artifact, created: false };
        }

        const [quota] = await tx
          .select()
          .from(schema.workspaceScreenshotQuotas)
          .where(eq(schema.workspaceScreenshotQuotas.workspaceId, input.workspaceId))
          .for("update")
          .limit(1);
        if (!quota) {
          throw new Error(`Screenshot quota row not found: ${input.workspaceId}`);
        }
        const usedBytes = quota.reservedBytes + quota.readyBytes;
        const neededBytes = usedBytes + input.sizeBytes - input.workspaceQuotaBytes;
        if (neededBytes > 0) {
          // A full quota keeps the newest images: the workspace's oldest
          // images are queued for cleanup to make room. Only an image larger
          // than the whole quota is refused.
          const leavingBytes =
            input.sizeBytes > input.workspaceQuotaBytes
              ? 0
              : await makeRoomForRetainedScreenshot(tx, {
                  accountId: input.accountId,
                  workspaceId: input.workspaceId,
                  neededBytes,
                });
          if (leavingBytes < neededBytes) {
            throw new RetainedScreenshotQuotaExceededError(
              input.workspaceQuotaBytes,
              usedBytes - leavingBytes,
              input.sizeBytes,
            );
          }
        }

        if (input.followsChatVisibility) {
          await assertReadThroughFilesHiddenFromEarlierReleases(tx);
        }
        const [file] = await tx
          .insert(schema.files)
          .values({
            id: input.artifactId,
            privateOwnerSubjectIds: input.followsChatVisibility
              ? null
              : sql`CASE WHEN nullif(current_setting('opengeni.private_file_owner',true),'') IS NULL THEN NULL ELSE ARRAY[current_setting('opengeni.private_file_owner',true)] END`,
            readThroughSessionId: input.followsChatVisibility ? input.sessionId : null,
            accountId: input.accountId,
            workspaceId: input.workspaceId,
            status: "pending_upload",
            filename: input.filename ?? `computer-screenshot-${input.artifactId}.png`,
            safeFilename: input.filename ?? `computer-screenshot-${input.artifactId}.png`,
            contentType: input.mediaType,
            sizeBytes: input.sizeBytes,
            sha256: input.sha256,
            bucket: input.bucket,
            objectKey: input.objectKey,
          })
          .returning();
        if (!file) throw new Error("Failed to create retained screenshot file");

        const [artifact] = await tx
          .insert(schema.retainedScreenshotArtifacts)
          .values({
            artifactId: input.artifactId,
            accountId: input.accountId,
            workspaceId: input.workspaceId,
            sessionId: input.sessionId,
            turnId: input.turnId,
            attemptId: input.attemptId,
            settlementKey: input.settlementKey,
            toolCallId: input.toolCallId,
            toolOutputId: input.toolOutputId,
            status: "pending",
            quotaState: "reserved",
            mediaType: input.mediaType,
            sizeBytes: input.sizeBytes,
            sha256: input.sha256,
            width: input.width,
            height: input.height,
            retentionExpiresAt: input.retentionExpiresAt,
          })
          .returning();
        if (!artifact) throw new Error("Failed to create retained screenshot artifact");

        await tx
          .update(schema.workspaceScreenshotQuotas)
          .set({
            reservedBytes: sql`${schema.workspaceScreenshotQuotas.reservedBytes} + ${input.sizeBytes}`,
            updatedAt: new Date(),
          })
          .where(eq(schema.workspaceScreenshotQuotas.workspaceId, input.workspaceId));

        return {
          artifact: mapRetainedScreenshotArtifact(artifact, file),
          created: true,
        };
      }),
  );
}

/** Settle one exact pending/reconciling artifact ready and move its quota once. */
export async function settleRetainedScreenshotArtifactReady(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    artifactId: string;
    settlementKey: string;
    maintenanceClaimId?: string;
  },
): Promise<RetainedScreenshotArtifact> {
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) =>
      await scopedDb.transaction(async (tx) => {
        const [artifact] = await tx
          .select()
          .from(schema.retainedScreenshotArtifacts)
          .where(
            and(
              eq(schema.retainedScreenshotArtifacts.workspaceId, input.workspaceId),
              eq(schema.retainedScreenshotArtifacts.artifactId, input.artifactId),
            ),
          )
          .for("update")
          .limit(1);
        if (!artifact || artifact.settlementKey !== input.settlementKey) {
          throw new Error(`Retained screenshot settlement not found: ${input.artifactId}`);
        }
        const [quota] = await tx
          .select()
          .from(schema.workspaceScreenshotQuotas)
          .where(eq(schema.workspaceScreenshotQuotas.workspaceId, input.workspaceId))
          .for("update")
          .limit(1);
        const [file] = await tx
          .select()
          .from(schema.files)
          .where(
            and(
              eq(schema.files.workspaceId, input.workspaceId),
              eq(schema.files.id, input.artifactId),
            ),
          )
          .for("update")
          .limit(1);
        if (!quota || !file)
          throw new Error(`Retained screenshot backing rows missing: ${input.artifactId}`);
        if (
          artifact.status === "ready" &&
          artifact.quotaState === "ready" &&
          file.status === "ready"
        ) {
          return mapRetainedScreenshotArtifact(artifact, file);
        }
        if (artifact.status !== "pending" && artifact.status !== "reconciling") {
          throw new Error(`Retained screenshot is ${artifact.status}: ${input.artifactId}`);
        }
        if (artifact.quotaState !== "reserved") {
          throw new Error(
            `Retained screenshot quota state is ${artifact.quotaState}: ${input.artifactId}`,
          );
        }
        if (
          input.maintenanceClaimId !== undefined &&
          artifact.maintenanceClaimId !== input.maintenanceClaimId
        ) {
          throw new Error(
            `Retained screenshot maintenance claim was superseded: ${input.artifactId}`,
          );
        }
        if (quota.reservedBytes < artifact.sizeBytes) {
          throw new Error(
            `Retained screenshot reserved-byte invariant failed: ${input.artifactId}`,
          );
        }
        const now = new Date();
        const [updatedArtifact] = await tx
          .update(schema.retainedScreenshotArtifacts)
          .set({
            status: "ready",
            quotaState: "ready",
            readyAt: now,
            cleanupReason: null,
            lastError: null,
            maintenanceClaimId: null,
            maintenanceClaimedAt: null,
            updatedAt: now,
          })
          .where(eq(schema.retainedScreenshotArtifacts.artifactId, artifact.artifactId))
          .returning();
        const [updatedFile] = await tx
          .update(schema.files)
          .set({ status: "ready", updatedAt: now })
          .where(eq(schema.files.id, artifact.artifactId))
          .returning();
        await tx
          .update(schema.workspaceScreenshotQuotas)
          .set({
            reservedBytes: sql`${schema.workspaceScreenshotQuotas.reservedBytes} - ${artifact.sizeBytes}`,
            readyBytes: sql`${schema.workspaceScreenshotQuotas.readyBytes} + ${artifact.sizeBytes}`,
            updatedAt: now,
          })
          .where(eq(schema.workspaceScreenshotQuotas.workspaceId, input.workspaceId));
        if (!updatedArtifact || !updatedFile) {
          throw new Error(`Failed to settle retained screenshot: ${input.artifactId}`);
        }
        return mapRetainedScreenshotArtifact(updatedArtifact, updatedFile);
      }),
  );
}

/** Record a bounded diagnostic while preserving retryable pending truth. */
export async function recordRetainedScreenshotArtifactError(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    artifactId: string;
    settlementKey: string;
    error: string;
  },
): Promise<void> {
  await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) => {
      await scopedDb
        .update(schema.retainedScreenshotArtifacts)
        .set({ lastError: input.error.slice(0, 512), updatedAt: new Date() })
        .where(
          and(
            eq(schema.retainedScreenshotArtifacts.workspaceId, input.workspaceId),
            eq(schema.retainedScreenshotArtifacts.artifactId, input.artifactId),
            eq(schema.retainedScreenshotArtifacts.settlementKey, input.settlementKey),
            sql`${schema.retainedScreenshotArtifacts.status} in ('pending', 'reconciling')`,
          ),
        );
    },
  );
}

/** Session-qualified lookup: a screenshot from another session is indistinguishable from absent. */
export async function getRetainedScreenshotArtifact(
  db: Database,
  workspaceId: string,
  sessionId: string,
  artifactId: string,
): Promise<RetainedScreenshotArtifact | null> {
  return await withWorkspaceRls(db, workspaceId, async (scopedDb) => {
    const [row] = await scopedDb
      .select({
        artifact: schema.retainedScreenshotArtifacts,
        file: schema.files,
      })
      .from(schema.retainedScreenshotArtifacts)
      .innerJoin(
        schema.files,
        and(
          eq(schema.files.workspaceId, schema.retainedScreenshotArtifacts.workspaceId),
          eq(schema.files.id, schema.retainedScreenshotArtifacts.artifactId),
        ),
      )
      .where(retainedScreenshotSessionArtifactPredicate(workspaceId, sessionId, artifactId))
      .limit(1);
    return row ? mapRetainedScreenshotArtifact(row.artifact, row.file) : null;
  });
}

/**
 * This session's own retained screenshots among `artifactIds`, in one query.
 * Screenshots a fork reaches through its ancestry are left out; resolve each
 * of those with getRetainedScreenshotArtifact, which proves the copied receipt.
 */
export async function getSessionRetainedScreenshotArtifacts(
  db: Database,
  workspaceId: string,
  sessionId: string,
  artifactIds: readonly string[],
): Promise<Map<string, RetainedScreenshotArtifact>> {
  const found = new Map<string, RetainedScreenshotArtifact>();
  if (artifactIds.length === 0) return found;
  return await withWorkspaceRls(db, workspaceId, async (scopedDb) => {
    const rows = await scopedDb
      .select({
        artifact: schema.retainedScreenshotArtifacts,
        file: schema.files,
      })
      .from(schema.retainedScreenshotArtifacts)
      .innerJoin(
        schema.files,
        and(
          eq(schema.files.workspaceId, schema.retainedScreenshotArtifacts.workspaceId),
          eq(schema.files.id, schema.retainedScreenshotArtifacts.artifactId),
        ),
      )
      .where(
        and(
          eq(schema.retainedScreenshotArtifacts.workspaceId, workspaceId),
          eq(schema.retainedScreenshotArtifacts.sessionId, sessionId),
          inArray(schema.retainedScreenshotArtifacts.artifactId, [...new Set(artifactIds)]),
        ),
      );
    for (const row of rows) {
      found.set(row.artifact.artifactId, mapRetainedScreenshotArtifact(row.artifact, row.file));
    }
    return found;
  });
}

function retainedScreenshotSessionArtifactPredicate(
  workspaceId: string,
  sessionId: string,
  artifactId: string,
) {
  return and(
    eq(schema.retainedScreenshotArtifacts.workspaceId, workspaceId),
    or(
      eq(schema.retainedScreenshotArtifacts.sessionId, sessionId),
      // A fork copies canonical receipts, not the original artifact row.
      // Require both recorded ancestry and an actually copied image receipt;
      // knowing an ancestor artifact UUID is not enough. All reads retain RLS.
      sql`exists (
        with recursive lineage(id, parent_id) as (
          select s.id, s.forked_from_session_id from sessions s
          where s.workspace_id = ${workspaceId} and s.id = ${sessionId}
          union
          select s.id, s.forked_from_session_id from sessions s
          join lineage l on s.id = l.parent_id
          where s.workspace_id = ${workspaceId}
        )
        select 1 from lineage l
        where l.id = ${schema.retainedScreenshotArtifacts.sessionId}
          and exists (
            select 1 from session_history_items h
            where h.workspace_id = ${workspaceId} and h.session_id = ${sessionId}
              and h.turn_id is null
              and (
                h.item @> ${JSON.stringify({ output: { type: "retained_artifact", artifact: { artifactId } } })}::jsonb
                or h.item @> ${JSON.stringify({ output: [{ image: { type: "retained_artifact", artifact: { artifactId } } }] })}::jsonb
                or h.item @> ${JSON.stringify({ output: { content: [{ image: { type: "retained_artifact", artifact: { artifactId } } }] } })}::jsonb
                or h.item @> ${JSON.stringify({ output: [{ file: { type: "retained_artifact", artifact: { artifactId } } }] })}::jsonb
              )
          )
      )`,
    ),
    eq(schema.retainedScreenshotArtifacts.artifactId, artifactId),
  );
}

/** Recover a legacy damaged receipt only when its tool call has one exact
 * screenshot in this session. Never infer an artifact across fork ancestry. */
export async function getRetainedScreenshotArtifactForToolCall(
  db: Database,
  workspaceId: string,
  sessionId: string,
  toolCallId: string,
): Promise<RetainedScreenshotArtifact | null> {
  return await withWorkspaceRls(db, workspaceId, async (scopedDb) => {
    const rows = await scopedDb
      .select({ artifact: schema.retainedScreenshotArtifacts, file: schema.files })
      .from(schema.retainedScreenshotArtifacts)
      .innerJoin(
        schema.files,
        and(
          eq(schema.files.workspaceId, schema.retainedScreenshotArtifacts.workspaceId),
          eq(schema.files.id, schema.retainedScreenshotArtifacts.artifactId),
        ),
      )
      .where(
        and(
          eq(schema.retainedScreenshotArtifacts.workspaceId, workspaceId),
          eq(schema.retainedScreenshotArtifacts.sessionId, sessionId),
          eq(schema.retainedScreenshotArtifacts.toolCallId, toolCallId),
        ),
      )
      .limit(2);
    return rows.length === 1
      ? mapRetainedScreenshotArtifact(rows[0]!.artifact, rows[0]!.file)
      : null;
  });
}

/** Recover a legacy damaged receipt's artifact id when its tool call has one
 * exact screenshot in this session whose file the current file authority hides.
 * The file foreign key restricts deleting a file while its artifact row exists,
 * so such a row is an authority exclusion, never a deletion. Returns only the
 * id; the caller projects it as a neutral receipt without bytes. */
export async function getWithheldRetainedScreenshotArtifactIdForToolCall(
  db: Database,
  workspaceId: string,
  sessionId: string,
  toolCallId: string,
): Promise<string | null> {
  return await withWorkspaceRls(db, workspaceId, async (scopedDb) => {
    const rows = await scopedDb
      .select({
        artifactId: schema.retainedScreenshotArtifacts.artifactId,
        fileId: schema.files.id,
      })
      .from(schema.retainedScreenshotArtifacts)
      .leftJoin(
        schema.files,
        and(
          eq(schema.files.workspaceId, schema.retainedScreenshotArtifacts.workspaceId),
          eq(schema.files.id, schema.retainedScreenshotArtifacts.artifactId),
        ),
      )
      .where(
        and(
          eq(schema.retainedScreenshotArtifacts.workspaceId, workspaceId),
          eq(schema.retainedScreenshotArtifacts.sessionId, sessionId),
          eq(schema.retainedScreenshotArtifacts.toolCallId, toolCallId),
        ),
      )
      .limit(2);
    return rows.length === 1 && rows[0]!.fileId === null ? rows[0]!.artifactId : null;
  });
}

export type RetainedScreenshotMaintenanceClaim = {
  action: "reconcile" | "delete";
  claimId: string;
  artifactId: string;
  accountId: string;
  workspaceId: string;
  sessionId: string | null;
  objectKey: string;
  mediaType: string;
  sizeBytes: number;
  sha256: string;
  width: number | null;
  height: number | null;
  retentionExpiresAt: Date | null;
  cleanupReason: string | null;
};

/** Bounded global claim through the migration's sole FORCE-RLS bypass. */
export async function claimRetainedScreenshotMaintenance(
  db: Database,
  input: { pendingGraceMs: number; claimTimeoutMs: number; limit: number },
): Promise<RetainedScreenshotMaintenanceClaim[]> {
  const rows = await rawRows<{
    action: "reconcile" | "delete";
    claim_id: string;
    artifact_id: string;
    account_id: string;
    workspace_id: string;
    session_id: string | null;
    object_key: string;
    media_type: string;
    size_bytes: string | number;
    sha256: string;
    width: number | null;
    height: number | null;
    retention_expires_at: Date | null;
    cleanup_reason: string | null;
  }>(
    db,
    sql`
      select * from opengeni_private.claim_retained_screenshot_maintenance(
        ${input.pendingGraceMs}, ${input.claimTimeoutMs}, ${input.limit}
      )
    `,
  );
  return rows.map((row) => ({
    action: row.action,
    claimId: row.claim_id,
    artifactId: row.artifact_id,
    accountId: row.account_id,
    workspaceId: row.workspace_id,
    sessionId: row.session_id,
    objectKey: row.object_key,
    mediaType: row.media_type,
    sizeBytes: Number(row.size_bytes),
    sha256: row.sha256,
    width: row.width,
    height: row.height,
    retentionExpiresAt: row.retention_expires_at ? new Date(row.retention_expires_at) : null,
    cleanupReason: row.cleanup_reason,
  }));
}

/**
 * Atomically transfer one exact reconcile claim into cleanup ownership before
 * any provider delete. A concurrent ready settlement clears/replaces the claim
 * and makes this a stale no-op.
 */
export async function promoteRetainedScreenshotMaintenanceCleanup(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    artifactId: string;
    claimId: string;
    cleanupReason: string;
  },
): Promise<boolean> {
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) => {
      const [updated] = await scopedDb
        .update(schema.retainedScreenshotArtifacts)
        .set({
          status: "cleanup_pending",
          cleanupReason: input.cleanupReason.slice(0, 128),
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(schema.retainedScreenshotArtifacts.workspaceId, input.workspaceId),
            eq(schema.retainedScreenshotArtifacts.artifactId, input.artifactId),
            eq(schema.retainedScreenshotArtifacts.status, "reconciling"),
            eq(schema.retainedScreenshotArtifacts.maintenanceClaimId, input.claimId),
          ),
        )
        .returning({
          artifactId: schema.retainedScreenshotArtifacts.artifactId,
        });
      return updated !== undefined;
    },
  );
}

/**
 * Complete a claimed reconcile/delete operation and release exactly one quota
 * bucket. A lost response is idempotent on the requested terminal state.
 */
export async function completeRetainedScreenshotMaintenance(
  db: Database,
  input: Parameters<typeof completeRetainedScreenshotMaintenanceInOwnerScope>[1],
): Promise<boolean> {
  return withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (tx) => {
      const [claim] = await tx
        .select({
          owner: schema.retainedScreenshotArtifacts.privateFileOwnerSubjectId,
          claimId: schema.retainedScreenshotArtifacts.maintenanceClaimId,
          status: schema.retainedScreenshotArtifacts.status,
        })
        .from(schema.retainedScreenshotArtifacts)
        .where(
          and(
            eq(schema.retainedScreenshotArtifacts.accountId, input.accountId),
            eq(schema.retainedScreenshotArtifacts.workspaceId, input.workspaceId),
            eq(schema.retainedScreenshotArtifacts.artifactId, input.artifactId),
          ),
        )
        .limit(1);
      if (
        claim &&
        claim.claimId !== input.claimId &&
        !(claim.claimId === null && claim.status === input.outcome)
      )
        return false;
      // Maintenance runs without an acting subject, which keeps every session
      // in the workspace visible, including another member's private chat. A
      // service subject would hide user-private sessions, and with them their
      // screenshot rows, so expiry could never settle. Only an image held as
      // a private file needs an actor, and then it acts as that file's owner:
      // the owner's own private sessions stay visible to it.
      if (!claim?.owner) return completeRetainedScreenshotMaintenanceInOwnerScope(tx, input);
      return withSessionRlsActorContext(
        {
          subjectId: "service:retained-screenshot-maintenance",
          initiatingHumanSubjectId: claim.owner,
          privateFileOwnerSubjectId: claim.owner,
        },
        () => completeRetainedScreenshotMaintenanceInOwnerScope(tx, input),
      );
    },
  );
}

async function completeRetainedScreenshotMaintenanceInOwnerScope(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    artifactId: string;
    claimId: string;
    outcome: "ready" | "failed" | "expired" | "deleted";
  },
): Promise<boolean> {
  if (input.outcome === "ready") {
    const current = await getRetainedScreenshotArtifactByWorkspace(
      db,
      input.accountId,
      input.workspaceId,
      input.artifactId,
    );
    if (!current) return false;
    await settleRetainedScreenshotArtifactReady(db, {
      accountId: input.accountId,
      workspaceId: input.workspaceId,
      artifactId: input.artifactId,
      settlementKey: current.settlementKey,
      maintenanceClaimId: input.claimId,
    });
    return true;
  }
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) =>
      await scopedDb.transaction(async (tx) => {
        const [artifact] = await tx
          .select()
          .from(schema.retainedScreenshotArtifacts)
          .where(
            and(
              eq(schema.retainedScreenshotArtifacts.workspaceId, input.workspaceId),
              eq(schema.retainedScreenshotArtifacts.artifactId, input.artifactId),
            ),
          )
          .for("update")
          .limit(1);
        if (!artifact) {
          if (input.outcome !== "deleted") return false;
          const [file] = await tx
            .select({ id: schema.files.id })
            .from(schema.files)
            .where(
              and(
                eq(schema.files.workspaceId, input.workspaceId),
                eq(schema.files.id, input.artifactId),
              ),
            )
            .limit(1);
          return file === undefined;
        }
        if (artifact.status === input.outcome && artifact.quotaState === "released") {
          if (input.outcome !== "deleted") return true;
          await tx
            .delete(schema.retainedScreenshotArtifacts)
            .where(
              and(
                eq(schema.retainedScreenshotArtifacts.workspaceId, input.workspaceId),
                eq(schema.retainedScreenshotArtifacts.artifactId, input.artifactId),
              ),
            );
          await tx
            .delete(schema.files)
            .where(
              and(
                eq(schema.files.workspaceId, input.workspaceId),
                eq(schema.files.id, input.artifactId),
              ),
            );
          return true;
        }
        if (
          artifact.status !== "cleanup_pending" ||
          artifact.maintenanceClaimId !== input.claimId
        ) {
          return false;
        }
        const [quota] = await tx
          .select()
          .from(schema.workspaceScreenshotQuotas)
          .where(eq(schema.workspaceScreenshotQuotas.workspaceId, input.workspaceId))
          .for("update")
          .limit(1);
        const [file] = await tx
          .select()
          .from(schema.files)
          .where(
            and(
              eq(schema.files.workspaceId, input.workspaceId),
              eq(schema.files.id, input.artifactId),
            ),
          )
          .for("update")
          .limit(1);
        if (!quota || !file) return false;
        if (artifact.quotaState === "released") {
          throw new Error(
            `Retained screenshot quota was already released before terminal settlement: ${input.artifactId}`,
          );
        }
        if (
          artifact.quotaState === "ready"
            ? quota.readyBytes < artifact.sizeBytes
            : quota.reservedBytes < artifact.sizeBytes
        ) {
          throw new Error(`Retained screenshot quota invariant failed: ${input.artifactId}`);
        }
        const now = new Date();
        await tx
          .update(schema.retainedScreenshotArtifacts)
          .set({
            status: input.outcome,
            quotaState: "released",
            cleanupReason: artifact.cleanupReason ?? input.outcome,
            maintenanceClaimId: null,
            maintenanceClaimedAt: null,
            updatedAt: now,
          })
          .where(
            and(
              eq(schema.retainedScreenshotArtifacts.workspaceId, input.workspaceId),
              eq(schema.retainedScreenshotArtifacts.artifactId, input.artifactId),
            ),
          );
        await tx
          .update(schema.workspaceScreenshotQuotas)
          .set({
            ...(artifact.quotaState === "ready"
              ? {
                  readyBytes: sql`${schema.workspaceScreenshotQuotas.readyBytes} - ${artifact.sizeBytes}`,
                }
              : {
                  reservedBytes: sql`${schema.workspaceScreenshotQuotas.reservedBytes} - ${artifact.sizeBytes}`,
                }),
            updatedAt: now,
          })
          .where(eq(schema.workspaceScreenshotQuotas.workspaceId, input.workspaceId));
        if (input.outcome === "deleted") {
          await tx
            .delete(schema.retainedScreenshotArtifacts)
            .where(
              and(
                eq(schema.retainedScreenshotArtifacts.workspaceId, input.workspaceId),
                eq(schema.retainedScreenshotArtifacts.artifactId, input.artifactId),
              ),
            );
          await tx
            .delete(schema.files)
            .where(
              and(
                eq(schema.files.workspaceId, input.workspaceId),
                eq(schema.files.id, input.artifactId),
              ),
            );
        } else {
          await tx
            .update(schema.files)
            .set({ status: input.outcome, updatedAt: now })
            .where(
              and(
                eq(schema.files.workspaceId, input.workspaceId),
                eq(schema.files.id, input.artifactId),
              ),
            );
        }
        return true;
      }),
  );
}

export async function getWorkspaceScreenshotQuota(
  db: Database,
  workspaceId: string,
): Promise<{ reservedBytes: number; readyBytes: number } | null> {
  return await withWorkspaceRls(db, workspaceId, async (scopedDb) => {
    const [row] = await scopedDb
      .select({
        reservedBytes: schema.workspaceScreenshotQuotas.reservedBytes,
        readyBytes: schema.workspaceScreenshotQuotas.readyBytes,
      })
      .from(schema.workspaceScreenshotQuotas)
      .where(eq(schema.workspaceScreenshotQuotas.workspaceId, workspaceId))
      .limit(1);
    return row ?? null;
  });
}

async function getRetainedScreenshotArtifactByWorkspace(
  db: Database,
  accountId: string,
  workspaceId: string,
  artifactId: string,
): Promise<RetainedScreenshotArtifact | null> {
  return await withRlsContext(db, { accountId, workspaceId }, async (scopedDb) => {
    const [row] = await scopedDb
      .select({
        artifact: schema.retainedScreenshotArtifacts,
        file: schema.files,
      })
      .from(schema.retainedScreenshotArtifacts)
      .innerJoin(schema.files, eq(schema.files.id, schema.retainedScreenshotArtifacts.artifactId))
      .where(
        and(
          eq(schema.retainedScreenshotArtifacts.workspaceId, workspaceId),
          eq(schema.retainedScreenshotArtifacts.artifactId, artifactId),
        ),
      )
      .limit(1);
    return row ? mapRetainedScreenshotArtifact(row.artifact, row.file) : null;
  });
}

function assertRetainedScreenshotReplayMatches(
  artifact: RetainedScreenshotArtifact,
  input: PrepareRetainedScreenshotArtifactInput,
): void {
  const exact =
    artifact.artifactId === input.artifactId &&
    artifact.accountId === input.accountId &&
    artifact.workspaceId === input.workspaceId &&
    artifact.sessionId === input.sessionId &&
    artifact.turnId === input.turnId &&
    artifact.attemptId === input.attemptId &&
    artifact.toolCallId === input.toolCallId &&
    artifact.toolOutputId === input.toolOutputId &&
    artifact.mediaType === input.mediaType &&
    artifact.sizeBytes === input.sizeBytes &&
    artifact.sha256 === input.sha256 &&
    artifact.width === input.width &&
    artifact.height === input.height &&
    artifact.file.bucket === input.bucket &&
    artifact.file.objectKey === input.objectKey;
  if (!exact) {
    throw new Error(`Retained screenshot settlement identity conflict: ${input.settlementKey}`);
  }
}

function mapRetainedScreenshotArtifact(
  artifact: typeof schema.retainedScreenshotArtifacts.$inferSelect,
  file: typeof schema.files.$inferSelect,
): RetainedScreenshotArtifact {
  return {
    artifactId: artifact.artifactId,
    accountId: artifact.accountId,
    workspaceId: artifact.workspaceId,
    sessionId: artifact.sessionId,
    turnId: artifact.turnId,
    attemptId: artifact.attemptId,
    settlementKey: artifact.settlementKey,
    toolCallId: artifact.toolCallId,
    toolOutputId: artifact.toolOutputId,
    status: artifact.status as RetainedScreenshotArtifactStatus,
    quotaState: artifact.quotaState as RetainedScreenshotQuotaState,
    mediaType: artifact.mediaType,
    sizeBytes: artifact.sizeBytes,
    sha256: artifact.sha256,
    width: artifact.width,
    height: artifact.height,
    retentionExpiresAt: artifact.retentionExpiresAt,
    readyAt: artifact.readyAt,
    cleanupReason: artifact.cleanupReason,
    lastError: artifact.lastError,
    maintenanceClaimId: artifact.maintenanceClaimId,
    maintenanceClaimedAt: artifact.maintenanceClaimedAt,
    createdAt: artifact.createdAt,
    updatedAt: artifact.updatedAt,
    file: mapFile(file),
  };
}
