import {
  SESSION_GOAL_RATIONALE_MAX_BYTES,
  type SessionEvent,
  type SessionGoalRevision,
} from "@opengeni/contracts";
import { and, desc, eq, inArray, lt, or } from "drizzle-orm";
import * as schema from "../schema";
import {
  type Database,
  withSessionActivityRlsContext,
  withSessionActivitySavepoint,
  withWorkspaceRls,
} from "../database";
import { withLosslessContentWriteVersion } from "../lossless-json";
import { SessionControlConflictError, SessionGoalNotFoundError } from "../session-control/errors";
import { lockSessionEventWriteRows } from "../session-control/write-lock";
import { mapEvent } from "./event-rows";
import { assertSessionGoalFieldBytes } from "./goal-snapshots";

function mapSessionGoalRevision(
  row: typeof schema.sessionGoalRevisions.$inferSelect,
): SessionGoalRevision {
  return {
    id: row.id,
    accountId: row.accountId,
    workspaceId: row.workspaceId,
    sessionId: row.sessionId,
    goalId: row.goalId,
    disposition: row.disposition,
    changeKind: row.changeKind,
    baseObjectiveRevision: row.baseObjectiveRevision,
    resultObjectiveRevision: row.resultObjectiveRevision,
    text: row.text,
    successCriteria: row.successCriteria,
    rootConstraints: row.rootConstraints,
    mutationPolicy: row.mutationPolicy,
    rationale: row.rationale,
    actor: row.actor,
    actorTurnId: row.actorTurnId,
    actorAttemptId: row.actorAttemptId,
    proposalId: row.proposalId,
    rollbackOfRevisionId: row.rollbackOfRevisionId,
    createdAt: row.createdAt.toISOString(),
  };
}

export async function listSessionGoalRevisions(
  db: Database,
  workspaceId: string,
  sessionId: string,
): Promise<SessionGoalRevision[]> {
  return await withWorkspaceRls(db, workspaceId, async (scopedDb) => {
    const rows = await scopedDb
      .select()
      .from(schema.sessionGoalRevisions)
      .where(
        and(
          eq(schema.sessionGoalRevisions.workspaceId, workspaceId),
          eq(schema.sessionGoalRevisions.sessionId, sessionId),
        ),
      )
      .orderBy(desc(schema.sessionGoalRevisions.createdAt), desc(schema.sessionGoalRevisions.id));
    return rows.map(mapSessionGoalRevision);
  });
}

export async function listSessionGoalRevisionPage(
  db: Database,
  workspaceId: string,
  sessionId: string,
  options: { limit: number; before?: string } = { limit: 50 },
): Promise<{
  revisions: SessionGoalRevision[];
  hasMore: boolean;
  nextCursor: string | null;
}> {
  return await withWorkspaceRls(db, workspaceId, async (scopedDb) => {
    const boundedLimit = Math.max(1, Math.min(100, Math.floor(options.limit)));
    const [anchor] = options.before
      ? await scopedDb
          .select({
            id: schema.sessionGoalRevisions.id,
            createdAt: schema.sessionGoalRevisions.createdAt,
          })
          .from(schema.sessionGoalRevisions)
          .where(
            and(
              eq(schema.sessionGoalRevisions.workspaceId, workspaceId),
              eq(schema.sessionGoalRevisions.sessionId, sessionId),
              eq(schema.sessionGoalRevisions.id, options.before),
            ),
          )
          .limit(1)
      : [];
    if (options.before && !anchor) {
      throw new SessionControlConflictError("goal revision cursor is not visible in this session");
    }
    const rows = await scopedDb
      .select()
      .from(schema.sessionGoalRevisions)
      .where(
        and(
          eq(schema.sessionGoalRevisions.workspaceId, workspaceId),
          eq(schema.sessionGoalRevisions.sessionId, sessionId),
          ...(anchor
            ? [
                or(
                  lt(schema.sessionGoalRevisions.createdAt, anchor.createdAt),
                  and(
                    eq(schema.sessionGoalRevisions.createdAt, anchor.createdAt),
                    lt(schema.sessionGoalRevisions.id, anchor.id),
                  ),
                )!,
              ]
            : []),
        ),
      )
      .orderBy(desc(schema.sessionGoalRevisions.createdAt), desc(schema.sessionGoalRevisions.id))
      .limit(boundedLimit + 1);
    const hasMore = rows.length > boundedLimit;
    const revisions = rows.slice(0, boundedLimit).map(mapSessionGoalRevision);
    return {
      revisions,
      hasMore,
      nextCursor: hasMore ? (revisions.at(-1)?.id ?? null) : null,
    };
  });
}

