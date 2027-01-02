import {
  type ChildRequiresActionRespondedByKind,
  type ConnectorActionUpdateState,
  LIMITED_CREDENTIAL_CONTEXT_KEY,
  type SessionEvent,
  type SessionStatus,
  type ToolReviewContext,
  type ToolReviewEditedFields,
  type ToolReviewEdits,
  decodeReviewArguments,
  editableEmailToolSends,
} from "@opengeni/contracts";
import { and, asc, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import {
  approvalEditsDigest,
  approvedActionEditsInTransaction,
} from "../connections/connector-action-edits";
import {
  type ConnectorActionAttemptIdentity,
  assertConnectorActionAttempt,
  boundedConnectorActionText,
  insertConnectorActionAudit,
} from "../connections/connector-actions";
import { type Database, rawRows, retryRlsPersistence, withRlsContext } from "../database";
import { workspaceHasDecisionCardsTx } from "../decision-cards/read";
import { getSessionInboxRecipient } from "../inbox";
import { withLosslessContentWriteVersion } from "../lossless-json";
import {
  SessionApprovalForbiddenError,
  pendingApprovalAccountOwner,
} from "../personal-connection-approval";
import * as schema from "../schema";
import { lockSessionEventWriteRows } from "../session-control/write-lock";
import { sameSessionCausalAuthorityTx } from "./background-command-settlement";
import { mutateAndAppendSessionEventsForTurnAttempt } from "./event-append";
import { mapEvent } from "./event-rows";
import { addSessionSystemUpdateWithSourceMutation } from "./system-updates";
import { sessionEventPayloadRecord } from "./turn-metadata";
import { enqueueSessionWorkflowWakeInTransaction } from "./workflow-wakes";

// An email that waits for a person without holding the agent's turn
// (docs/decision-cards.md, "Approvals and email"). The action stays its
// connector_action_requests row; connector_action_waits says that its approval
// outlives the turn that asked, and which later attempt ran it.

const requests = schema.connectorActionRequests;
const waits = schema.connectorActionWaits;
const updates = schema.sessionSystemUpdates;

type SessionScope = { accountId: string; workspaceId: string; sessionId: string };
type RequestRow = typeof requests.$inferSelect;
type WaitRow = typeof waits.$inferSelect;

async function lockAttempt(tx: Database, identity: ConnectorActionAttemptIdentity): Promise<void> {
  await lockSessionEventWriteRows(tx, {
    rowProjection: "event",
    workspaceId: identity.workspaceId,
    controlLock: "none",
    sessionLock: "key_share",
    sessionIds: [identity.sessionId],
    turnIds: [identity.turnId],
    attemptIds: [identity.attemptId],
  });
  await assertConnectorActionAttempt(tx, identity);
}

/** Whether the chat is a Slack or Teams thread, where approvals are asked and answered. */
async function answeredInChannelTx(
  tx: Database,
  { workspaceId, sessionId }: Pick<SessionScope, "workspaceId" | "sessionId">,
): Promise<boolean> {
  const [found] = await rawRows<{ channel: boolean }>(
    tx,
    sql`select exists (select 1 from slack_interactions thread
          where thread.workspace_id = ${workspaceId}::uuid and thread.session_id = ${sessionId}::uuid)
        or exists (select 1 from teams_bot_routes thread
          where thread.workspace_id = ${workspaceId}::uuid and thread.session_id = ${sessionId}::uuid)
        as channel`,
  );
  return found?.channel === true;
}

/**
 * Let a pending email wait on its own and ask the person, in one transaction.
 * `waits` is false where it must hold the turn as before: cards are off, the
 * chat lives in Slack or Teams or works for no person who could be asked, the
 * tool sends nothing, or it was decided already. Asking again changes nothing.
 */
export async function openConnectorActionWait(
  db: Database,
  identity: ConnectorActionAttemptIdentity,
  requestId: string,
  /** The approval as a pause would name it, for the inbox and the phone. */
  approval: unknown,
): Promise<{ waits: boolean; events: SessionEvent[] }> {
  let waiting = false;
  const person = await getSessionInboxRecipient(db, identity.workspaceId, identity.sessionId);
  const result = await mutateAndAppendSessionEventsForTurnAttempt(
    db,
    identity.workspaceId,
    identity.sessionId,
    identity.turnId,
    identity.executionGeneration,
    identity.attemptId,
    [{ type: "session.approval.waiting", payload: { approvals: [approval] } }],
    {
      rowProjection: "event",
      mutate: async (tx, fence) => {
        waiting = false;
        if (!fence.allowed) return false;
        const [request] = await tx
          .select()
          .from(requests)
          .where(
            and(
              eq(requests.workspaceId, identity.workspaceId),
              eq(requests.sessionId, identity.sessionId),
              eq(requests.turnId, identity.turnId),
              eq(requests.id, requestId),
            ),
          )
          .for("update")
          .limit(1);
        if (!request) return false;
        const [open] = await tx
          .select({ requestId: waits.requestId })
          .from(waits)
          .where(eq(waits.requestId, requestId))
          .limit(1);
        if (open) {
          waiting = true;
          return false;
        }
        if (
          !person ||
          request.status !== "pending" ||
          request.inputRound !== 0 ||
          // Nothing could be sent later without the exact saved arguments.
          !decodeReviewArguments(request.reviewArguments) ||
          !editableEmailToolSends(request.toolName) ||
          !(await workspaceHasDecisionCardsTx(tx, identity.workspaceId)) ||
          (await answeredInChannelTx(tx, identity))
        )
          return false;
        await tx.insert(waits).values({
          requestId,
          accountId: identity.accountId,
          workspaceId: identity.workspaceId,
          sessionId: identity.sessionId,
        });
        waiting = true;
        return true;
      },
    },
  );
  return { waits: waiting, events: result.events };
}

/** Whether a person can still decide this action, though its turn went on. */
export const connectorActionWaitIsOpen = (wait: {
  closedAt: Date | null;
  executionStartedAt: Date | null;
}): boolean => wait.closedAt === null && wait.executionStartedAt === null;

export type ConnectorActionWaitDecision =
  | {
      action: "accepted";
      event: SessionEvent;
      events: SessionEvent[];
      workflowWakeRevision: number;
    }
  | {
      action: "conflict";
      sessionStatus: SessionStatus;
      reason: "already_decided" | "not_pending";
      decided: "approve" | "reject" | null;
    };

/** Unwinds a write when another decision, attempt or closed chat came first. */
class ConnectorActionWaitSettledError extends Error {
  override readonly name = "ConnectorActionWaitSettledError";
}

async function latestWait(
  tx: Database,
  input: { workspaceId: string; sessionId: string; approvalId: string },
): Promise<{ request: RequestRow; wait: WaitRow } | undefined> {
  const [found] = await tx
    .select({ request: requests, wait: waits })
    .from(requests)
    .innerJoin(waits, eq(waits.requestId, requests.id))
    .where(
      and(
        eq(requests.workspaceId, input.workspaceId),
        eq(requests.sessionId, input.sessionId),
        eq(requests.approvalId, input.approvalId),
      ),
    )
    .orderBy(desc(requests.createdAt))
    .limit(1);
  return found;
}

function clipUtf8(text: string, max: number): string {
  const bytes = Buffer.from(text, "utf8");
  if (bytes.length <= max) return text;
  return `${bytes
    .subarray(0, max - 4)
    .toString("utf8")
    .replace(/\uFFFD+$/u, "")}…`;
}

const waitUpdate = (
  request: RequestRow,
  state: ConnectorActionUpdateState,
  edited: boolean,
  detail?: string,
) => ({
  kind: "session_wait_timeout" as const,
  sourceId: request.id,
  payload: {
    type: "session_wait_timeout" as const,
    waitTurnId: request.turnId,
    deadlineAt: new Date().toISOString(),
    reason: "An email waited for a person's approval.",
    connectorAction: {
      requestId: request.id,
      approvalId: request.approvalId,
      toolName: request.toolName,
      state,
      edited,
      ...(detail ? { detail: clipUtf8(detail, 4096) } : {}),
    },
  },
});

/** The update runs on the accounts of the turn that asked, never the decider's. */
async function askingAuthority(db: Database, scope: SessionScope, turnId: string) {
  const authority = await withRlsContext(
    db,
    scope,
    async (tx) => await sameSessionCausalAuthorityTx(tx, { ...scope, turnId }),
  );
  return {
    personalConnectionDelegations: authority?.personalConnectionDelegations ?? [],
    mcpAccountBindings: authority?.mcpAccountBindings ?? null,
    lineage: authority?.lineage ?? {},
    ...(authority
      ? {
          xaiProviderAccountAuthoritySnapshot: authority.xaiProviderAccountAuthoritySnapshot,
          claudeProviderAccountAuthoritySnapshot: authority.claudeProviderAccountAuthoritySnapshot,
          subscriptionAuthority: authority.subscriptionAuthority,
        }
      : {}),
  };
}

async function wake(
  tx: Database,
  scope: SessionScope,
  temporalWorkflowId: string | null | undefined,
): Promise<number> {
  return await enqueueSessionWorkflowWakeInTransaction(tx, {
    ...scope,
    temporalWorkflowId: temporalWorkflowId ?? `session-${scope.sessionId}`,
    reason: "approval_decision",
  });
}

/**
 * Decide an action that waits without its turn. Null when this approval isn't
 * one: the caller then decides it in its turn. The decision, the person's own
 * version and the update that wakes the chat commit together.
 */
export async function decideConnectorActionWait(
  db: Database,
  input: SessionScope & {
    approvalId: string;
    subjectId: string;
    decision: "approve" | "reject";
    message?: string;
    /** What the card showed, kept with the decision for the chat's history. */
    shownFacts?: unknown;
    edits?: ToolReviewEdits;
    respondedByKind?: ChildRequiresActionRespondedByKind;
    decidedBySignedInPerson?: boolean;
    saidBySignedInPerson?: boolean;
    clientEventId?: string | null;
    /** The decision came with a limited credential, so the turn it starts keeps that limit. */
    limitedCredential?: boolean;
    /** Throws for a response this kind of approval can't take, once it is known to be one. */
    refuse?: () => void;
  },
): Promise<ConnectorActionWaitDecision | null> {
  const scope = {
    accountId: input.accountId,
    workspaceId: input.workspaceId,
    sessionId: input.sessionId,
  };
  const editsDigest = input.edits ? approvalEditsDigest(input.edits) : undefined;
  const found = await withRlsContext(db, scope, async (tx) => await latestWait(tx, input));
  if (!found) return null;
  input.refuse?.();
  const settled = async (): Promise<ConnectorActionWaitDecision> =>
    await withRlsContext(db, scope, async (tx): Promise<ConnectorActionWaitDecision> => {
      const request = (await latestWait(tx, input))?.request;
      const [session] = await tx
        .select({
          status: schema.sessions.status,
          temporalWorkflowId: schema.sessions.temporalWorkflowId,
        })
        .from(schema.sessions)
        .where(eq(schema.sessions.id, input.sessionId))
        .limit(1);
      const sessionStatus = (session?.status ?? "cancelled") as SessionStatus;
      const [event] = request?.decisionEventId
        ? await tx
            .select()
            .from(schema.sessionEvents)
            .where(
              and(
                eq(schema.sessionEvents.workspaceId, input.workspaceId),
                eq(schema.sessionEvents.sessionId, input.sessionId),
                eq(schema.sessionEvents.id, request.decisionEventId),
              ),
            )
            .limit(1)
        : [];
      if (!request?.decision || !event) {
        return { action: "conflict", sessionStatus, reason: "not_pending", decided: null };
      }
      const recorded = sessionEventPayloadRecord(event.payload, event.payloadCodecVersion);
      // The same decision again (a double click, a lost response) is the one recorded.
      return request.decision === input.decision && recorded.editsDigest === editsDigest
        ? {
            action: "accepted",
            event: mapEvent(event),
            events: [],
            workflowWakeRevision: await wake(tx, scope, session?.temporalWorkflowId),
          }
        : {
            action: "conflict",
            sessionStatus,
            reason: "already_decided",
            decided: request.decision,
          };
    });
  if (found.request.status !== "pending" || !connectorActionWaitIsOpen(found.wait)) {
    return await settled();
  }
  const byPerson =
    input.decidedBySignedInPerson === true && (input.respondedByKind ?? "human") === "human";
  const approved = input.decision === "approve";
  const said = approved ? undefined : input.message?.trim() || undefined;
  let decisionEvent: SessionEvent | undefined;
  const authority = await askingAuthority(db, scope, found.request.turnId);
  try {
    const result = await addSessionSystemUpdateWithSourceMutation(
      db,
      {
        ...scope,
        classification: "info",
        dedupeKey: `connector-action-decided:${found.request.id}`,
        summary: approved
          ? "The person approved the email that was waiting. Opengeni sends it; don't send it yourself."
          : "The person declined the email that was waiting. It was not sent. Don't write it again unless they ask; detail has their words, if they gave any.",
        ...waitUpdate(
          found.request,
          approved ? "approved" : "declined",
          approved && Object.keys(input.edits?.fields ?? {}).length > 0,
          said,
        ),
        ...authority,
        lineage: {
          ...authority.lineage,
          ...(input.limitedCredential ? { [LIMITED_CREDENTIAL_CONTEXT_KEY]: true } : {}),
        },
      },
      async () => undefined,
      {
        prepareSource: async (tx) => {
          const locks = await lockSessionEventWriteRows(tx, {
            workspaceId: input.workspaceId,
            controlLock: "share",
            sessionIds: [input.sessionId],
          });
          const session = locks.sessions[0];
          if (!session) throw new Error(`Session not found: ${input.sessionId}`);
          const [request] = await tx
            .select()
            .from(requests)
            .where(eq(requests.id, found.request.id))
            .for("update")
            .limit(1);
          const [wait] = await tx
            .select()
            .from(waits)
            .where(eq(waits.requestId, found.request.id))
            .for("update")
            .limit(1);
          if (request?.status !== "pending" || !wait || !connectorActionWaitIsOpen(wait)) {
            throw new ConnectorActionWaitSettledError();
          }
          const row = {
            workspaceId: input.workspaceId,
            sessionId: input.sessionId,
            turnId: request.turnId,
            approvalId: input.approvalId,
          };
          if (approved) {
            const owner = await pendingApprovalAccountOwner(tx, row);
            if (owner !== null && owner.subjectId !== input.subjectId) {
              throw new SessionApprovalForbiddenError(owner);
            }
          }
          const edits =
            approved && input.edits
              ? await approvedActionEditsInTransaction(tx, { ...row, edits: input.edits, byPerson })
              : null;
          const [event] = await tx
            .insert(schema.sessionEvents)
            .values(
              withLosslessContentWriteVersion(
                {
                  accountId: session.accountId,
                  workspaceId: input.workspaceId,
                  sessionId: input.sessionId,
                  // Turnless: the turn that asked has gone on and is never resumed.
                  sequence: session.lastSequence + 1,
                  type: "user.approvalDecision",
                  payload: {
                    approvalId: input.approvalId,
                    decision: input.decision,
                    ...(input.message !== undefined ? { message: input.message } : {}),
                    ...(said && byPerson && input.saidBySignedInPerson
                      ? { messageBy: "person" }
                      : {}),
                    ...(input.shownFacts !== undefined ? { shownFacts: input.shownFacts } : {}),
                    ...(editsDigest ? { editsDigest } : {}),
                  },
                  clientEventId: input.clientEventId ?? null,
                },
                "payload",
                "payloadCodecVersion",
              ),
            )
            .returning();
          if (!event) throw new Error("Failed to append approval decision");
          const [decided] = await tx
            .update(requests)
            .set({
              status: approved ? "approved" : "rejected",
              ...(edits ?? {}),
              decision: input.decision,
              decisionBySubjectId: boundedConnectorActionText(
                input.subjectId,
                "approval actor",
                1024,
              ),
              decisionByKind: input.respondedByKind ?? "human",
              decisionBySignedInPerson: input.decidedBySignedInPerson === true,
              decisionEventId: event.id,
              decidedAt: event.occurredAt,
              updatedAt: new Date(),
            })
            .where(eq(requests.id, request.id))
            .returning();
          if (!decided) throw new Error("Waiting connector action disappeared");
          await insertConnectorActionAudit(tx, {
            row: decided,
            action: "connector.action.approval_decided",
            subjectId: input.subjectId,
            extra: {
              decision: input.decision,
              ...(edits ? { editedFields: Object.keys(edits.approvedEdits).sort() } : {}),
            },
          });
          decisionEvent = mapEvent(event);
          return { events: [decisionEvent] };
        },
      },
    );
    // An archived or cancelled chat takes no more work.
    if (!("update" in result) || !decisionEvent) return await settled();
    return {
      action: "accepted",
      event: decisionEvent,
      events: result.events,
      // A paused chat isn't woken by the update; the signal still needs a revision.
      workflowWakeRevision:
        result.workflowWakeRevision ??
        (await withRlsContext(
          db,
          scope,
          async (tx) => await wake(tx, scope, result.temporalWorkflowId),
        )),
    };
  } catch (error) {
    if (error instanceof ConnectorActionWaitSettledError) return await settled();
    throw error;
  }
}

export type ApprovedConnectorActionWait = {
  requestId: string;
  approvalId: string;
  connectionId: string;
  serverId: string;
  toolName: string;
  arguments: Record<string, unknown>;
  approvedEdits: ToolReviewEditedFields | null;
  /** What the person was shown, to check again right before it is sent. */
  reviewContext: ToolReviewContext | null;
  /** The chat already read the decision: the turn that runs on the asking accounts is here or past. */
  announced: boolean;
};

function approvedWait(
  request: RequestRow,
  args: Record<string, unknown>,
  announced: boolean,
): ApprovedConnectorActionWait {
  return {
    requestId: request.id,
    approvalId: request.approvalId,
    connectionId: request.connectionId,
    serverId: request.serverId,
    toolName: request.toolName,
    arguments: args,
    approvedEdits: request.approvedEdits,
    reviewContext: request.reviewContext,
    announced,
  };
}

/**
 * Approved actions this attempt should run, oldest first. One that an earlier
 * attempt began and never settled is among `lost`: it may have been sent.
 */
export async function listApprovedConnectorActionWaits(
  db: Database,
  identity: ConnectorActionAttemptIdentity,
): Promise<{ ready: ApprovedConnectorActionWait[]; lost: string[] }> {
  return await withRlsContext(
    db,
    { accountId: identity.accountId, workspaceId: identity.workspaceId },
    async (tx) => {
      const rows = await tx
        .select({ request: requests, wait: waits })
        .from(waits)
        .innerJoin(requests, eq(requests.id, waits.requestId))
        .where(
          and(
            eq(waits.workspaceId, identity.workspaceId),
            eq(waits.sessionId, identity.sessionId),
            isNull(waits.closedAt),
          ),
        )
        .orderBy(asc(requests.decidedAt), asc(requests.id));
      const approved = rows.filter(
        ({ request, wait }) => request.status === "approved" && !wait.executionStartedAt,
      );
      const unread =
        approved.length === 0
          ? []
          : await tx
              .select({ sourceId: updates.sourceId })
              .from(updates)
              .where(
                and(
                  eq(updates.workspaceId, identity.workspaceId),
                  eq(updates.sessionId, identity.sessionId),
                  eq(updates.state, "pending"),
                  inArray(
                    updates.dedupeKey,
                    approved.map(({ request }) => `connector-action-decided:${request.id}`),
                  ),
                ),
              );
      const pending = new Set(unread.map(({ sourceId }) => sourceId));
      return {
        ready: approved.map(({ request }) => {
          const args = decodeReviewArguments(request.reviewArguments);
          if (!args) throw new Error("Approved email lost its saved arguments");
          return approvedWait(request, args, !pending.has(request.id));
        }),
        lost: rows
          .filter(
            ({ request, wait }) =>
              request.status === "executing" && wait.executionAttemptId !== identity.attemptId,
          )
          .map(({ request }) => request.id),
      };
    },
    { sharedRead: true, planFamily: "session-read" },
  );
}

/**
 * Take one approved action to run it, before the provider is called. Whoever
 * gets it is the only one that ever does: null for every other attempt.
 */
export async function beginConnectorActionWait(
  db: Database,
  identity: ConnectorActionAttemptIdentity,
  requestId: string,
): Promise<ApprovedConnectorActionWait | null> {
  return await retryRlsPersistence(
    db,
    { accountId: identity.accountId, workspaceId: identity.workspaceId },
    { stage: "connector_action_wait_begin", correlationId: requestId },
    async (scoped) =>
      await scoped.transaction(async (raw) => {
        const tx = raw as unknown as Database;
        await lockAttempt(tx, identity);
        const [request] = await tx
          .select()
          .from(requests)
          .where(
            and(
              eq(requests.workspaceId, identity.workspaceId),
              eq(requests.sessionId, identity.sessionId),
              eq(requests.id, requestId),
            ),
          )
          .for("update")
          .limit(1);
        const [wait] = await tx
          .select()
          .from(waits)
          .where(eq(waits.requestId, requestId))
          .for("update")
          .limit(1);
        if (request?.status !== "approved" || !wait || !connectorActionWaitIsOpen(wait)) {
          return null;
        }
        const args = decodeReviewArguments(request.reviewArguments);
        if (!args) throw new Error("Approved email lost its saved arguments");
        const now = new Date();
        await tx
          .update(waits)
          .set({
            executionTurnId: identity.turnId,
            executionAttemptId: identity.attemptId,
            executionStartedAt: now,
          })
          .where(eq(waits.requestId, requestId));
        const [executing] = await tx
          .update(requests)
          .set({ status: "executing", executionStartedAt: now, updatedAt: now })
          .where(eq(requests.id, requestId))
          .returning();
        if (!executing) throw new Error("Approved connector action disappeared");
        await insertConnectorActionAudit(tx, {
          row: executing,
          action: "connector.action.execution_started",
          subjectId: identity.initiator.subjectId,
          extra: {
            outcome: "started",
            executionTurnId: identity.turnId,
            executionAttemptId: identity.attemptId,
          },
        });
        return approvedWait(request, args, true);
      }),
  );
}

const FINISHED = {
  sent: {
    status: "completed",
    outcome: "completed",
    audit: "connector.action.execution_completed",
    summary: "The approved email was sent.",
  },
  not_sent: {
    status: "failed",
    outcome: "not_executed",
    audit: "connector.action.execution_not_executed",
    summary: "The approved email was not sent.",
  },
  unknown: {
    status: "uncertain",
    outcome: "uncertain",
    audit: "connector.action.execution_uncertain",
    summary:
      "It is unknown whether the approved email was sent. Look in the account's sent mail before you write it again.",
  },
} as const;
const SENT_AS_CHANGED =
  "The approved email was sent with the person's changes. detail has what was sent; build on that version.";

/**
 * Record what became of a begun action and tell its agent, in one transaction.
 * Settling it again, also differently, changes nothing.
 */
export async function finishConnectorActionWait(
  db: Database,
  scope: SessionScope,
  input: { requestId: string; state: keyof typeof FINISHED; detail?: string },
): Promise<SessionEvent[]> {
  const [request] = await withRlsContext(
    db,
    scope,
    async (tx) => await tx.select().from(requests).where(eq(requests.id, input.requestId)).limit(1),
  );
  if (!request || request.sessionId !== scope.sessionId) {
    throw new Error("Connector action request not found for completion");
  }
  const finished = FINISHED[input.state];
  const settle = async (tx: Database): Promise<void> => {
    const now = new Date();
    const [row] = await tx
      .update(requests)
      .set({
        status: finished.status,
        outcome: finished.outcome,
        executionFinishedAt: now,
        updatedAt: now,
      })
      .where(and(eq(requests.id, request.id), eq(requests.status, "executing")))
      .returning();
    if (!row) throw new ConnectorActionWaitSettledError();
    await insertConnectorActionAudit(tx, {
      row,
      action: finished.audit,
      subjectId: row.initiatorSubjectId,
      extra: { outcome: finished.outcome },
    });
  };
  try {
    const result = await addSessionSystemUpdateWithSourceMutation(
      db,
      {
        ...scope,
        classification: input.state === "sent" ? "info" : "action_required",
        dedupeKey: `connector-action-finished:${request.id}`,
        summary:
          input.state === "sent" && request.approvedEdits ? SENT_AS_CHANGED : finished.summary,
        ...waitUpdate(request, input.state, request.approvedEdits !== null, input.detail),
        ...(await askingAuthority(db, scope, request.turnId)),
      },
      // A chat archived meanwhile still records what happened.
      async (tx, _wakeEventId, _updateId, rejection) => {
        if (rejection !== null) await settle(tx);
      },
      { prepareSource: settle },
    );
    return "events" in result ? result.events : [];
  } catch (error) {
    if (error instanceof ConnectorActionWaitSettledError) return [];
    throw error;
  }
}

/**
 * The agent takes back an email nobody has decided yet: its card leaves and a
 * late approval is refused. False when it was decided or taken back already.
 */
export async function withdrawConnectorActionWaitInTransaction(
  tx: Database,
  input: { workspaceId: string; sessionId: string; approvalId: string },
): Promise<boolean> {
  const found = await latestWait(tx, input);
  if (!found) return false;
  // The request before the wait, as a decision locks them.
  const [request] = await tx
    .select({ status: requests.status })
    .from(requests)
    .where(eq(requests.id, found.request.id))
    .for("update")
    .limit(1);
  if (request?.status !== "pending") return false;
  const closed = await tx
    .update(waits)
    .set({ closedAt: new Date() })
    .where(and(eq(waits.requestId, found.request.id), isNull(waits.closedAt)))
    .returning({ requestId: waits.requestId });
  return closed.length > 0;
}
