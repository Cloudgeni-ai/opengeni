import type { Agent } from "@openai/agents";
import {
  OPEN_SUFFIX_RUN_STATE_BLOB,
  approvalIdentifier,
  withPublicApprovalFields,
  type HumanInputResponse,
  type McpElicitationContent,
  type SessionEvent,
} from "@opengeni/contracts";
import {
  appendSessionHistoryItems,
  declinedCallWords,
  getActiveSessionHistoryItems,
  interruptedToolCallEventOutput,
  interruptedToolCallResult,
  listRecordedInteractionToolCallIds,
  listTurnApprovalDecisions,
  listTurnOpenSuffixToolCalls,
  nextSessionHistoryPosition,
  personsDeclineWords,
  recordPendingSessionToolCallResult,
  replacePendingToolCallMcpInputRequest,
  startPausedToolCall,
  type Database,
  type OpenSuffixPendingToolCall,
} from "@opengeni/db";
import {
  failedToolCallEventOutput,
  functionCallResultItem,
  mcpElicitationApproval,
  mcpInputRequestOf,
  parseMcpInputRequest,
  prepareAgentToolInvocation,
  sanitizeHistoryItemsForModel,
  type McpInputAnswer,
  type McpInputRequest,
  type PreparedAgentToolResult,
} from "@opengeni/runtime";
import { errorMessage } from "@opengeni/contracts/values";
import {
  interactionPauseCallFromItem,
  type InteractionPauseCall,
  type InteractionPauseRequest,
} from "./agent-turn/interaction-pause";

export type OpenSuffixResumeOutcome =
  | { action: "continue" }
  | { action: "requires_action" }
  | { action: "cancelled" };

type OpenSuffixSettle = (input: {
  events: Array<
    | { type: "session.requiresAction"; payload: { approvals: unknown[] } }
    | { type: "session.status.changed"; payload: { status: "requires_action" } }
  >;
  turnStatus: "requires_action";
  sessionStatus: "requires_action";
  activeTurnId: string;
  runState: {
    serializedRunState: string;
    pendingApprovals: unknown[];
    interactionInterventionRequests?: InteractionPauseRequest[];
  };
}) => Promise<boolean>;

/**
 * How a re-freeze records interaction_request_human calls of the same pause
 * that hold no intervention yet: a call refused while another refusal
 * resumed the turn (a pause records one refusal at a time) is passed to the
 * settlement again, so it is recorded or refused as its own result.
 */
export type OpenSuffixInteractionRequests = {
  build: (calls: InteractionPauseCall[]) => Promise<InteractionPauseRequest[]>;
  /** Called after the re-freeze committed, with the calls it passed. */
  recorded?: (calls: InteractionPauseCall[]) => Promise<void>;
};

function argumentsJsonFromCallItem(callItem: Record<string, unknown>): string {
  const raw = callItem.arguments;
  if (typeof raw === "string") {
    return raw;
  }
  return JSON.stringify(raw ?? {});
}

function toolNameFromCallItem(callItem: Record<string, unknown>): string {
  return typeof callItem.name === "string" && callItem.name.length > 0 ? callItem.name : "tool";
}

function pendingApprovalProjection(row: OpenSuffixPendingToolCall): unknown {
  return {
    id: row.callId,
    name: toolNameFromCallItem(row.callItem),
    arguments: row.callItem.arguments ?? null,
    raw: row.callItem,
    ...(row.mcpInputRequest
      ? { elicitation: mcpElicitationApproval(parseMcpInputRequest(row.mcpInputRequest)) }
      : {}),
  };
}

function remainingSuffixApprovals(
  rows: readonly OpenSuffixPendingToolCall[],
  kinds: ReadonlySet<OpenSuffixPendingToolCall["interruptionKind"]>,
): unknown[] {
  return rows
    .filter((row) => row.resultItem == null && kinds.has(row.interruptionKind))
    .map(pendingApprovalProjection);
}

