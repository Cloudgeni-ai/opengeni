import {
  MODEL_CONTEXT_SNAPSHOT_MAX_UTF8_BYTES,
  ModelContextContributionSummary,
  ModelContextSnapshot,
  ModelContextUsageSummary,
  SessionModelContextResponse,
} from "@opengeni/contracts";
import { and, desc, eq, isNotNull, sql } from "drizzle-orm";
import type { Database } from "./database";
import { withRlsContext } from "./database";
import * as schema from "./schema";
import {
  encodeModelContextSnapshotContent,
  hydrateStoredModelContextSnapshot,
  lockSessionContentShared,
  modelContextSnapshotJsonUtf8Bytes,
  writeSessionContentBlobs,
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
    /** The request's content-free summary; omitted leaves the row's null. */
    contextSummary?: ModelContextUsageSummary | undefined;
    /**
     * One run's memo of repeated snapshot content (see
     * ModelContextSnapshotContentCache); results are identical without it.
     */
    contentCache?: ModelContextSnapshotContentCache;
  },
): Promise<void> {
  const snapshot = ModelContextSnapshot.parse(input.snapshot);
  // A summary that does not validate is unknown; it never costs the snapshot.
  const parsedSummary = input.contextSummary
    ? ModelContextUsageSummary.safeParse(input.contextSummary)
    : null;
  const contextSummary = parsedSummary?.success ? parsedSummary.data : null;
  if (
    modelContextSnapshotJsonUtf8Bytes(snapshot, input.contentCache) >
    MODEL_CONTEXT_SNAPSHOT_MAX_UTF8_BYTES
  ) {
    throw new RangeError("Model context snapshot exceeds the 16 MiB persist limit");
  }
  await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) =>
      await scopedDb.transaction(async (tx) => {
        const [attempt] = await tx
          .select({
            accountId: schema.sessionTurnAttempts.accountId,
            workspaceId: schema.sessionTurnAttempts.workspaceId,
            sessionId: schema.sessionTurnAttempts.sessionId,
            turnId: schema.sessionTurnAttempts.turnId,
            executionGeneration: schema.sessionTurnAttempts.executionGeneration,
          })
          .from(schema.sessionTurnAttempts)
          .where(
            and(
              eq(schema.sessionTurnAttempts.workspaceId, input.workspaceId),
              eq(schema.sessionTurnAttempts.id, input.attemptId),
            ),
          )
          .limit(1);
        if (
          !attempt ||
          attempt.accountId !== input.accountId ||
          attempt.sessionId !== input.sessionId ||
          attempt.turnId !== input.turnId ||
          attempt.executionGeneration !== input.executionGeneration
        ) {
          throw new ModelContextSnapshotAuthorityError();
        }

        const now = new Date(snapshot.capturedAt);
        const encoded = encodeModelContextSnapshotContent(snapshot, input.contentCache);
        await writeSessionContentBlobs(
          tx,
          {
            accountId: input.accountId,
            workspaceId: input.workspaceId,
            sessionId: input.sessionId,
          },
          encoded.blobs,
        );
        await tx
          .insert(schema.sessionAttemptModelContextSnapshots)
          .values({
            attemptId: input.attemptId,
            accountId: input.accountId,
            workspaceId: input.workspaceId,
            sessionId: input.sessionId,
            turnId: input.turnId,
            executionGeneration: input.executionGeneration,
            requestIndex: snapshot.requestIndex,
            capturedAt: now,
            snapshot: encoded.stored,
            contentRefs: encoded.refs,
            contextSummary,
            createdAt: now,
            updatedAt: now,
          })
          .onConflictDoUpdate({
            target: schema.sessionAttemptModelContextSnapshots.attemptId,
            set: {
              requestIndex: snapshot.requestIndex,
              capturedAt: now,
              snapshot: encoded.stored,
              contentRefs: encoded.refs,
              contextSummary,
              updatedAt: now,
            },
            setWhere: sql`${schema.sessionAttemptModelContextSnapshots.requestIndex} <= ${snapshot.requestIndex}`,
          });
      }),
  );
}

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
      const [row] = await scopedDb
        .select({
          attemptId: schema.sessionAttemptModelContextSnapshots.attemptId,
          turnId: schema.sessionAttemptModelContextSnapshots.turnId,
          snapshot: schema.sessionAttemptModelContextSnapshots.snapshot,
          contentRefs: schema.sessionAttemptModelContextSnapshots.contentRefs,
        })
        .from(schema.sessionAttemptModelContextSnapshots)
        .innerJoin(
          schema.sessionTurns,
          and(
            eq(schema.sessionTurns.id, schema.sessionAttemptModelContextSnapshots.turnId),
            eq(
              schema.sessionTurns.workspaceId,
              schema.sessionAttemptModelContextSnapshots.workspaceId,
            ),
            eq(schema.sessionTurns.sessionId, schema.sessionAttemptModelContextSnapshots.sessionId),
          ),
        )
        .where(
          and(
            eq(schema.sessionAttemptModelContextSnapshots.workspaceId, input.workspaceId),
            eq(schema.sessionAttemptModelContextSnapshots.sessionId, input.sessionId),
          ),
        )
        .orderBy(
          desc(schema.sessionTurns.position),
          desc(schema.sessionAttemptModelContextSnapshots.executionGeneration),
          desc(schema.sessionAttemptModelContextSnapshots.requestIndex),
        )
        .limit(1);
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

