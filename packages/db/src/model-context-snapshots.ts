import {
  MODEL_CONTEXT_SNAPSHOT_MAX_UTF8_BYTES,
  ModelContextContributionSummary,
  ModelContextSnapshot,
  ModelContextUsageSummary,
  SessionModelContextResponse,
} from "@opengeni/contracts";
import { and, desc, eq, sql } from "drizzle-orm";
import type { Database } from "./database";
import { askThenWrite, withRlsContext } from "./database";
import * as schema from "./schema";
import {
  encodeModelContextSnapshotContent,
  hydrateStoredModelContextSnapshot,
  lockSessionContentShared,
  modelContextSnapshotJsonUtf8Bytes,
  sessionContentBlobWrites,
  type ModelContextSnapshotContentCache,
} from "./session-content-blobs";

export class ModelContextSnapshotAuthorityError extends Error {
  readonly code = "model_context_snapshot_authority_mismatch";

  constructor() {
    super("Model context snapshot does not match the exact durable execution attempt");
    this.name = "ModelContextSnapshotAuthorityError";
  }
}

export async function persistModelContextSnapshot(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    sessionId: string;
    turnId: string;
    attemptId: string;
    executionGeneration: number;
    snapshot: ModelContextSnapshot;
    /**
     * One run's memo of repeated snapshot content (see
     * ModelContextSnapshotContentCache); results are identical without it.
     */
    contentCache?: ModelContextSnapshotContentCache;
  },
): Promise<void> {
  const snapshot = ModelContextSnapshot.parse(input.snapshot);
  if (
    modelContextSnapshotJsonUtf8Bytes(snapshot, input.contentCache) >
    MODEL_CONTEXT_SNAPSHOT_MAX_UTF8_BYTES
  ) {
    throw new RangeError("Model context snapshot exceeds the 16 MiB persist limit");
  }
  const encoded = encodeModelContextSnapshotContent(snapshot, input.contentCache);
  const { accountId, workspaceId, sessionId } = input;
  const content = sessionContentBlobWrites(
    db,
    { accountId, workspaceId, sessionId },
    encoded.blobs,
  );
  const attempts = schema.sessionTurnAttempts;
  const capturedAt = new Date(snapshot.capturedAt);
  const latest = {
    requestIndex: snapshot.requestIndex,
    capturedAt,
    snapshot: encoded.stored,
    contentRefs: encoded.refs,
    updatedAt: capturedAt,
  };
  await askThenWrite(
    db,
    { accountId, workspaceId },
    {
      ask: {
        attempt: sql`select 1 from ${attempts} where ${and(
          eq(attempts.workspaceId, workspaceId),
          eq(attempts.id, input.attemptId),
          eq(attempts.accountId, accountId),
          eq(attempts.sessionId, sessionId),
          eq(attempts.turnId, input.turnId),
          eq(attempts.executionGeneration, input.executionGeneration),
        )}`,
        ...content.ask,
      },
      write: (answers) => {
        if (answers.attempt().length === 0) throw new ModelContextSnapshotAuthorityError();
        return [
          ...content.write(answers),
          db
            .insert(schema.sessionAttemptModelContextSnapshots)
            .values({
              attemptId: input.attemptId,
              accountId,
              workspaceId,
              sessionId,
              turnId: input.turnId,
              executionGeneration: input.executionGeneration,
              ...latest,
              createdAt: capturedAt,
            })
            .onConflictDoUpdate({
              target: schema.sessionAttemptModelContextSnapshots.attemptId,
              set: latest,
              setWhere: sql`${schema.sessionAttemptModelContextSnapshots.requestIndex} <= ${snapshot.requestIndex}`,
            })
            .getSQL(),
        ];
      },
    },
  );
}

/** How many of a chat's most recently captured snapshots the latest is chosen from. */
const LATEST_SNAPSHOT_CANDIDATES = 16;