export async function getSessionGoalRevision(
  db: Database,
  workspaceId: string,
  sessionId: string,
  revisionId: string,
): Promise<SessionGoalRevision | null> {
  return await withWorkspaceRls(db, workspaceId, async (scopedDb) => {
    const [row] = await scopedDb
      .select()
      .from(schema.sessionGoalRevisions)
      .where(
        and(
          eq(schema.sessionGoalRevisions.workspaceId, workspaceId),
          eq(schema.sessionGoalRevisions.sessionId, sessionId),
          eq(schema.sessionGoalRevisions.id, revisionId),
        ),
      )
      .limit(1);
    return row ? mapSessionGoalRevision(row) : null;
  });
}

export async function rejectSessionGoalRevisionWithEvent(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    sessionId: string;
    revisionId: string;
    expectedObjectiveRevision: number;
    rationale: string;
  },
): Promise<{
  revision: SessionGoalRevision;
  events: SessionEvent[];
  replay: boolean;
}> {
  assertSessionGoalFieldBytes(input.rationale, SESSION_GOAL_RATIONALE_MAX_BYTES, "goal rationale");
  return await withSessionActivityRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) =>
      await withSessionActivitySavepoint(scopedDb, async (tx) => {
        const locks = await lockSessionEventWriteRows(tx, {
          workspaceId: input.workspaceId,
          controlLock: "share",
          sessionIds: [input.sessionId],
        });
        const session = locks.sessions[0];
        if (!locks.control || !locks.workspace || !session) {
          throw new Error(`Session not found: ${input.sessionId}`);
        }
        const [goal] = await tx
          .select()
          .from(schema.sessionGoals)
          .where(
            and(
              eq(schema.sessionGoals.workspaceId, input.workspaceId),
              eq(schema.sessionGoals.sessionId, input.sessionId),
            ),
          )
          .for("update")
          .limit(1);
        if (!goal) throw new SessionGoalNotFoundError();
        const [proposal] = await tx
          .select()
          .from(schema.sessionGoalRevisions)
          .where(
            and(
              eq(schema.sessionGoalRevisions.workspaceId, input.workspaceId),
              eq(schema.sessionGoalRevisions.sessionId, input.sessionId),
              eq(schema.sessionGoalRevisions.id, input.revisionId),
            ),
          )
          .limit(1);
        if (!proposal || proposal.disposition !== "proposed" || proposal.goalId !== goal.id) {
          throw new SessionControlConflictError("goal rewrite proposal is not applicable");
        }
        const [existingDecision] = await tx
          .select()
          .from(schema.sessionGoalRevisions)
          .where(
            and(
              eq(schema.sessionGoalRevisions.workspaceId, input.workspaceId),
              eq(schema.sessionGoalRevisions.proposalId, proposal.id),
              inArray(schema.sessionGoalRevisions.disposition, ["applied", "rejected"]),
            ),
          )
          .limit(1);
        if (existingDecision?.disposition === "rejected") {
          return {
            revision: mapSessionGoalRevision(existingDecision),
            events: [],
            replay: true,
          };
        }
        if (existingDecision) {
          throw new SessionControlConflictError("goal rewrite proposal was already applied");
        }
        if (
          goal.objectiveRevision !== input.expectedObjectiveRevision ||
          proposal.baseObjectiveRevision !== input.expectedObjectiveRevision
        ) {
          throw new SessionControlConflictError(
            `goal rewrite proposal is stale: based on ${proposal.baseObjectiveRevision}, current ${goal.objectiveRevision}`,
          );
        }
        const [decision] = await tx
          .insert(schema.sessionGoalRevisions)
          .values({
            accountId: session.accountId,
            workspaceId: input.workspaceId,
            sessionId: input.sessionId,
            goalId: goal.id,
            disposition: "rejected",
            changeKind: proposal.changeKind,
            baseObjectiveRevision: proposal.baseObjectiveRevision,
            resultObjectiveRevision: null,
            text: proposal.text,
            successCriteria: proposal.successCriteria,
            rootConstraints: proposal.rootConstraints,
            mutationPolicy: proposal.mutationPolicy,
            rationale: input.rationale,
            actor: "api",
            proposalId: proposal.id,
          })
          .returning();
        if (!decision) throw new Error("Failed to reject goal rewrite proposal");
        const now = new Date();
        const [event] = await tx
          .insert(schema.sessionEvents)
          .values(
            withLosslessContentWriteVersion(
              {
                accountId: session.accountId,
                workspaceId: input.workspaceId,
                sessionId: input.sessionId,
                sequence: session.lastSequence + 1,
                type: "goal.rewrite.rejected",
                payload: {
                  goalId: goal.id,
                  proposalId: proposal.id,
                  decisionId: decision.id,
                  objectiveRevision: goal.objectiveRevision,
                  rationale: input.rationale,
                  actor: "api",
                },
                occurredAt: now,
              },
              "payload",
              "payloadCodecVersion",
            ),
          )
          .returning();
        if (!event) throw new Error("Failed to append goal.rewrite.rejected event");
        return {
          revision: mapSessionGoalRevision(decision),
          events: [mapEvent(event)],
          replay: false,
        };
      }),
  );
}
