import { collectSessionContentGarbagePass, compactLegacySessionContent } from "@opengeni/db";
import { withActivityLivenessHeartbeat, type ActivityLivenessOptions } from "./activity-liveness";
import type { ControlActivityServices } from "./types";

/** Rows per content kind rewritten by one compaction batch. */
export const SESSION_CONTENT_COMPACTION_ROWS_PER_PASS = 200;
/** Soft budget for one pass; the workflow's activity timeout is 15 minutes. */
export const SESSION_STORAGE_PASS_BUDGET_MS = 10 * 60 * 1_000;

export type MaintainSessionStorageResult = {
  contentCompaction: { scanned: number; compacted: number; skipped: number; failed: number };
  contentCollection: {
    available: boolean;
    sessions: number;
    deleted: number;
    failed: number;
    /** Shared workspace values no session names any more. */
    shared?: { available: boolean; workspaces: number; deleted: number; failed: number };
  };
};

export type SessionStorageActivityOptions = {
  compactionRowsPerPass?: number;
  compactLegacyContent?: typeof compactLegacySessionContent;
  collectContentGarbage?: typeof collectSessionContentGarbagePass;
  timeBudgetMs?: number;
  now?: () => number;
  /** Liveness heartbeat (tests inject the activity context). */
  liveness?: ActivityLivenessOptions;
};

/**
 * Deployment-wide session storage maintenance: legacy content compaction, then
 * deletion of session content blobs nothing refers to any more. Both are
 * lossless (the database proves every rewrite, and deletes only unreferenced
 * blobs) and therefore always on, and each keeps working through its backlog
 * while the pass has budget left. Streamed text deltas need no pass: the turn
 * writer stores each flush's adjacent fragments as one row.
 */
export function createSessionStorageActivities(
  services: () => Promise<ControlActivityServices>,
  options: SessionStorageActivityOptions = {},
) {
  const rowsPerPass = options.compactionRowsPerPass ?? SESSION_CONTENT_COMPACTION_ROWS_PER_PASS;
  const compactLegacyContent = options.compactLegacyContent ?? compactLegacySessionContent;
  const collectContentGarbage = options.collectContentGarbage ?? collectSessionContentGarbagePass;
  const timeBudgetMs = options.timeBudgetMs ?? SESSION_STORAGE_PASS_BUDGET_MS;
  const now = options.now ?? Date.now;

  async function maintainSessionStorage(): Promise<MaintainSessionStorageResult> {
    const contentCompaction = { scanned: 0, compacted: 0, skipped: 0, failed: 0 };
    let phase: "compaction" | "collection" = "compaction";
    return await withActivityLivenessHeartbeat(
      () => ({ phase, ...contentCompaction }),
      async () =>
        await maintainSessionStoragePass(contentCompaction, () => {
          phase = "collection";
        }),
      options.liveness,
    );
  }

  async function maintainSessionStoragePass(
    contentCompaction: MaintainSessionStorageResult["contentCompaction"],
    collecting: () => void,
  ): Promise<MaintainSessionStorageResult> {
    const { db, observability } = await services();
    const deadline = now() + timeBudgetMs;
    do {
      const batch = await compactLegacyContent(db, {
        maxRows: rowsPerPass,
        onRowError: (candidate, error) =>
          observability.warn("session content compaction failed; row stays in legacy form", {
            kind: candidate.kind,
            workspaceId: candidate.workspaceId,
            sessionId: candidate.sessionId,
            attemptId: candidate.attemptId,
            errorName: error instanceof Error ? error.name : "unknown",
          }),
      });
      contentCompaction.scanned += batch.scanned;
      contentCompaction.compacted += batch.compacted;
      contentCompaction.skipped += batch.skipped;
      contentCompaction.failed += batch.failed;
      // Rows that stay legacy are rescanned first; stop once a batch gains nothing.
      if (batch.compacted === 0) break;
    } while (now() < deadline);
    if (contentCompaction.compacted > 0 || contentCompaction.failed > 0) {
      observability.info("session content compaction pass finished", contentCompaction);
    }

    collecting();
    const contentCollection = await collectContentGarbage(db, {
      deadline,
      now,
      onSessionError: (candidate, error) =>
        observability.warn("session content collection failed; the session is retried later", {
          workspaceId: candidate.workspaceId,
          sessionId: candidate.sessionId,
          errorName: error instanceof Error ? error.name : "unknown",
        }),
      onWorkspaceError: (candidate, error) =>
        observability.warn("shared content collection failed; the workspace is retried later", {
          workspaceId: candidate.workspaceId,
          errorName: error instanceof Error ? error.name : "unknown",
        }),
    });
    const shared = contentCollection.shared;
    if (
      contentCollection.deleted > 0 ||
      contentCollection.failed > 0 ||
      (shared !== undefined && (shared.deleted > 0 || shared.failed > 0))
    ) {
      observability.info("session content collection pass finished", {
        available: contentCollection.available,
        sessions: contentCollection.sessions,
        deleted: contentCollection.deleted,
        failed: contentCollection.failed,
        ...(shared === undefined
          ? {}
          : {
              sharedAvailable: shared.available,
              sharedWorkspaces: shared.workspaces,
              sharedDeleted: shared.deleted,
              sharedFailed: shared.failed,
            }),
      });
    }

    return { contentCompaction, contentCollection };
  }

  return { maintainSessionStorage };
}
