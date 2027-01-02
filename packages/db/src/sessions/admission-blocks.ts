import type { SessionEvent, SessionStatus } from "@opengeni/contracts";
import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import * as schema from "../schema";
import {
  type Database,
  retrySessionActivityRls,
  withWorkspaceSessionActivityRls,
} from "../database";
import { withLosslessContentWriteVersion } from "../lossless-json";
import {
  type SessionAdmissionFence,
  StoredSessionAdmissionBlock,
  projectSessionAdmissionBlock,
} from "../session-admission-block";
import { evaluateSessionControl } from "../session-control/effective-control";
import { lockSessionEventWriteRows } from "../session-control/write-lock";
import { registerSessionWorkflowWakeInTransaction } from "../session-control/wakes";
import { CLAIM_REFUSAL_METADATA_KEY } from "../steer-order";
import {
  enqueueChildAdmissionBlockedOutboxTx,
  lockChildLifecycleOutboxWriteRowsTx,
} from "./child-outbox";
import { mapEvent } from "./event-rows";
import { markSteersRefused, selectQueuedSessionClaimBatch } from "./system-update-batches";

/**
 * The message whose claim was refused. A claim takes the chat's active message
 * if there is one, else the queued ones it names in `turnIds`. An empty list
 * means that it took an update, which has no message until it starts: then the
 * chat's newest one that ran. A worker of an earlier release names nothing, so
 * the chat's next message is as close as we get.
 */
async function blockedTurn(
  tx: Database,
  workspaceId: string,
  session: { id: string; activeTurnId: string | null },
  turnIds: readonly string[] | undefined,
) {
  const turns = schema.sessionTurns;
  const [turn] = await tx
    .select({ id: turns.id, executionGeneration: turns.executionGeneration })
    .from(turns)
    .where(
      and(
        eq(turns.workspaceId, workspaceId),
        eq(turns.sessionId, session.id),
        session.activeTurnId
          ? eq(turns.id, session.activeTurnId)
          : turnIds?.length
            ? inArray(turns.id, [...turnIds])
            : undefined,
      ),
    )
    .orderBy(
      turnIds?.length === 0
        ? asc(sql`${turns.status} = 'queued'`)
        : desc(sql`${turns.status} = 'queued'`),
      sql`case when ${turns.status} = 'queued' then ${turns.position} end`,
      desc(turns.createdAt),
    )
    .limit(1);
  return turn;
}

/**
 * Park only the exact pre-dispatch snapshot; late failures cannot block new work.
 * A parent chat learns that its child can't start, in the same transaction.
 * `stale` tells the workflow to read the queue again and claim what is next.
 */