/** Matches the original pause `session.requiresAction` payload: ordinary approvals only. */
export function remainingPendingApprovalsFromSuffix(
  rows: readonly OpenSuffixPendingToolCall[],
): unknown[] {
  return remainingSuffixApprovals(rows, new Set(["approval"]));
}

/** Leftover `pendingApprovals` snapshot includes interaction interventions. */
export function remainingRunStatePendingApprovalsFromSuffix(
  rows: readonly OpenSuffixPendingToolCall[],
): unknown[] {
  return remainingSuffixApprovals(rows, new Set(["approval", "interaction_intervention"]));
}

export function openSuffixHistoryItems(
  row: OpenSuffixPendingToolCall,
  resultItem: Record<string, unknown>,
  toolOutputTruncationTokens: number,
): Record<string, unknown>[] {
  return sanitizeHistoryItemsForModel(
    [...row.tiedReasoningItems, row.callItem, resultItem],
    toolOutputTruncationTokens,
  ) as Record<string, unknown>[];
}

export function matchingOpenSuffixCallId(input: {
  trigger: Pick<SessionEvent, "type" | "payload">;
  humanInputToolCallId?: string | undefined;
}): string | null {
  if (input.trigger.type === "user.humanInputResponse") {
    return input.humanInputToolCallId ?? null;
  }
  if (input.trigger.type === "user.approvalDecision") {
    const payload = input.trigger.payload as { approvalId?: unknown };
    return typeof payload.approvalId === "string" ? payload.approvalId : null;
  }
  return null;
}

function historyItemCallId(item: Record<string, unknown>): string | null {
  const value = item.callId ?? item.call_id ?? item.id;
  return typeof value === "string" && value.length > 0 ? value : null;
}

export function resolveOpenSuffixResumeTarget(
  rows: readonly OpenSuffixPendingToolCall[],
  callId: string | null,
): OpenSuffixPendingToolCall | null {
  if (!callId) {
    return null;
  }
  return rows.find((row) => row.callId === callId) ?? null;
}

/**
 * The open call a resume's trigger answers, or null when it answers none: a
 * decision answers an approval (or person-handoff) call, a question answer
 * answers a question call. A trigger that answers no open call of this turn
 * is stale (already applied, or recorded for another pause); the resume then
 * applies the pause's other recorded decisions and keeps waiting for the
 * rest, never failing the turn.
 */
export function resolveOpenSuffixTriggerTarget(
  rows: readonly OpenSuffixPendingToolCall[],
  trigger: Pick<SessionEvent, "type">,
  callId: string | null,
): OpenSuffixPendingToolCall | null {
  const row = resolveOpenSuffixResumeTarget(rows, callId);
  if (!row) return null;
  if (trigger.type === "user.humanInputResponse") {
    return row.interruptionKind === "human_input" ? row : null;
  }
  if (trigger.type === "user.approvalDecision") {
    return row.interruptionKind === "approval" ||
      row.interruptionKind === "interaction_intervention"
      ? row
      : null;
  }
  return null;
}

/** The trigger of a resume: the decision or answer that claimed it, with its log position. */
export type OpenSuffixResumeTrigger = Pick<SessionEvent, "type" | "payload"> & {
  sequence?: number;
  /** The turn the answer was recorded for; omitted only by callers without one. */
  turnId?: string | null | undefined;
};

/**
 * True when the trigger was recorded for this turn. Call ids can repeat across
 * turns, so another turn's answer (or a turnless one) never settles or
 * pre-approves this turn's call, even when its call id matches.
 */
export function openSuffixTriggerAnswersTurn(
  trigger: Pick<OpenSuffixResumeTrigger, "turnId">,
  turnId: string,
): boolean {
  return trigger.turnId === undefined || trigger.turnId === turnId;
}

/** The question round a still-open call asks, if its MCP server asked one. */
function openSuffixRowRound(row: OpenSuffixPendingToolCall): number | undefined {
  return row.mcpInputRequest ? parseMcpInputRequest(row.mcpInputRequest).round : undefined;
}

/**
 * True when a decision is for the question the call asks now (none, for a call
 * without one). A worker that stops after it stored the server's next question
 * resumes with the previous question's answer, which must not answer the new one.
 */
