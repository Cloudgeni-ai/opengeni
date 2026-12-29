import {
  type SessionEvent,
  type WorkspaceControlEvent,
  boundWorkspaceControlEvent,
  workspaceControlUtf8Bytes,
} from "@opengeni/contracts";
import { and, asc, desc, eq, gt, sql } from "drizzle-orm";
import * as schema from "../schema";
import {
  type Database,
  isTransactionHandle,
  rawRows,
  withRestoredSessionActivityRlsContext,
  withRlsContext,
  withWorkspaceRls,
  withWorkspaceSubjectRls,
  readInWorkspace,
} from "../database";
import { runIdempotentPersistenceTransaction } from "../persistence-errors";
import { lockWorkspaceInferenceControl } from "../session-control/workspace-lock";
import { mutateSessionControlInTransaction } from "../session-control/session-mutation";
import { normalizeEventLimit, normalizeEventSequence } from "./event-pages";
import { mapEvent } from "./event-rows";

export async function getSessionEvent(
  db: Database,
  workspaceId: string,
  eventId: string,
): Promise<SessionEvent | null> {
  return await readInWorkspace(db, workspaceId, async (scopedDb) => {
    const [row] = await scopedDb
      .select()
      .from(schema.sessionEvents)
      .where(
        and(
          eq(schema.sessionEvents.workspaceId, workspaceId),
          eq(schema.sessionEvents.id, eventId),
        ),
      )
      .limit(1);
    return row ? mapEvent(row) : null;
  });
}

/**
 * Trusted Site lifecycle only: cancel an exact published root using native
 * controls. No request/agent endpoint exposes this adapter or its transaction.
 * The host has authorized the Site mutation; its actor stays unchanged.
 * Only the receipt and events written by this command leave the capability.
 */
export async function cancelSiteRuntimeConversation(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    siteId: string;
    sessionId: string;
    operationKey: string;
    reason: string;
  },
) {
  // Own the complete transaction, including activity finalization. A nested
  // activity gate could otherwise outlive the exact-root visibility witness.
  if (isTransactionHandle(db)) throw new Error("App cancellation requires its own transaction");
  return await runIdempotentPersistenceTransaction(
    {
      stage: "site_lifecycle.cancel",
      eventTypes: ["session.control.paused", "turn.cancelled"],
      maxAttempts: 3,
    },
    () =>
      withRlsContext(db, input, async (scopedDb) => {
        const [opened] = await rawRows<{ token: string | null }>(
          scopedDb,
          sql`
        select opengeni_private.begin_site_session_cancellation(
          ${input.accountId}::uuid,${input.workspaceId}::uuid,${input.siteId}::uuid,${input.sessionId}::uuid
        ) as token`,
        );
        if (!opened?.token) return null;
        const value = await withRestoredSessionActivityRlsContext(scopedDb, input, async (tx) => {
          const [context] = await rawRows<{ actor: string | null }>(
            tx,
            sql`
          select nullif(current_setting('opengeni.subject_id',true),'') as actor`,
          );
          // Serialize the active-state decision with native admission/control.
          // Replays still enter the native receipt path after terminal settlement.
          await lockWorkspaceInferenceControl(tx, input.workspaceId, "update");
          const [candidate] = await rawRows<{ needed: boolean }>(
            tx,
            sql`
          select exists(select 1 from sessions s
            where s.workspace_id=${input.workspaceId} and s.site_access_root_id=${input.sessionId}::uuid
              and s.status in ('queued','running','requires_action','recovering','waiting_capacity'))
          or exists(select 1 from session_command_receipts r
            where r.workspace_id=${input.workspaceId} and r.target_session_id=${input.sessionId}::uuid
              and r.operation_key=${input.operationKey} and r.actor_type='service'
              and r.actor_subject_id=${context?.actor ?? "site-lifecycle"}) as needed`,
          );
          if (!candidate?.needed) return null;
          const result = await mutateSessionControlInTransaction(tx, {
            accountId: input.accountId,
            workspaceId: input.workspaceId,
            sessionId: input.sessionId,
            actor: { type: "service", subjectId: context?.actor ?? "site-lifecycle" },
            operationKey: input.operationKey,
            action: "cancel",
            reason: input.reason,
          });
          const events: SessionEvent[] = [];
          for (const affected of result.affectedSessionEvents) {
            for (const eventId of affected.eventIds) {
              const event = await getSessionEvent(tx, input.workspaceId, eventId);
              if (!event || event.sessionId !== affected.sessionId)
                throw new Error("App cancellation lost its committed event");
              events.push(event);
            }
          }
          const workspaceEvent = result.workspaceControlEventId
            ? await getWorkspaceControlEvent(tx, input.workspaceId, result.workspaceControlEventId)
            : null;
          return {
            receiptId: result.receipt.id,
            replay: result.replay,
            cancelledSessionCount: result.cancelledSessionCount,
            cancelledTurnCount: result.cancelledTurnCount,
            wakeCount: result.wakeCount,
            events,
            workspaceEvent,
          };
        });
        // Also covers activity-revision stamping. On error the outer transaction
        // rolls the witness back, without masking the original SQL diagnostic.
        await scopedDb.execute(
          sql`select opengeni_private.end_site_session_cancellation(${opened.token}::uuid)`,
        );
        return value;
      }),
  );
}