/**
 * The chat's latest captured model request, as its Details panel needs it:
 * when it was captured and its content-free summary. Reads one small row of
 * the same latest snapshot `getLatestSessionModelContext` returns, never its
 * content. The summary is null for captures before 1931 or when it does not
 * parse (a later version's change is read leniently, a broken one as unknown).
 */
export async function getLatestSessionModelContextUsage(
  db: Database,
  input: { accountId: string; workspaceId: string; sessionId: string },
): Promise<{ capturedAt: string; summary: ModelContextUsageSummary | null } | null> {
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) => {
      const [row] = await scopedDb
        .select({
          capturedAt: schema.sessionAttemptModelContextSnapshots.capturedAt,
          requestIndex: schema.sessionAttemptModelContextSnapshots.requestIndex,
          contextSummary: schema.sessionAttemptModelContextSnapshots.contextSummary,
        })
        .from(schema.sessionAttemptModelContextSnapshots)
        .innerJoin(
          schema.sessionTurns,
          and(
            eq(schema.sessionTurns.id, schema.sessionAttemptModelContextSnapshots.turnId),
            eq(
              schema.sessionTurns.workspaceId,
              schema.sessionAttemptModelContextSnapshots.workspaceId,
            ),
            eq(schema.sessionTurns.sessionId, schema.sessionAttemptModelContextSnapshots.sessionId),
          ),
        )
        .where(
          and(
            eq(schema.sessionAttemptModelContextSnapshots.workspaceId, input.workspaceId),
            eq(schema.sessionAttemptModelContextSnapshots.sessionId, input.sessionId),
          ),
        )
        .orderBy(
          desc(schema.sessionTurns.position),
          desc(schema.sessionAttemptModelContextSnapshots.executionGeneration),
          desc(schema.sessionAttemptModelContextSnapshots.requestIndex),
        )
        .limit(1);
      if (!row) return null;
      const parsed = ModelContextUsageSummary.safeParse(row.contextSummary);
      return {
        capturedAt: row.capturedAt.toISOString(),
        // A summary of another request than the row's latest one is not this request's.
        summary:
          parsed.success && parsed.data.requestIndex === row.requestIndex ? parsed.data : null,
      };
    },
  );
}

/**
 * The model-visible Agent Knowledge contributions of the chat's latest model
 * call that recorded them; null when no call did.
 */
export async function getLatestSessionContextContributions(
  db: Database,
  input: { accountId: string; workspaceId: string; sessionId: string },
): Promise<readonly ModelContextContributionSummary[] | null> {
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) => {
      const [row] = await scopedDb
        .select({ contributions: schema.modelCallFacts.contextContributions })
        .from(schema.modelCallFacts)
        .where(
          and(
            eq(schema.modelCallFacts.workspaceId, input.workspaceId),
            eq(schema.modelCallFacts.sessionId, input.sessionId),
            isNotNull(schema.modelCallFacts.contextContributions),
          ),
        )
        .orderBy(desc(schema.modelCallFacts.occurredAt))
        .limit(1);
      if (!row?.contributions) return null;
      const parsed = ModelContextContributionSummary.array().safeParse(row.contributions);
      return parsed.success ? parsed.data : null;
    },
  );
}
