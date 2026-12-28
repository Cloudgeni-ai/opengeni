import {
  ToolDisplayMetadata,
  type CodemodeOperation,
  type SessionEvent,
} from "@opengeni/contracts";
import {
  APPROVAL_PENDING_MAX_JSON_BYTES,
  CODEMODE_CALL_DECLINED,
  getSessionEventByClientEventId,
  getSessionToolCallCreatedEventByOperationId,
  type Database,
} from "@opengeni/db";
import { withApprovalDisplayTitle } from "./agent-turn/approval-display-title";
import { codemodeToolCallCreatedClientEventId } from "./codemode-dispatcher";

/**
 * The run state's entry for a programmatic call waiting on review. It only
 * names the call: the exact arguments stay in protected storage, so a pause
 * with large Code Mode calls stays within the run state's approval budget.
 */
export function programmaticApproval(operation: CodemodeOperation) {
  return {
    id: operation.operationId,
    name: operation.identity.toolName,
    source: "codemode" as const,
    operationId: operation.operationId,
    requestId: operation.approvalRequestId,
  };
}

/**
 * Inline arguments the Code Mode entries of one `session.requiresAction` may
 * carry together: the same budget a pause's function-call approvals and their
 * arguments have in the run state. A call past it keeps `arguments: null`, and
 * clients read its saved review and paged details instead, as before.
 */
export const CODEMODE_APPROVAL_INLINE_ARGUMENTS_MAX_BYTES = APPROVAL_PENDING_MAX_JSON_BYTES;

/**
 * A turn's waiting Code Mode calls as `session.requiresAction` shows them,
 * like a function call's approval: the stored call's exact arguments and the
 * display its tool row was created with, so a client can describe what it is
 * asked to allow whichever way the agent called the tool. The program itself
 * only ever gets a compact waiting handle. `readCreated` reads the call's
 * stored `agent.toolCall.created` event.
 */
export async function programmaticApprovalRequests(
  operations: readonly CodemodeOperation[],
  readCreated: (operation: CodemodeOperation) => Promise<SessionEvent | null>,
): Promise<unknown[]> {
  const waiting = operations.filter((operation) => operation.state === "waiting_for_approval");
  const created = await Promise.all(
    // Presentation only: an unreadable event leaves the plain tool name.
    waiting.map((operation) => readCreated(operation).catch(() => null)),
  );
  let inlineBytes = 0;
  return waiting.map((operation, index) => {
    const bytes = Buffer.byteLength(JSON.stringify(operation.arguments), "utf8");
    const inline = inlineBytes + bytes <= CODEMODE_APPROVAL_INLINE_ARGUMENTS_MAX_BYTES;
    if (inline) inlineBytes += bytes;
    return withApprovalDisplayTitle({
      ...programmaticApproval(operation),
      display: storedCallDisplay(operation, created[index]),
      arguments: inline ? operation.arguments : null,
    });
  });
}

/** The stored `agent.toolCall.created` event of one Code Mode call. */
export async function readCodemodeToolCallCreated(
  db: Database,
  operation: CodemodeOperation,
): Promise<SessionEvent | null> {
  return (
    (await getSessionEventByClientEventId(
      db,
      operation.workspaceId,
      operation.sessionId,
      codemodeToolCallCreatedClientEventId(operation.operationId),
    )) ??
    // Calls created before their events had a deterministic client event id.
    (await getSessionToolCallCreatedEventByOperationId(db, {
      workspaceId: operation.workspaceId,
      sessionId: operation.sessionId,
      turnId: operation.turnId,
      attemptId: operation.attemptId,
      operationId: operation.operationId,
    }))
  );
}

function storedCallDisplay(
  operation: CodemodeOperation,
  created: SessionEvent | null | undefined,
): ToolDisplayMetadata {
  const payload =
    created?.type === "agent.toolCall.created" &&
    created.payload &&
    typeof created.payload === "object" &&
    !Array.isArray(created.payload)
      ? (created.payload as Record<string, unknown>)
      : null;
  if (payload?.id === operation.operationId && payload.origin === "codemode") {
    const display = ToolDisplayMetadata.safeParse(payload.display);
    if (display.success) return display.data;
  }
  return { toolName: operation.identity.toolName };
}

/** What the person wrote when they declined the call; its result says it too. */
function declinedSaying(operation: CodemodeOperation): string {
  return operation.errorCode === "approval_rejected" &&
    operation.errorMessage &&
    operation.errorMessage !== CODEMODE_CALL_DECLINED
    ? `. ${operation.errorMessage}`
    : "";
}

export function programmaticContinuationNote(
  operations: readonly CodemodeOperation[],
): string | undefined {
  if (operations.length === 0) return undefined;
  return [
    "Stored programmatic operations (durable server receipts):",
    ...operations.map(
      (operation) =>
        `${operation.operationId}: ${operation.state}${operation.errorCode ? ` (${operation.errorCode})` : ""}${declinedSaying(operation)}`,
    ),
    "Approval resumes the stored operation, not the earlier program's JavaScript stack. Read results with the current Codemode client's status/resume handle. Do not resubmit arguments for completed, running, waiting, or uncertain operations.",
  ].join("\n");
}