/** Read one durable event under the exact human subject visibility projection. */
export async function getSessionEventForSubject(
  db: Database,
  workspaceId: string,
  subjectId: string,
  eventId: string,
): Promise<SessionEvent | null> {
  return await withWorkspaceSubjectRls(db, workspaceId, subjectId, async (scopedDb) => {
    const [row] = await scopedDb
      .select()
      .from(schema.sessionEvents)
      .where(
        and(
          eq(schema.sessionEvents.workspaceId, workspaceId),
          eq(schema.sessionEvents.id, eventId),
        ),
      )
      .limit(1);
    return row ? mapEvent(row) : null;
  });
}

function mapWorkspaceControlEvent(
  row: typeof schema.workspaceControlEvents.$inferSelect,
): WorkspaceControlEvent {
  const revision = Number(row.revision);
  return boundWorkspaceControlEvent(
    {
      id: row.id,
      workspaceId: row.workspaceId,
      sequence: revision,
      revision,
      type: "workspace.control.changed",
      scope: row.scope as WorkspaceControlEvent["scope"],
      rootSessionId: row.rootSessionId,
      action: row.action as WorkspaceControlEvent["action"],
      automatic: row.automatic,
      reason: row.reason,
      actor: row.actor,
      occurredAt: row.occurredAt.toISOString(),
    },
    {
      surface: "durable_control",
      // Untouched bounded rows from before migration 0068 intentionally retain
      // null metadata. Their delivered bytes are the exact original facts.
      reasonOriginalBytes:
        row.reason === null
          ? null
          : (row.reasonOriginalBytes ?? workspaceControlUtf8Bytes(row.reason)),
      actorOriginalBytes: row.actorOriginalBytes ?? workspaceControlUtf8Bytes(row.actor),
    },
  );
}

export async function listWorkspaceControlEvents(
  db: Database,
  workspaceId: string,
  after = 0,
  limit = 500,
): Promise<WorkspaceControlEvent[]> {
  const cursor = normalizeEventSequence(after, 0);
  const boundedLimit = Math.min(1000, normalizeEventLimit(limit, 500));
  return await withWorkspaceRls(db, workspaceId, async (scopedDb) => {
    const rows = await scopedDb
      .select()
      .from(schema.workspaceControlEvents)
      .where(
        and(
          eq(schema.workspaceControlEvents.workspaceId, workspaceId),
          gt(schema.workspaceControlEvents.revision, cursor),
        ),
      )
      .orderBy(asc(schema.workspaceControlEvents.revision))
      .limit(boundedLimit);
    return rows.map(mapWorkspaceControlEvent);
  });
}

export async function getWorkspaceControlEvent(
  db: Database,
  workspaceId: string,
  eventId: string,
): Promise<WorkspaceControlEvent | null> {
  return await withWorkspaceRls(db, workspaceId, async (scopedDb) => {
    const [row] = await scopedDb
      .select()
      .from(schema.workspaceControlEvents)
      .where(
        and(
          eq(schema.workspaceControlEvents.workspaceId, workspaceId),
          eq(schema.workspaceControlEvents.id, eventId),
        ),
      )
      .limit(1);
    return row ? mapWorkspaceControlEvent(row) : null;
  });
}

/**
 * Resolve a client-idempotent event inside one exact workspace/session scope.
 * The three predicates are deliberate: a client event id is unique only within
 * a session, while the workspace predicate remains the tenancy boundary.
 */
export async function getSessionEventByClientEventId(
  db: Database,
  workspaceId: string,
  sessionId: string,
  clientEventId: string,
): Promise<SessionEvent | null> {
  return await withWorkspaceRls(db, workspaceId, async (scopedDb) => {
    const [row] = await scopedDb
      .select()
      .from(schema.sessionEvents)
      .where(
        and(
          eq(schema.sessionEvents.workspaceId, workspaceId),
          eq(schema.sessionEvents.sessionId, sessionId),
          eq(schema.sessionEvents.clientEventId, clientEventId),
        ),
      )
      .limit(1);
    return row ? mapEvent(row) : null;
  });
}

/**
 * Resolve the visible creation event for one exact tool operation. This is a
 * rolling-upgrade compatibility lookup for producers that predate deterministic
 * client event ids; the operation id remains bound to the same turn attempt.
 */
export async function getSessionToolCallCreatedEventByOperationId(
  db: Database,
  input: {
    workspaceId: string;
    sessionId: string;
    turnId: string;
    attemptId: string;
    operationId: string;
  },
): Promise<SessionEvent | null> {
  return await withWorkspaceRls(db, input.workspaceId, async (scopedDb) => {
    const [row] = await scopedDb
      .select()
      .from(schema.sessionEvents)
      .where(
        and(
          eq(schema.sessionEvents.workspaceId, input.workspaceId),
          eq(schema.sessionEvents.sessionId, input.sessionId),
          eq(schema.sessionEvents.turnId, input.turnId),
          eq(schema.sessionEvents.turnAttemptId, input.attemptId),
          eq(schema.sessionEvents.turnAssociation, "current"),
          eq(schema.sessionEvents.type, "agent.toolCall.created"),
          eq(sql<string>`${schema.sessionEvents.payload} ->> 'id'`, input.operationId),
        ),
      )
      .orderBy(desc(schema.sessionEvents.sequence))
      .limit(1);
    return row ? mapEvent(row) : null;
  });
}