function decisionAnswersRow(
  row: OpenSuffixPendingToolCall,
  payload: { elicitationRound?: unknown },
): boolean {
  return payload.elicitationRound === openSuffixRowRound(row);
}

/**
 * The other approvals of this pause that already hold a decision: every
 * still-open approval call with a decision recorded up to the resume's
 * trigger, for the question round it asks now. A pause's decisions are
 * applied in one resume, so deciding several approvals never costs a
 * restart (or a fresh ask) per decision. A decision recorded after the
 * trigger resumes the turn again; it is never lost and never applied twice.
 */
export async function openSuffixSiblingDecisions(input: {
  db: Database;
  workspaceId: string;
  sessionId: string;
  turnId: string;
  trigger: OpenSuffixResumeTrigger;
  rows?: readonly OpenSuffixPendingToolCall[];
}): Promise<Array<{ row: OpenSuffixPendingToolCall; payload: Record<string, unknown> }>> {
  if (
    typeof input.trigger.sequence !== "number" ||
    (input.trigger.type !== "user.approvalDecision" &&
      input.trigger.type !== "user.humanInputResponse")
  ) {
    return [];
  }
  const rows =
    input.rows ??
    (await listTurnOpenSuffixToolCalls(input.db, input.workspaceId, input.sessionId, input.turnId));
  const triggerCallId =
    input.trigger.type === "user.approvalDecision" &&
    openSuffixTriggerAnswersTurn(input.trigger, input.turnId)
      ? (input.trigger.payload as { approvalId?: unknown }).approvalId
      : undefined;
  const open = rows.filter(
    (row) =>
      row.resultItem == null &&
      row.callId !== triggerCallId &&
      (row.interruptionKind === "approval" || row.interruptionKind === "interaction_intervention"),
  );
  if (open.length === 0) return [];
  const decisions = await listTurnApprovalDecisions(input.db, {
    workspaceId: input.workspaceId,
    sessionId: input.sessionId,
    turnId: input.turnId,
    throughSequence: input.trigger.sequence,
  });
  const siblings: Array<{ row: OpenSuffixPendingToolCall; payload: Record<string, unknown> }> = [];
  for (const row of open) {
    // Oldest first: the newest decision for this round wins.
    const decision = [...decisions]
      .reverse()
      .find(
        (candidate) =>
          candidate.approvalId === row.callId && decisionAnswersRow(row, candidate.payload),
      );
    if (decision) siblings.push({ row, payload: decision.payload });
  }
  return siblings;
}

/** The calls a resume runs as approved: its trigger's and its approved siblings'. */
export async function openSuffixApprovedCallIds(input: {
  db: Database;
  workspaceId: string;
  sessionId: string;
  turnId: string;
  trigger: OpenSuffixResumeTrigger;
}): Promise<string[]> {
  const ids: string[] = [];
  let rows: OpenSuffixPendingToolCall[] | undefined;
  const payload = input.trigger.payload as {
    approvalId?: unknown;
    decision?: unknown;
    elicitationRound?: unknown;
  };
  if (
    input.trigger.type === "user.approvalDecision" &&
    openSuffixTriggerAnswersTurn(input.trigger, input.turnId) &&
    payload.decision === "approve" &&
    typeof payload.approvalId === "string"
  ) {
    // A programmatic approval has no open call of its own here.
    rows = await listTurnOpenSuffixToolCalls(
      input.db,
      input.workspaceId,
      input.sessionId,
      input.turnId,
    );
    const row = resolveOpenSuffixResumeTarget(rows, payload.approvalId);
    if (!row || decisionAnswersRow(row, payload)) ids.push(payload.approvalId);
  }
  for (const sibling of await openSuffixSiblingDecisions({ ...input, ...(rows ? { rows } : {}) })) {
    if (sibling.payload.decision === "approve") ids.push(sibling.row.callId);
  }
  return ids;
}