export async function getLatestSessionModelContext(
  db: Database,
  input: { accountId: string; workspaceId: string; sessionId: string },
): Promise<SessionModelContextResponse> {
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) => {
      // The next request replaces this snapshot and the collector may then
      // delete chunks only it named; hold them until they are read.
      await lockSessionContentShared(scopedDb, input.sessionId);
      const snapshots = schema.sessionAttemptModelContextSnapshots;
      // The latest snapshot is among the most recently captured ones (one row
      // per attempt, refreshed by each request), so order only those few by
      // turn position: the (workspace, session, captured_at) index finds them
      // without reading the chat's other snapshots.
      const recent = scopedDb
        .select({
          attemptId: snapshots.attemptId,
          turnId: snapshots.turnId,
          executionGeneration: snapshots.executionGeneration,
          requestIndex: snapshots.requestIndex,
        })
        .from(snapshots)
        .where(
          and(
            eq(snapshots.workspaceId, input.workspaceId),
            eq(snapshots.sessionId, input.sessionId),
          ),
        )
        .orderBy(desc(snapshots.capturedAt))
        .limit(LATEST_SNAPSHOT_CANDIDATES)
        .as("recent_snapshots");
      const [latest] = await scopedDb
        .select({ attemptId: recent.attemptId })
        .from(recent)
        .innerJoin(
          schema.sessionTurns,
          and(
            eq(schema.sessionTurns.id, recent.turnId),
            eq(schema.sessionTurns.workspaceId, input.workspaceId),
            eq(schema.sessionTurns.sessionId, input.sessionId),
          ),
        )
        .orderBy(
          desc(schema.sessionTurns.position),
          desc(recent.executionGeneration),
          desc(recent.requestIndex),
        )
        .limit(1);
      const [row] = latest
        ? await scopedDb
            .select({
              attemptId: snapshots.attemptId,
              turnId: snapshots.turnId,
              snapshot: snapshots.snapshot,
              contentRefs: snapshots.contentRefs,
            })
            .from(snapshots)
            .where(
              and(
                eq(snapshots.attemptId, latest.attemptId),
                eq(snapshots.workspaceId, input.workspaceId),
                eq(snapshots.sessionId, input.sessionId),
              ),
            )
            .limit(1)
        : [];
      if (!row) {
        return {
          sessionId: input.sessionId,
          attemptId: null,
          turnId: null,
          snapshot: null,
        };
      }
      return {
        sessionId: input.sessionId,
        attemptId: row.attemptId,
        turnId: row.turnId,
        snapshot: ModelContextSnapshot.parse(
          await hydrateStoredModelContextSnapshot(
            scopedDb,
            { workspaceId: input.workspaceId, sessionId: input.sessionId },
            row,
          ),
        ),
      };
    },
  );
}

/** How many of a chat's latest model calls its Details panel reads from. */
const LATEST_MODEL_CALL_CANDIDATES = 16;

/**
 * What a chat's Details panel needs from its latest model calls, in one read
 * of at most a few small rows through the (workspace, session, occurred)
 * index, never the chat's whole history:
 * - `contributions`: the model-visible Agent Knowledge contributions of the
 *   latest call that recorded them;
 * - `contextSummary`: the latest call that recorded a context summary, when
 *   it happened and its summary, paired with the input tokens the provider
 *   reported for it. The summary is null when it does not parse (a later
 *   version's extra fields are read leniently, a broken one as unknown).
 * Either is null when none of those calls recorded one.
 */
export async function getLatestSessionModelCallContext(
  db: Database,
  input: { accountId: string; workspaceId: string; sessionId: string },
): Promise<{
  contributions: readonly ModelContextContributionSummary[] | null;
  contextSummary: { occurredAt: string; summary: ModelContextUsageSummary | null } | null;
}> {
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) => {
      const rows = await scopedDb
        .select({
          occurredAt: schema.modelCallFacts.occurredAt,
          contributions: schema.modelCallFacts.contextContributions,
          contextSummary: schema.modelCallFacts.contextSummary,
        })
        .from(schema.modelCallFacts)
        .where(
          and(
            eq(schema.modelCallFacts.workspaceId, input.workspaceId),
            eq(schema.modelCallFacts.sessionId, input.sessionId),
          ),
        )
        .orderBy(desc(schema.modelCallFacts.occurredAt))
        .limit(LATEST_MODEL_CALL_CANDIDATES);
      const withContributions = rows.find((row) => row.contributions != null);
      const parsedContributions = withContributions
        ? ModelContextContributionSummary.array().safeParse(withContributions.contributions)
        : null;
      const withSummary = rows.find((row) => row.contextSummary != null);
      const parsedSummary = withSummary
        ? ModelContextUsageSummary.safeParse(withSummary.contextSummary)
        : null;
      return {
        contributions: parsedContributions?.success ? parsedContributions.data : null,
        contextSummary: withSummary
          ? {
              occurredAt: withSummary.occurredAt.toISOString(),
              summary: parsedSummary?.success ? parsedSummary.data : null,
            }
          : null,
      };
    },
  );
}