export async function blockSessionWorkBeforeAttemptClaim(
  db: Database,
  workspaceId: string,
  input: {
    accountId: string;
    sessionId: string;
    workflowId: string;
    attemptId: string;
    fence: SessionAdmissionFence;
    /** Wake revision observed with the fence. A wake registered since then
     * (access granted, membership restored, machine changed) may have fixed
     * what the claim saw, so the work is re-read instead of parked. */
    wakeRevision?: number;
    reason: StoredSessionAdmissionBlock["reason"];
    sqlState: string | null;
    /** The queued turns whose claim failed. Omitted by a worker of an earlier
     * release: then no Steer is marked refused and the chat is parked. */
    turnIds?: readonly string[];
  },
): Promise<{
  action: "blocked" | "stale" | "terminal";
  events: SessionEvent[];
  /** The notice to the parent chat that this block wrote, to deliver at once. */
  parentNoticeKey?: string;
}> {
  return retrySessionActivityRls(
    db,
    workspaceId,
    {
      stage: "session_admission.block",
      eventTypes: ["session.status.changed"],
      maxAttempts: 3,
    },
    async (scopedDb) =>
      scopedDb.transaction(async (tx) => {
        const [exists] = await tx
          .select({ id: schema.sessions.id })
          .from(schema.sessions)
          .where(
            and(
              eq(schema.sessions.workspaceId, workspaceId),
              eq(schema.sessions.id, input.sessionId),
            ),
          )
          .limit(1);
        if (!exists) return { action: "stale", events: [] };
        const locks = await lockChildLifecycleOutboxWriteRowsTx(
          tx as unknown as Database,
          workspaceId,
          // The parent's status decides which ancestor hears of the block.
          { sessionId: input.sessionId, parentLock: "write" },
        );
        const { session } = locks;
        if (
          session.accountId !== input.accountId ||
          (session.temporalWorkflowId !== null && session.temporalWorkflowId !== input.workflowId)
        ) {
          return { action: "stale", events: [] };
        }
        if (session.status === "cancelled" || session.status === "failed")
          return { action: "terminal", events: [] };
        if (session.admissionBlock?.attemptId === input.attemptId)
          return { action: "blocked", events: [] };
        if (session.lastSequence !== input.fence.lastSequence) {
          return { action: "stale", events: [] };
        }
        const control = await evaluateSessionControl(
          tx as unknown as Database,
          workspaceId,
          input.sessionId,
          {
            workspaceControl: locks.control ?? undefined,
          },
        );
        if (control.state !== "active" || control.controlVersion !== input.fence.controlVersion)
          return { action: "stale", events: [] };
        const [live] = await tx
          .select({ id: schema.sessionTurnAttempts.id })
          .from(schema.sessionTurnAttempts)
          .where(
            and(
              eq(schema.sessionTurnAttempts.workspaceId, workspaceId),
              eq(schema.sessionTurnAttempts.sessionId, input.sessionId),
              inArray(schema.sessionTurnAttempts.state, ["claimed", "running"]),
            ),
          )
          .limit(1);
        if (live) return { action: "stale", events: [] };
        if (input.wakeRevision !== undefined) {
          const [wake] = await tx
            .select({ wakeRevision: schema.sessionWorkflowWakeOutbox.wakeRevision })
            .from(schema.sessionWorkflowWakeOutbox)
            .where(
              and(
                eq(schema.sessionWorkflowWakeOutbox.workspaceId, workspaceId),
                eq(schema.sessionWorkflowWakeOutbox.sessionId, input.sessionId),
              ),
            )
            .limit(1);
          if ((wake ? Number(wake.wakeRevision) : 0) !== input.wakeRevision)
            return { action: "stale", events: [] };
        }
        // Only the turns whose claim failed are refused. This call may repeat, or
        // follow another claimer's, so what is next now may never have been
        // tried: then nothing is parked and the workflow claims it.
        const failed = new Set(input.turnIds);
        if (failed.size > 0) {
          const txDb = tx as unknown as Database;
          await markSteersRefused(txDb, workspaceId, [...failed]);
          const { batch, agentSteerId, interruptingRunUpdateId } =
            await selectQueuedSessionClaimBatch(txDb, session);
          const untried =
            batch.length > 0
              ? batch.some(
                  (turn) => !failed.has(turn.id) && !(CLAIM_REFUSAL_METADATA_KEY in turn.metadata),
                )
              : // The Agent Steer that the refused Steers yielded to is next, or
                // the automation run that interrupts the chat.
                agentSteerId !== null || interruptingRunUpdateId !== null;
          if (untried) return { action: "stale", events: [] };
        }
        const now = new Date();
        const block = StoredSessionAdmissionBlock.parse({
          reason: input.reason,
          sqlState: input.sqlState,
          retryPolicy: "explicit_recheck",
          blockedAt: now.toISOString(),
          attemptId: input.attemptId,
          fence: {
            lastSequence: input.fence.lastSequence,
            controlVersion: input.fence.controlVersion,
          },
          previousStatus: session.status as SessionStatus,
        });
        const publicBlock = projectSessionAdmissionBlock(block);
        const [event] = await tx
          .insert(schema.sessionEvents)
          .values(
            withLosslessContentWriteVersion(
              {
                accountId: input.accountId,
                workspaceId,
                sessionId: input.sessionId,
                sequence: session.lastSequence + 1,
                type: "session.status.changed",
                payload: {
                  status: "requires_action",
                  code: "admission_blocked",
                  admissionBlock: publicBlock,
                },
              },
              "payload",
              "payloadCodecVersion",
            ),
          )
          .returning();
        await tx
          .update(schema.sessions)
          .set({
            admissionBlock: block,
            status: "requires_action",
            updatedAt: now,
          })
          .where(
            and(
              eq(schema.sessions.workspaceId, workspaceId),
              eq(schema.sessions.id, input.sessionId),
            ),
          );
        let parentNoticeKey: string | null = null;
        if (session.parentSessionId) {
          const txDb = tx as unknown as Database;
          const turn = await blockedTurn(txDb, workspaceId, session, input.turnIds);
          if (turn)
            parentNoticeKey = await enqueueChildAdmissionBlockedOutboxTx(
              txDb,
              workspaceId,
              session,
              {
                turnId: turn.id,
                turnGeneration: turn.executionGeneration,
                reason: input.reason,
              },
            );
        }
        return {
          action: "blocked",
          events: [mapEvent(event!)],
          ...(parentNoticeKey ? { parentNoticeKey } : {}),
        };
      }),
  );
}

/** What changed that may fix a blocked chat's saved message. */
export type SessionAdmissionAccessChange = "personal_resource" | "membership" | "machine";

function admissionBlockFixedBy(
  block: Pick<StoredSessionAdmissionBlock, "reason" | "sqlState">,
  change: SessionAdmissionAccessChange,
): boolean {
  // A bare permission refusal carries no finer cause; any access change may fix it.
  if (block.reason === "database_claim_rejected") return block.sqlState === "42501";
  if (block.reason === "initiator_membership_required") return change === "membership";
  return change === "personal_resource" || change === "machine";
}

export type ReleaseSessionAdmissionBlocksResult = {
  released: Array<{ sessionId: string; events: SessionEvent[] }>;
  nudged: string[];
};

/**
 * Access changed (a grant was issued, membership restored, the chat moved
 * machine). Let saved messages held by a matching admission block start by
 * themselves: clear the block under the session's event-write lock and register
 * a wake, so the workflow re-reads and claims once. The claim still enforces
 * access, so a release that did not fix anything parks the work again; a
 * paused, cancelled or edited chat is left alone. Listed sessions without a
 * block still get a wake: their claim may be in flight against the old access,
 * and the wake revision makes that claim's block stale instead of parking it.
 */