/** True when the paired call and result already exist in durable history. */
export function openSuffixPairPresentInHistory(
  items: readonly Record<string, unknown>[],
  callId: string,
): boolean {
  let sawCall = false;
  for (const item of items) {
    if (historyItemCallId(item) !== callId) {
      continue;
    }
    const type = typeof item.type === "string" ? item.type : null;
    if (type === "function_call" || type === "computer_call") {
      sawCall = true;
      continue;
    }
    if (sawCall && (type === "function_call_result" || type === "computer_call_result")) {
      return true;
    }
  }
  return false;
}

function memberResult(input: {
  callId: string;
  name: string;
  output: unknown;
  /** The event's own form of the output, when it differs from the model's. */
  eventOutput?: unknown;
  resultItem?: Record<string, unknown>;
}): { resultItem: Record<string, unknown>; eventOutput: unknown } {
  return {
    resultItem:
      input.resultItem ??
      functionCallResultItem({
        callId: input.callId,
        name: input.name,
        output: input.output,
      }),
    eventOutput: Object.hasOwn(input, "eventOutput") ? input.eventOutput : input.output,
  };
}

/**
 * A resumed member either finishes with a result or, when its MCP server asks
 * the person another question, stays paused with that question.
 */
export type OpenSuffixMemberOutcome =
  | {
      resultItem: Record<string, unknown>;
      eventOutput: unknown;
      /** How the event says that the call was cut off. */
      recovery?: Record<string, unknown>;
    }
  | { asked: McpInputRequest }
  /** Nothing answers this call yet: it stays open for its own answer. */
  | { open: true }
  /** Another attempt took the turn over before the call started: nothing ran. */
  | { cancelled: true };

/**
 * What the model reads after the person declined an MCP server's question:
 * the server's own result for the declined call, then who declined and, if
 * they wrote one, their message.
 */
export function declinedMcpQuestionOutput(input: {
  output: unknown;
  server: string;
  message?: string | undefined;
}): string {
  const result =
    typeof input.output === "string" ? input.output : JSON.stringify(input.output ?? null);
  const message = input.message?.trim();
  const note = message
    ? `The person declined ${input.server}'s question and said: ${message}`
    : `The person declined ${input.server}'s question.`;
  return result.trim().length > 0 ? `${result}\n\n${note}` : note;
}

/**
 * Whether settling this call with this decision runs its tool. Approving a
 * person hand-off doesn't: its tool only returns what the person did.
 */
function decisionRunsTool(
  row: OpenSuffixPendingToolCall,
  trigger: Pick<SessionEvent, "payload">,
): boolean {
  const { decision } = trigger.payload as { decision?: unknown };
  return (
    row.interruptionKind === "approval" &&
    (decision === "approve" || (decision === "reject" && row.mcpInputRequest != null))
  );
}

const CUT_OFF_CALL_REASON = "the end of an earlier attempt";

/** Records that a call starts: `startPausedToolCall` for this attempt. */
type RecordPausedCallStart = () => Promise<{ accepted: boolean; started: boolean }>;

/** What a call gets that an earlier attempt started and that left no result, like any call cut off while it ran. */
function cutOffMemberResult(row: OpenSuffixPendingToolCall): OpenSuffixMemberOutcome {
  const eventOutput = interruptedToolCallEventOutput(CUT_OFF_CALL_REASON);
  const resultItem = interruptedToolCallResult({
    callType: row.callType,
    callId: row.callId,
    callItem: row.callItem,
    reason: CUT_OFF_CALL_REASON,
  });
  if (!resultItem)
    throw new Error(`Paused ${row.callType} ${row.callId} has no interrupted result`);
  return {
    resultItem,
    eventOutput,
    recovery: {
      interrupted: true,
      outcome: "unknown",
      reason: CUT_OFF_CALL_REASON,
      unsupportedCallShape: false,
    },
  };
}

