import { and, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import * as schema from "../schema";
import { type Database, retrySessionActivityRls, withSessionActivitySavepoint } from "../database";
import {
  sessionAttemptPendingWritersSql,
  sessionPendingWriterAttemptIdsSql,
} from "../session-attempt-writers";
import { evaluateSessionControl } from "../session-control/effective-control";
import { lockSessionEventWriteRows } from "../session-control/write-lock";
import { lockWorkspaceInferenceControl } from "../session-control/workspace-lock";
import { settleExpiredSessionRealtimeInTransaction } from "../session-realtime";
import { supersedeScheduledFiresBeforeCutover } from "../session-work-reconciler";
import { goalSnapshotForAcceptedTurnInTransaction } from "./goal-snapshots";
import { selectQueuedSessionClaimBatch } from "./system-update-batches";
import {
  findSessionDispatchExpiryReceiptTx,
  isSessionDispatchExpiryReceipt,
} from "./turn-recovery";
import { claimActiveTurn } from "./claim/active-turn";
import { claimCompactionTurn } from "./claim/compaction-turn";
import { claimMachineInputTurn } from "./claim/machine-input-turn";
import { claimQueuedTurn } from "./claim/queued-turn";
import type { ClaimScope } from "./claim/scope";
import type {
  ClaimSessionWorkForAttemptInput,
  ClaimSessionWorkForAttemptResult,
} from "./claim/contract";

export type {
  ClaimSessionWorkForAttemptInput,
  ClaimSessionWorkForAttemptResult,
} from "./claim/contract";

/**
 * Claim and register one inference attempt after a turn worker has accepted the
 * Temporal activity. This is the only transition into `running`: queue choice,
 * execution generation, active attempt identity, dispatch identity, and the
 * session's public state commit atomically under the workspace/session lock.
 */
export async function claimSessionWorkForAttempt(
  db: Database,
  workspaceId: string,
  input: ClaimSessionWorkForAttemptInput,
): Promise<ClaimSessionWorkForAttemptResult> {
  const { sessionId } = input;
  let triedTurnIds: string[] = [];
  return await retrySessionActivityRls(
    db,
    workspaceId,
    {
      stage: "session_attempts.claim",
      eventTypes: ["session.turn.attempt_claimed"],
      maxAttempts: 3,
      turnIds: () => triedTurnIds,
      // No organization-membership fence, not even shared: the claim never
      // takes that key (no trigger or function it reaches does since the
      // host-MCP authority writers were retired), so it cannot invert the
      // membership -> tenancy -> control -> session prefix. A membership
      // removal racing a claim is caught at execution time: workspace-writer
      // admission, connection and MCP authority revalidate live membership.
    },
    async (scopedDb) =>
      await withSessionActivitySavepoint(scopedDb, async (tx) => {
        triedTurnIds = [];
        // Capacity settlement and resume use session -> turn after their
        // workspace rotation lock. Claiming must preserve that shared order:
        // taking a queued turn first can deadlock with a settlement that owns
        // the session and is waiting for the same turn.
        const workspaceControl = await lockWorkspaceInferenceControl(tx, workspaceId, "share");
        const prefix = await lockSessionEventWriteRows(tx, {
          workspaceId,
          controlLock: "already_locked",
          sessionIds: [sessionId],
        });
        const effectiveControl = await evaluateSessionControl(tx, workspaceId, sessionId, {
          workspaceControl,
        });
        let lockedSession = prefix.sessions[0];
        if (!lockedSession) return { action: "unclaimed", reason: "no-work" };
        // Timeout recovery and claim own the same session fence. If recovery
        // won before this attempt existed, a delayed activity may not create
        // its owner (or consume machine input) after Temporal abandoned it.
        const expiryIdentity = {
          accountId: lockedSession.accountId,
          workspaceId,
          sessionId,
          attemptId: input.attemptId,
        };
        const expiredDispatch = await findSessionDispatchExpiryReceiptTx(tx, expiryIdentity);
        if (isSessionDispatchExpiryReceipt(expiredDispatch, expiryIdentity)) {
          return { action: "unclaimed", reason: "dispatch-expired" };
        }
        // Work and realtime may coexist, but claim remains the lazy lifecycle
        // cleanup point for an expired voice lease.
        const session = await settleExpiredSessionRealtimeInTransaction(tx, lockedSession);
        if (effectiveControl.state !== "active" || session.admissionBlock != null) {
          return { action: "unclaimed", reason: "gate-closed" };
        }
        // A schedule fire from before the session-work cutover is weeks-old
        // stranded work, whatever woke the session now (a Resume, a
        // settlement-only wake, a new message): it is dropped before
        // admission, never delivered.
        await supersedeScheduledFiresBeforeCutover(tx, {
          accountId: session.accountId,
          workspaceId,
          sessionId,
        });
        // Quiescence is a session-wide admission fence, not a property of one
        // queue row. The user may delete/reorder the original Steer replacement
        // while its predecessor is still stopping, and recovery/internal-update
        // claimers must remain blocked just the same. The session lock serializes
        // this read with markSessionAttemptQuiesced's receipt transaction.
        const [unquiescedInterruption] = await tx
          .select({ attemptId: schema.sessionAttemptInterruptions.attemptId })
          .from(schema.sessionAttemptInterruptions)
          .innerJoin(
            schema.sessionTurnAttempts,
            and(
              eq(
                schema.sessionTurnAttempts.workspaceId,
                schema.sessionAttemptInterruptions.workspaceId,
              ),
              eq(schema.sessionTurnAttempts.id, schema.sessionAttemptInterruptions.attemptId),
            ),
          )
          .where(
            and(
              eq(schema.sessionAttemptInterruptions.workspaceId, workspaceId),
              eq(schema.sessionAttemptInterruptions.sessionId, sessionId),
              inArray(schema.sessionAttemptInterruptions.state, [
                "pending",
                "delivered",
                "acknowledged",
                "settled",
                "rejected_stale",
              ]),
              isNull(schema.sessionTurnAttempts.quiescedAt),
            ),
          )
          .orderBy(desc(schema.sessionAttemptInterruptions.requestedAt))
          .limit(1);
        // Only a session with an unsettled admission or an active retained
        // process can have a pending writer. Most have neither, and then the
        // exact predicate below (mostly planning cost) need not run.
        const [writerCandidates] = await tx.execute<{ present: boolean }>(sql`
          select exists ${sessionPendingWriterAttemptIdsSql({ workspaceId, sessionId })} as present
        `);
        const [unsettledWriters] = writerCandidates?.present
          ? await tx.execute<{ pending: boolean }>(sql`
              select exists (
                select 1 from session_turn_attempts attempt
                where attempt.workspace_id = ${workspaceId}
                  and attempt.session_id = ${sessionId}
                  and attempt.state = 'closed'
                  and attempt.quiesced_at is null
                  and attempt.id in ${sessionPendingWriterAttemptIdsSql({ workspaceId, sessionId })}
                  and ${sessionAttemptPendingWritersSql(sql`attempt`, "inference")}
              ) as pending
            `)
          : [];
        if (unquiescedInterruption || unsettledWriters?.pending) {
          return { action: "unclaimed", reason: "control-pending" };
        }
        const scope: ClaimScope = {
          tx,
          workspaceId,
          input,
          session,
          workspaceControl,
          effectiveControl,
        };
        if (session.activeTurnId !== null)
          return await claimActiveTurn(scope, session.activeTurnId);

        // Row Steer deliberately detaches the superseded logical turn from the
        // session before its exact executing attempt has acknowledged the
        // interruption. The first-class live attempt remains the sandbox/write
        // owner during that short interval. Never let the replacement claim
        // until settlement closes that owner; otherwise the live-session
        // uniqueness fence would surface as an opaque database error and, more
        // importantly, two attempts could contend for the same session state.
        const [detachedLiveAttemptPreview] = await tx
          .select({
            id: schema.sessionTurnAttempts.id,
            turnId: schema.sessionTurnAttempts.turnId,
          })
          .from(schema.sessionTurnAttempts)
          .where(
            and(
              eq(schema.sessionTurnAttempts.workspaceId, workspaceId),
              eq(schema.sessionTurnAttempts.sessionId, sessionId),
              inArray(schema.sessionTurnAttempts.state, ["claimed", "running"]),
            ),
          )
          .limit(1);
        const detachedLocks = detachedLiveAttemptPreview
          ? await lockSessionEventWriteRows(tx, {
              workspaceId,
              controlLock: "already_locked",
              workspaceLock: "already_locked",
              turnIds: [detachedLiveAttemptPreview.turnId],
              attemptIds: [detachedLiveAttemptPreview.id],
            })
          : null;
        const detachedLiveAttempt = detachedLocks?.attempts[0];
        const detachedTurn = detachedLocks?.turns[0];
        if (detachedLiveAttemptPreview) {
          if (
            !detachedLiveAttempt ||
            !detachedTurn ||
            detachedLiveAttempt.accountId !== session.accountId ||
            detachedLiveAttempt.sessionId !== sessionId ||
            detachedLiveAttempt.turnId !== detachedTurn.id ||
            detachedTurn.accountId !== session.accountId ||
            detachedTurn.sessionId !== sessionId
          ) {
            throw new Error(
              `Detached live attempt ${detachedLiveAttemptPreview.id} lost ownership`,
            );
          }
          return { action: "unclaimed", reason: "control-pending" };
        }

        if (input.trigger.kind === "approval") {
          return { action: "unclaimed", reason: "stale-approval" };
        }

        const [pendingAgentSteer] = await tx
          .select({ id: schema.sessionSystemUpdates.id })
          .from(schema.sessionSystemUpdates)
          .where(
            and(
              eq(schema.sessionSystemUpdates.workspaceId, workspaceId),
              eq(schema.sessionSystemUpdates.sessionId, sessionId),
              eq(schema.sessionSystemUpdates.kind, "agent_steer_instruction"),
              eq(schema.sessionSystemUpdates.state, "pending"),
            ),
          )
          .orderBy(
            desc(schema.sessionSystemUpdates.createdAt),
            desc(schema.sessionSystemUpdates.id),
          )
          .limit(1)
          .for("update");
        // A human/API Steer is the newest explicit replacement direction. It
        // must claim next even when an older Agent Steer is pending; the
        // internal instruction is delivered as context on that same human turn
        // instead of manufacturing another system inference ahead of it.
        // Ordinary queued sends retain the established Agent-Steer priority.
        const {
          before: earlierMessages,
          batch: queuedBatch,
          withdrawn: withdrawnMessages,
        } = await selectQueuedSessionClaimBatch(tx, session, pendingAgentSteer?.id ?? null);
        triedTurnIds = queuedBatch.map((turn) => turn.id);
        const queuedTurnRow = queuedBatch.at(-1);
        for (const member of queuedBatch) {
          await goalSnapshotForAcceptedTurnInTransaction(tx, member);
        }
        const queuedTurn = queuedTurnRow
          ? {
              id: queuedTurnRow.id,
              trigger_event_id: queuedTurnRow.triggerEventId,
              metadata: queuedTurnRow.metadata,
            }
          : undefined;
        if (!queuedTurn) {
          // Manual compaction is a first-class maintenance execution, never
          // prompt queue work. A waiting human/API prompt stays ahead because
          // its normal turn will consume the same durable request before its
          // first model call. Only an otherwise-idle session creates this
          // born-running execution so compaction happens immediately without a
          // fake conversation message, tools, or sandbox work.
          if (session.compactRequested) return await claimCompactionTurn(scope);
          return await claimMachineInputTurn(scope, {
            pendingAgentSteer,
            earlierMessages,
            withdrawnMessages,
          });
        }
        return await claimQueuedTurn(scope, {
          queuedTurn,
          queuedBatch,
          earlierMessages,
          withdrawnMessages,
        });
      }),
  );
}