export async function releaseSessionAdmissionBlocksAfterAccessChange(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    change: SessionAdmissionAccessChange;
    sessionIds?: readonly string[];
  },
): Promise<ReleaseSessionAdmissionBlocksResult> {
  const result: ReleaseSessionAdmissionBlocksResult = { released: [], nudged: [] };
  const listed = input.sessionIds ? [...new Set(input.sessionIds)] : null;
  if (listed && listed.length === 0) return result;
  // Workspace-wide changes also wake chats whose next message is queued and not
  // yet claimed: a claim refused just before this change may record its block
  // after this scan, and the wake makes that block stale so the claim retries.
  const awaitingClaim = sql`(${schema.sessions.activeTurnId} is null and exists (
    select 1 from ${schema.sessionTurns}
    where ${schema.sessionTurns.workspaceId} = ${schema.sessions.workspaceId}
      and ${schema.sessionTurns.sessionId} = ${schema.sessions.id}
      and ${schema.sessionTurns.status} = 'queued'))`;
  const candidates = await withWorkspaceSessionActivityRls(
    db,
    input.workspaceId,
    async (scopedDb) =>
      scopedDb
        .select({ id: schema.sessions.id })
        .from(schema.sessions)
        .where(
          and(
            eq(schema.sessions.workspaceId, input.workspaceId),
            eq(schema.sessions.accountId, input.accountId),
            listed
              ? inArray(schema.sessions.id, listed)
              : sql`(${schema.sessions.admissionBlock} is not null or ${awaitingClaim})`,
          ),
        )
        .orderBy(sql`(${schema.sessions.admissionBlock} is null)`, asc(schema.sessions.id))
        .limit(200),
  );
  for (const candidate of candidates) {
    const outcome = await retrySessionActivityRls(
      db,
      input.workspaceId,
      {
        stage: "session_admission.release",
        eventTypes: ["session.status.changed"],
        maxAttempts: 3,
      },
      async (scopedDb) =>
        scopedDb.transaction(async (tx) => {
          const locks = await lockSessionEventWriteRows(tx as unknown as Database, {
            workspaceId: input.workspaceId,
            controlLock: "share",
            sessionIds: [candidate.id],
          });
          const session = locks.sessions[0];
          if (!session || session.accountId !== input.accountId) return null;
          if (session.status === "cancelled" || session.status === "failed") return null;
          const workflowId = session.temporalWorkflowId ?? `session-${session.id}`;
          const block = session.admissionBlock;
          if (!block) {
            if (session.activeTurnId !== null) return null;
            const [queued] = await tx
              .select({ id: schema.sessionTurns.id })
              .from(schema.sessionTurns)
              .where(
                and(
                  eq(schema.sessionTurns.workspaceId, input.workspaceId),
                  eq(schema.sessionTurns.sessionId, session.id),
                  eq(schema.sessionTurns.status, "queued"),
                ),
              )
              .limit(1);
            if (!queued) return null;
            await registerSessionWorkflowWakeInTransaction(tx as unknown as Database, {
              accountId: input.accountId,
              workspaceId: input.workspaceId,
              sessionId: session.id,
              temporalWorkflowId: workflowId,
              reason: "admission_access_changed",
            });
            return { kind: "nudged" as const };
          }
          if (!admissionBlockFixedBy(block, input.change)) return null;
          // A paused chat keeps its block; Resume releases it when it runs.
          const control = await evaluateSessionControl(
            tx as unknown as Database,
            input.workspaceId,
            session.id,
            { workspaceControl: locks.control ?? undefined },
          );
          if (control.state !== "active") return null;
          const now = new Date();
          const [event] = await tx
            .insert(schema.sessionEvents)
            .values(
              withLosslessContentWriteVersion(
                {
                  accountId: input.accountId,
                  workspaceId: input.workspaceId,
                  sessionId: session.id,
                  sequence: session.lastSequence + 1,
                  type: "session.status.changed",
                  payload: { status: block.previousStatus, code: "admission_access_changed" },
                },
                "payload",
                "payloadCodecVersion",
              ),
            )
            .returning();
          await tx
            .update(schema.sessions)
            .set({
              admissionBlock: null,
              status: block.previousStatus,
              updatedAt: now,
            })
            .where(
              and(
                eq(schema.sessions.workspaceId, input.workspaceId),
                eq(schema.sessions.id, session.id),
              ),
            );
          await registerSessionWorkflowWakeInTransaction(tx as unknown as Database, {
            accountId: input.accountId,
            workspaceId: input.workspaceId,
            sessionId: session.id,
            temporalWorkflowId: workflowId,
            reason: "admission_access_changed",
          });
          return { kind: "released" as const, events: [mapEvent(event!)] };
        }),
    );
    if (outcome?.kind === "released")
      result.released.push({ sessionId: candidate.id, events: outcome.events });
    else if (outcome?.kind === "nudged") result.nudged.push(candidate.id);
  }
  return result;
}