export async function resultItemForOpenSuffixMember(input: {
  agent: Agent<any, any>;
  row: OpenSuffixPendingToolCall;
  trigger: Pick<SessionEvent, "type" | "payload">;
  humanInputResume: {
    requestId: string;
    toolCallId: string;
    response: HumanInputResponse;
  } | null;
  /**
   * Called right before the call's tool runs, once the tool is found, when
   * `decisionRunsTool`; also when the tool is gone and an earlier attempt
   * recorded a start, to learn whether the call may have run. Its error ends the resume: it says nothing about the
   * call, so it is never the call's result.
   */
  recordStart: RecordPausedCallStart;
}): Promise<OpenSuffixMemberOutcome> {
  const name = toolNameFromCallItem(input.row.callItem);
  const asked = input.row.mcpInputRequest ? parseMcpInputRequest(input.row.mcpInputRequest) : null;
  const payload = input.trigger.payload as {
    decision?: unknown;
    message?: unknown;
    refusal?: unknown;
    content?: McpElicitationContent;
  };
  const message =
    typeof payload.message === "string" && payload.message.trim().length > 0
      ? payload.message
      : undefined;
  const rejected = (): { resultItem: Record<string, unknown>; eventOutput: unknown } => {
    if (
      input.row.interruptionKind === "interaction_intervention" &&
      payload.decision === "reject" &&
      typeof payload.refusal === "string" &&
      payload.refusal.trim().length > 0
    ) {
      // Refused at the pause itself (a person-handoff request whose target
      // changed): nothing ran, and the refusal says what to do next.
      return memberResult({ callId: input.row.callId, name, output: payload.refusal });
    }
    if (input.row.interruptionKind === "approval" && payload.decision === "reject" && !message) {
      // This approval was rejected before invocation, not interrupted during execution.
      return memberResult({
        callId: input.row.callId,
        name,
        output: "Tool approval was rejected. This proposed tool call was not executed.",
      });
    }
    const words =
      input.row.interruptionKind === "approval" ? personsDeclineWords(payload) : undefined;
    if (words) {
      return memberResult({
        callId: input.row.callId,
        name,
        output: `This tool call was not executed. ${declinedCallWords(words)}`,
      });
    }
    const reason = message ?? "Tool approval was rejected.";
    const interrupted = interruptedToolCallResult({
      callType: input.row.callType,
      callId: input.row.callId,
      callItem: input.row.callItem,
      reason,
    });
    return memberResult({
      callId: input.row.callId,
      name,
      output: reason,
      ...(interrupted ? { resultItem: interrupted } : {}),
    });
  };
  if (input.row.interruptionKind === "human_input") {
    if (!input.humanInputResume || input.humanInputResume.toolCallId !== input.row.callId) {
      // Only the question's own answer settles it; anything else leaves it open.
      return { open: true };
    }
    const output = JSON.stringify({
      requestId: input.humanInputResume.requestId,
      ...input.humanInputResume.response,
    });
    return memberResult({
      callId: input.row.callId,
      name,
      output,
    });
  }
  const invoke = async (
    mcpInputAnswer?: McpInputAnswer,
  ): Promise<PreparedAgentToolResult | { ended: OpenSuffixMemberOutcome }> => {
    const failed = (error: unknown): PreparedAgentToolResult => {
      const output = errorMessage(error);
      return { output, eventOutput: failedToolCallEventOutput(output) };
    };
    let runTool: Awaited<ReturnType<typeof prepareAgentToolInvocation>>;
    try {
      runTool = await prepareAgentToolInvocation({
        agent: input.agent,
        toolName: name,
        answersServerQuestion: mcpInputAnswer !== undefined,
      });
    } catch (error) {
      // An earlier attempt may have run this call: then what it did is
      // unknown, whatever became of its tool since.
      if (input.row.startRecorded && decisionRunsTool(input.row, input.trigger)) {
        const start = await input.recordStart();
        if (!start.accepted) return { ended: { cancelled: true } };
        if (!start.started) return { ended: cutOffMemberResult(input.row) };
      }
      return failed(error);
    }
    if (decisionRunsTool(input.row, input.trigger)) {
      const start = await input.recordStart();
      if (!start.accepted) return { ended: { cancelled: true } };
      if (!start.started) return { ended: cutOffMemberResult(input.row) };
    }
    try {
      const result = await runTool({
        argumentsJson: argumentsJsonFromCallItem(input.row.callItem),
        callId: input.row.callId,
        ...(mcpInputAnswer ? { mcpInputAnswer } : {}),
      });
      const askedAgain = mcpInputRequestOf(result.output);
      return askedAgain ? { ended: { asked: askedAgain } } : result;
    } catch (error) {
      return failed(error);
    }
  };
  if (payload.decision === "approve") {
    const outcome = await invoke(
      asked ? { request: asked, action: "accept", content: payload.content ?? {} } : undefined,
    );
    if ("ended" in outcome) return outcome.ended;
    return memberResult({ callId: input.row.callId, name, ...outcome });
  }
  if (asked && input.row.interruptionKind === "approval" && payload.decision === "reject") {
    // The server stopped mid-call to ask: it is told the person declined and
    // finishes the call its own way, or asks something else.
    const outcome = await invoke({ request: asked, action: "decline" });
    if ("ended" in outcome) return outcome.ended;
    return memberResult({
      callId: input.row.callId,
      name,
      output: declinedMcpQuestionOutput({ output: outcome.output, server: asked.server, message }),
    });
  }
  return rejected();
}

