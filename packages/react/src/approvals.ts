import {
  parseToolDisplayMetadata,
  type ToolDisplayMetadata,
  type SessionEvent,
} from "@opengeni/sdk";
import {
  parseMcpElicitationApprovalRequest,
  type McpElicitationApprovalRequest as McpElicitation,
} from "@opengeni/contracts/mcp-elicitation-model";

/* ----------------------------------------------------------------------------
   Pending-approvals projection

   `session.requiresAction` events live forever in the durable log, so a
   console that replays the log from sequence 0 must not render every
   historical approval as actionable. `projectPendingApprovals` folds the
   ordered event log into the approvals that are still undecided *now*:

   - `session.requiresAction` replaces the pending set with the payload's
     approvals (the producer always emits the full currently-pending set, so
     re-emission after a worker re-dispatch cannot duplicate cards);
   - `user.approvalDecision` subtracts the decided approval;
   - the owning turn finishing (`turn.completed`/`turn.failed`/
     `turn.cancelled`) clears the set — whatever was pending died with the
     turn. A `turn.cancelled` for a *different* turn (deleting a queued turn
     while the session waits on an approval) leaves the set alone.

   `session.approval.waiting` is an email that waits while the agent goes on:
   only its decision, or the agent taking it back, ends it.

   Pure function — same events in, same approvals out — so approve-then-reload
   projects to an empty set instead of a zombie Approve button.
   -------------------------------------------------------------------------- */

export type PendingApproval = {
  /** The id to send back via `user.approvalDecision` (`approvalId`). */
  id: string;
  /** Tool/function name awaiting the decision. */
  name: string;
  display?: ToolDisplayMetadata;
  arguments?: unknown;
  /**
   * The tool's MCP server stopped mid-call to ask the person these questions.
   * Approving answers them; declining ends the call.
   */
  elicitation?: McpElicitation;
  /** It waits on its own: no turn is paused for it, and the chat may be idle. */
  waitsAlone?: true;
  /** The raw approval entry from the `session.requiresAction` payload. */
  raw?: unknown;
};

/** A second way to approve, which also changes what asks from then on. */
export type StandingApproval = {
  /** The button, such as "Allow, and don't ask again in this chat". */
  label: string;
  /** What choosing it changes beyond this one action. */
  description: string;
  /** Whether this action's card offers it. */
  offered: (approval: PendingApproval) => boolean;
  /**
   * Approve the action and make the change; throw when either doesn't get
   * through, and resolve `false` when the person chose not to go on after all.
   */
  onApprove: (approval: PendingApproval) => Promise<void | false>;
};

/** The approvals carried by one `session.requiresAction` payload. */
export function approvalsFromRequiresAction(payload: unknown): PendingApproval[] {
  const approvals =
    payload && typeof payload === "object"
      ? (payload as { approvals?: unknown }).approvals
      : undefined;
  if (!Array.isArray(approvals)) {
    return [];
  }
  return approvals.map((approval, index) => {
    const raw = (approval && typeof approval === "object" ? approval : {}) as Record<
      string,
      unknown
    >;
    const rawItem =
      raw.rawItem && typeof raw.rawItem === "object"
        ? (raw.rawItem as Record<string, unknown>)
        : {};
    const display = parseToolDisplayMetadata(raw.display);
    const elicitation =
      raw.elicitation === undefined ? null : parseMcpElicitationApprovalRequest(raw.elicitation);
    return {
      // Mirror the runtime's canonical interruption identity before retaining
      // the legacy top-level callId fallback for already-normalized payloads.
      id: String(rawItem.callId ?? rawItem.id ?? raw.id ?? raw.callId ?? raw.name ?? index),
      name: String(raw.name ?? raw.toolName ?? rawItem.name ?? "approval"),
      ...(display ? { display } : {}),
      ...(elicitation ? { elicitation } : {}),
      arguments: raw.arguments ?? rawItem.arguments,
      raw: approval,
    };
  });
}

/** The approvals still awaiting a decision after replaying `events` in order. */
export function projectPendingApprovals(events: SessionEvent[]): PendingApproval[] {
  let pending: PendingApproval[] = [];
  let alone: PendingApproval[] = [];
  let owningTurnId: string | null = null;
  for (const event of events) {
    switch (event.type) {
      case "session.requiresAction": {
        pending = approvalsFromRequiresAction(event.payload);
        owningTurnId = event.turnId ?? null;
        break;
      }
      case "session.approval.waiting": {
        const asked = approvalsFromRequiresAction(event.payload);
        alone = [
          ...alone.filter((waiting) => !asked.some(({ id }) => id === waiting.id)),
          ...asked.map((approval) => ({ ...approval, waitsAlone: true as const })),
        ];
        break;
      }
      case "session.approval.withdrawn":
      case "user.approvalDecision": {
        const payload =
          event.payload && typeof event.payload === "object"
            ? (event.payload as { approvalId?: unknown })
            : {};
        if (typeof payload.approvalId === "string") {
          pending = pending.filter((approval) => approval.id !== payload.approvalId);
          alone = alone.filter((approval) => approval.id !== payload.approvalId);
        }
        break;
      }
      case "turn.completed":
      case "turn.failed":
      case "turn.cancelled":
      // A Steer that replaces an approval wait closes its approvals unexecuted.
      case "turn.superseded": {
        // Scope clearing to the turn that raised the approvals when both
        // sides carry a turn id; clear conservatively when either is unknown.
        if (owningTurnId === null || event.turnId == null || event.turnId === owningTurnId) {
          pending = [];
          owningTurnId = null;
        }
        break;
      }
      default:
        break;
    }
  }
  return [...pending, ...alone];
}

/** Those of a chat's undecided approvals that take a decision now. */
export function decidableApprovals(
  approvals: readonly PendingApproval[],
  chat: { status: string | null | undefined; archived?: boolean | undefined },
): PendingApproval[] {
  return approvals.filter((approval) =>
    approval.waitsAlone ? chat.archived !== true : approvalsDecidable(chat.status),
  );
}

/**
 * Whether a session in `status` takes decisions for its pending approvals.
 * Deciding one approval resumes the turn, and the pause's other approvals stay
 * decidable while it resumes: their cards stay up instead of vanishing until
 * the turn pauses again. Only a session whose turn ended has none.
 */
export function approvalsDecidable(status: string | null | undefined): boolean {
  return (
    status === "requires_action" ||
    status === "running" ||
    status === "queued" ||
    status === "recovering" ||
    status === "waiting_capacity"
  );
}