export async function settleOpenSuffixResumeIfNeeded(input: {
  /** Approvals outside the open suffix, as the run state keeps them. */
  additionalApprovals?: unknown[];
  /**
   * The same approvals as `session.requiresAction` shows them, when that
   * differs from the run state's entry (a Code Mode call carries its stored
   * call). Defaults to `additionalApprovals`.
   */
  additionalApprovalRequests?: unknown[];
  db: Database;
  agent: Agent<any, any>;
  accountId: string;
  workspaceId: string;
  sessionId: string;
  turnId: string;
  executionGeneration: number;
  attemptId: string;
  trigger: OpenSuffixResumeTrigger;
  humanInputResume: {
    requestId: string;
    toolCallId: string;
    response: HumanInputResponse;
  } | null;
  modelToolOutputTruncationTokens: number;
  settle: OpenSuffixSettle;
  publish?: (
    events: Array<{
      type: "agent.toolCall.output";
      payload: { id: string; output: unknown; recovery?: Record<string, unknown> };
    }>,
  ) => Promise<unknown>;
  interactionRequests?: OpenSuffixInteractionRequests;
}): Promise<OpenSuffixResumeOutcome> {
  if (
    input.trigger.type !== "user.approvalDecision" &&
    input.trigger.type !== "user.humanInputResponse" &&
    !input.additionalApprovals?.length
  ) {
    return { action: "continue" };
  }
  const rows = await listTurnOpenSuffixToolCalls(
    input.db,
    input.workspaceId,
    input.sessionId,
    input.turnId,
  );
  if (rows.length === 0 && !input.additionalApprovals?.length) {
    return { action: "continue" };
  }
  const callId = matchingOpenSuffixCallId({
    trigger: input.trigger,
    humanInputToolCallId: input.humanInputResume?.toolCallId,
  });
  // A trigger that answers no open call (stale, or a programmatic approval
  // the dispatcher already took) settles nothing itself. Its pause's other
  // recorded decisions still apply below, and whatever stays open is asked
  // again, so a stale answer can never end the turn.
  const answered = openSuffixTriggerAnswersTurn(input.trigger, input.turnId)
    ? resolveOpenSuffixTriggerTarget(rows, input.trigger, callId)
    : null;
  const target =
    answered &&
    (input.trigger.type !== "user.approvalDecision" ||
      decisionAnswersRow(answered, input.trigger.payload as Record<string, unknown>))
      ? answered
      : null;
  // The pause's other decisions, recorded up to this resume's trigger, run
  // now too, all in the model's call order. Decisions recorded after the
  // trigger wait for the next resume, which applies them without asking.
  const settlements: Array<{ row: OpenSuffixPendingToolCall; trigger: OpenSuffixResumeTrigger }> = [
    ...(target ? [{ row: target, trigger: input.trigger }] : []),
    ...(await openSuffixSiblingDecisions({ ...input, rows })).map((sibling) => ({
      row: sibling.row,
      trigger: { type: "user.approvalDecision", payload: sibling.payload } as const,
    })),
  ].sort((left, right) => rows.indexOf(left.row) - rows.indexOf(right.row));
  for (const settlement of settlements) {
    const settled = await settleOpenSuffixTarget(
      settlement.trigger === input.trigger ? input : { ...input, trigger: settlement.trigger },
      settlement.row,
    );
    if (settled === "cancelled") return { action: "cancelled" };
  }
  const remaining = (
    await listTurnOpenSuffixToolCalls(input.db, input.workspaceId, input.sessionId, input.turnId)
  ).filter((row) => row.resultItem == null);
  if (remaining.length === 0 && !input.additionalApprovals?.length) {
    return { action: "continue" };
  }
  const requiresActionApprovals = [
    ...remainingPendingApprovalsFromSuffix(remaining),
    ...(input.additionalApprovalRequests ?? input.additionalApprovals ?? []),
  ];
  const pendingApprovals = [
    ...remainingRunStatePendingApprovalsFromSuffix(remaining),
    ...(input.additionalApprovals ?? []),
  ];
  const unrecordedInteractionCalls = await unrecordedInteractionCallsOf(input, remaining);
  const interactionInterventionRequests =
    unrecordedInteractionCalls.length > 0 && input.interactionRequests
      ? await input.interactionRequests.build(unrecordedInteractionCalls)
      : [];
  const settled = await input.settle({
    events: [
      ...(requiresActionApprovals.length > 0
        ? [
            {
              type: "session.requiresAction" as const,
              payload: { approvals: requiresActionApprovals.map(withPublicApprovalFields) },
            },
          ]
        : []),
      {
        type: "session.status.changed" as const,
        payload: { status: "requires_action" as const },
      },
    ],
    turnStatus: "requires_action",
    sessionStatus: "requires_action",
    activeTurnId: input.turnId,
    runState: {
      serializedRunState: OPEN_SUFFIX_RUN_STATE_BLOB,
      pendingApprovals,
      ...(interactionInterventionRequests.length > 0 ? { interactionInterventionRequests } : {}),
    },
  });
  if (settled && interactionInterventionRequests.length > 0) {
    await input.interactionRequests?.recorded?.(unrecordedInteractionCalls);
  }
  return settled ? { action: "requires_action" } : { action: "cancelled" };
}

async function unrecordedInteractionCallsOf(
  input: {
    db: Database;
    workspaceId: string;
    sessionId: string;
    turnId: string;
    interactionRequests?: OpenSuffixInteractionRequests;
  },
  remaining: readonly OpenSuffixPendingToolCall[],
): Promise<InteractionPauseCall[]> {
  if (!input.interactionRequests) return [];
  const interactionRows = remaining.filter(
    (row) => row.interruptionKind === "interaction_intervention",
  );
  if (interactionRows.length === 0) return [];
  const recorded = await listRecordedInteractionToolCallIds(input.db, {
    workspaceId: input.workspaceId,
    sessionId: input.sessionId,
    turnId: input.turnId,
    toolCallIds: interactionRows.map((row) => row.callId),
  });
  return interactionRows
    .filter((row) => !recorded.has(row.callId))
    .map((row) => interactionPauseCallFromItem(row.callId, row.callItem));
}

/**
 * Settle the call the person decided on: record its result and pair it in
 * history, or keep it open with its MCP server's next question.
 */
async function settleOpenSuffixTarget(
  input: Parameters<typeof settleOpenSuffixResumeIfNeeded>[0],
  target: OpenSuffixPendingToolCall,
): Promise<"settled" | "asked" | "open" | "cancelled"> {
  const truncationTokens = input.modelToolOutputTruncationTokens;
  let resultItem = target.resultItem;
  if (!resultItem) {
    const recordStart: RecordPausedCallStart = async () =>
      await startPausedToolCall(input.db, {
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        sessionId: input.sessionId,
        turnId: input.turnId,
        executionGeneration: input.executionGeneration,
        attemptId: input.attemptId,
        callId: target.callId,
      });
    // A call that an earlier attempt started is settled before its tool is
    // looked for: a tool missing now must not say that the call never ran.
    const earlier =
      target.startRecorded && decisionRunsTool(target, input.trigger)
        ? await recordStart()
        : undefined;
    if (earlier && !earlier.accepted) return "cancelled";
    const member =
      earlier && !earlier.started
        ? cutOffMemberResult(target)
        : await resultItemForOpenSuffixMember({
            agent: input.agent,
            row: target,
            trigger: input.trigger,
            humanInputResume: input.humanInputResume,
            recordStart,
          });
    if ("cancelled" in member) return "cancelled";
    if ("open" in member) return "open";
    if ("asked" in member) {
      const replaced = await replacePendingToolCallMcpInputRequest(input.db, {
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        sessionId: input.sessionId,
        turnId: input.turnId,
        executionGeneration: input.executionGeneration,
        attemptId: input.attemptId,
        callId: target.callId,
        mcpInputRequest: member.asked,
      });
      return replaced.accepted ? "asked" : "cancelled";
    }
    resultItem = member.resultItem;
    const recorded = await recordPendingSessionToolCallResult(input.db, {
      accountId: input.accountId,
      workspaceId: input.workspaceId,
      sessionId: input.sessionId,
      turnId: input.turnId,
      executionGeneration: input.executionGeneration,
      attemptId: input.attemptId,
      callId: target.callId,
      modelToolOutputTruncationTokens: truncationTokens,
      resultItem,
      eventOutput: member.eventOutput,
    });
    if (!recorded.accepted) {
      return "cancelled";
    }
    if (!recorded.recorded) {
      const latest = resolveOpenSuffixResumeTarget(
        await listTurnOpenSuffixToolCalls(
          input.db,
          input.workspaceId,
          input.sessionId,
          input.turnId,
        ),
        target.callId,
      );
      resultItem = latest?.resultItem ?? resultItem;
    } else if (input.publish) {
      await input.publish([
        {
          type: "agent.toolCall.output",
          payload: {
            id: target.callId,
            output: member.eventOutput,
            ...(member.recovery ? { recovery: member.recovery } : {}),
          },
        },
      ]);
    }
  }
  const history = await getActiveSessionHistoryItems(input.db, input.workspaceId, input.sessionId);
  if (
    !openSuffixPairPresentInHistory(
      history.map((row) => row.item),
      target.callId,
    )
  ) {
    const historyItems = openSuffixHistoryItems(target, resultItem, truncationTokens);
    if (historyItems.length === 0) {
      throw new Error(`Open suffix resume for ${target.callId} produced no paired history`);
    }
    const nextPosition = await nextSessionHistoryPosition(
      input.db,
      input.workspaceId,
      input.sessionId,
    );
    const appended = await appendSessionHistoryItems(input.db, {
      accountId: input.accountId,
      workspaceId: input.workspaceId,
      sessionId: input.sessionId,
      turnId: input.turnId,
      expectedExecutionGeneration: input.executionGeneration,
      expectedAttemptId: input.attemptId,
      modelToolOutputTruncationTokens: truncationTokens,
      items: historyItems.map((item, offset) => ({
        position: nextPosition + offset,
        item,
      })),
    });
    if (!appended) {
      return "cancelled";
    }
  }
  return "settled";
}

export function interruptionCallIdsFromPause(input: {
  humanInputRequests: Array<{ toolCallId: string }>;
  interactionInterventionRequests: Array<{ toolCallId: string }>;
  pendingApprovals: unknown[];
}): string[] {
  const ids = new Set<string>();
  for (const request of input.humanInputRequests) {
    ids.add(request.toolCallId);
  }
  for (const request of input.interactionInterventionRequests) {
    ids.add(request.toolCallId);
  }
  for (const approval of input.pendingApprovals) {
    const id = approvalIdentifier(approval);
    if (id) {
      ids.add(id);
    }
  }
  return [...ids];
}
