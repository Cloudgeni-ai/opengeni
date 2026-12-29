import {
  type ChildRequiresActionRespondedByKind,
  ClaudeProviderAccountAuthoritySnapshotV1,
  type HumanInputAnswer,
  type HumanInputQuestion,
  type HumanInputResponse,
  SECRET_USE_APPROVAL_DECISIONS,
  type SecretReference,
  type SecretUseApprovalDecision,
  type SessionEvent,
  type SessionHumanInputRequest,
  SubmitHumanInputResponseRequest,
  XaiProviderAccountAuthoritySnapshotV1,
  parseSecretReference,
  secretUseApprovalDecisionSummary,
  secretUseApprovalIdFromQuestionId,
} from "@opengeni/contracts";
import { and, desc, eq, gt, inArray, sql } from "drizzle-orm";
import * as schema from "../schema";
import { UUID_PATTERN } from "../column-values";
import {
  type Database,
  withSessionActivityRlsContext,
  withWorkspaceRls,
  withWorkspaceSessionActivityRls,
} from "../database";
import {
  type PreparedSecretAnswer,
  type SavedSecretAnswer,
  applyPreparedSecretAnswersInTransaction,
} from "../human-input-secret-answers";
import { turnHuman } from "../inbox-execution-context";
import { withLosslessContentWriteVersion } from "../lossless-json";
import { parseAcceptedMcpAccountBindings } from "../mcp-account-bindings";
import {
  type SecretUseApprovalRow,
  decideSecretUseApprovalTx,
  secretUseApprovalView,
  secretUseApprovalsForSessionTx,
} from "../secret-use-approvals";
import { SessionControlInvariantError } from "../session-control/errors";
import { lockSessionEventWriteRows } from "../session-control/write-lock";
import {
  mirrorSessionRealtimeContextInTransaction,
  renderRealtimeHumanInputResponseContext,
} from "../session-realtime-mirror";
import { parsedPersonalConnectionDelegations } from "../session-turn-mapping";
import { lockSkillPublication } from "../skill-publication";
import { confirmSkillHumanResponse } from "../skills";
import { markTurnLimitedInTransaction } from "../turn-initiator";
import type { VaultDbContext } from "../vaults";
import {
  childRequiresActionRespondedByKindFor,
  enqueueChildRequiresActionResolvedOutboxTx,
  sessionIdsWithParentTx,
} from "./child-outbox";
import { mapEvent } from "./event-rows";
import {
  type UpdateSessionMcpServerCredentialsInput,
  applySessionResponseMcpCredentialUpdatesInTransaction,
} from "./mcp-servers";
import { addSessionSystemUpdateWithSourceMutation } from "./system-updates";
import { enqueueSessionWorkflowWakeInTransaction } from "./workflow-wakes";

export class HumanInputResponseValidationError extends Error {
  readonly name = "HumanInputResponseValidationError";

  constructor(
    readonly code: "INVALID_RESPONSE" | "SKIP_NOT_ALLOWED" | "HUMAN_AUTH_REQUIRED",
    message: string,
  ) {
    super(message);
  }
}

function mapSessionHumanInputRequest(
  row: typeof schema.sessionHumanInputRequests.$inferSelect,
): SessionHumanInputRequest {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    sessionId: row.sessionId,
    turnId: row.turnId,
    turnGeneration: row.turnGeneration,
    creationAttemptId: row.creationAttemptId,
    toolCallId: row.toolCallId,
    origin: row.origin === "secret_use_approval" ? "secret_use_approval" : "tool_call",
    status: row.status as SessionHumanInputRequest["status"],
    questions: row.questions,
    allowSkip: row.allowSkip,
    response: row.response ?? null,
    respondedBy: row.respondedBy ?? null,
    respondedAt: row.respondedAt?.toISOString() ?? null,
    expiresAt: row.expiresAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export async function getSessionHumanInputRequest(
  db: Database,
  workspaceId: string,
  sessionId: string,
  requestId: string,
): Promise<SessionHumanInputRequest | null> {
  return await withWorkspaceRls(db, workspaceId, async (scopedDb) => {
    const [row] = await scopedDb
      .select()
      .from(schema.sessionHumanInputRequests)
      .where(
        and(
          eq(schema.sessionHumanInputRequests.workspaceId, workspaceId),
          eq(schema.sessionHumanInputRequests.sessionId, sessionId),
          eq(schema.sessionHumanInputRequests.id, requestId),
        ),
      )
      .limit(1);
    return row ? mapSessionHumanInputRequest(row) : null;
  });
}

type AnswerSave = {
  accountId: string;
  workspaceId: string;
  sessionId: string;
  requestId: string;
  /** Names this save, so that only its owner renews or ends it. */
  saveId: string;
};

/**
 * Starts or renews the one save of an answer in a connected vault that may run
 * for a pending question. False while another one runs, or when the question is
 * settled. A save whose process stopped counts for two minutes.
 */
export async function startHumanInputAnswerSave(db: Database, input: AnswerSave): Promise<boolean> {
  const request = schema.sessionHumanInputRequests;
  return await withSessionActivityRlsContext(db, input, async (scopedDb) => {
    const rows = await scopedDb
      .update(request)
      .set({
        savingAnswerId: input.saveId,
        savingAnswerUntil: sql`clock_timestamp() + interval '2 minutes'`,
      })
      .where(
        and(
          eq(request.workspaceId, input.workspaceId),
          eq(request.sessionId, input.sessionId),
          eq(request.id, input.requestId),
          eq(request.status, "pending"),
          sql`(${request.savingAnswerId} = ${input.saveId}::uuid
            or ${request.savingAnswerUntil} is null
            or ${request.savingAnswerUntil} <= clock_timestamp())`,
        ),
      )
      .returning({ id: request.id });
    return rows.length === 1;
  });
}

export async function endHumanInputAnswerSave(db: Database, input: AnswerSave): Promise<void> {
  const request = schema.sessionHumanInputRequests;
  await withSessionActivityRlsContext(db, input, async (scopedDb) => {
    await scopedDb
      .update(request)
      .set({ savingAnswerId: null, savingAnswerUntil: null })
      .where(
        and(
          eq(request.workspaceId, input.workspaceId),
          eq(request.id, input.requestId),
          eq(request.savingAnswerId, input.saveId),
        ),
      );
  });
}

export async function listSessionHumanInputRequests(
  db: Database,
  workspaceId: string,
  sessionId: string,
  options: { status?: SessionHumanInputRequest["status"]; limit?: number } = {},
): Promise<SessionHumanInputRequest[]> {
  const limit = Math.min(100, Math.max(1, Math.floor(options.limit ?? 50)));
  return await withWorkspaceRls(db, workspaceId, async (scopedDb) => {
    const actionablePendingIds =
      options.status === "pending"
        ? await scopedDb.execute<{ id: string }>(sql`
            select actionable.id from (
            select request_row.id, request_row.created_at
            from session_human_input_requests request_row
            join sessions session_row
              on session_row.workspace_id = request_row.workspace_id
             and session_row.id = request_row.session_id
            join session_turns turn_row
              on turn_row.workspace_id = request_row.workspace_id
             and turn_row.session_id = request_row.session_id
             and turn_row.id = request_row.turn_id
            join session_events trigger_row
              on trigger_row.workspace_id = turn_row.workspace_id
             and trigger_row.session_id = turn_row.session_id
             and trigger_row.id = turn_row.trigger_event_id
            where request_row.workspace_id = ${workspaceId}
              and request_row.session_id = ${sessionId}
              and request_row.status = 'pending'
              and request_row.origin = 'tool_call'
              and (request_row.expires_at is null or request_row.expires_at > now())
              and session_row.status = 'requires_action'
              and session_row.active_turn_id = request_row.turn_id
              and turn_row.status = 'requires_action'
              and turn_row.execution_generation = request_row.turn_generation
              and not exists (
                select 1
                from session_events accepted_row
                where accepted_row.workspace_id = request_row.workspace_id
                  and accepted_row.session_id = request_row.session_id
                  and accepted_row.turn_id = request_row.turn_id
                  and accepted_row.turn_generation = request_row.turn_generation
                  and accepted_row.type in ('user.approvalDecision', 'user.humanInputResponse')
                  and accepted_row.sequence > trigger_row.sequence
              )
            union all
            -- Opengeni's own approval cards wait on no turn: pending is actionable.
            select request_row.id, request_row.created_at
            from session_human_input_requests request_row
            where request_row.workspace_id = ${workspaceId}
              and request_row.session_id = ${sessionId}
              and request_row.status = 'pending'
              and request_row.origin = 'secret_use_approval'
            ) actionable
            order by actionable.created_at desc, actionable.id desc
            limit ${limit}
          `)
        : null;
    if (actionablePendingIds !== null && actionablePendingIds.length === 0) return [];
    const predicates = [
      eq(schema.sessionHumanInputRequests.workspaceId, workspaceId),
      eq(schema.sessionHumanInputRequests.sessionId, sessionId),
    ];
    if (options.status) {
      predicates.push(eq(schema.sessionHumanInputRequests.status, options.status));
    }
    if (actionablePendingIds !== null) {
      predicates.push(
        inArray(
          schema.sessionHumanInputRequests.id,
          actionablePendingIds.map((row: { id: string }) => row.id),
        ),
      );
    }
    const rows = await scopedDb
      .select()
      .from(schema.sessionHumanInputRequests)
      .where(and(...predicates))
      .orderBy(
        desc(schema.sessionHumanInputRequests.createdAt),
        desc(schema.sessionHumanInputRequests.id),
      )
      .limit(limit);
    return rows.map(mapSessionHumanInputRequest);
  });
}

function validateAnsweredHumanInput(
  questions: HumanInputQuestion[],
  submittedAnswers: HumanInputAnswer[],
  secretAnswerQuestionIds: ReadonlySet<string> = new Set(),
): HumanInputAnswer[] {
  const questionsById = new Map(questions.map((question) => [question.id, question]));
  for (const questionId of secretAnswerQuestionIds) {
    if (questionsById.get(questionId)?.kind !== "secret") {
      throw new HumanInputResponseValidationError(
        "INVALID_RESPONSE",
        `A secret answer was sent for ${questionId}, which is not a secret question`,
      );
    }
  }
  // `secret` on an answer is server-written (the saved reference); a client
  // never supplies it. A secret answered by value may omit its answer entry.
  const answers = submittedAnswers.map(({ secret: _serverOwned, ...answer }) => answer);
  for (const questionId of secretAnswerQuestionIds) {
    if (!answers.some((answer) => answer.questionId === questionId)) {
      answers.push({ questionId, values: [] });
    }
  }
  const answersById = new Map<string, HumanInputAnswer>();
  for (const answer of answers) {
    if (!questionsById.has(answer.questionId)) {
      throw new HumanInputResponseValidationError(
        "INVALID_RESPONSE",
        `Unknown human-input question: ${answer.questionId}`,
      );
    }
    if (answersById.has(answer.questionId)) {
      throw new HumanInputResponseValidationError(
        "INVALID_RESPONSE",
        `Duplicate human-input answer: ${answer.questionId}`,
      );
    }
    answersById.set(answer.questionId, answer);
  }
  for (const question of questions) {
    const answer = answersById.get(question.id);
    const values = answer?.values ?? [];
    const other = answer?.other?.trim() ?? "";
    const answeredByValue = secretAnswerQuestionIds.has(question.id);
    const suppliedCount = values.length + (other ? 1 : 0) + (answeredByValue ? 1 : 0);
    if (question.required && suppliedCount === 0) {
      throw new HumanInputResponseValidationError(
        "INVALID_RESPONSE",
        `Question ${question.id} requires an answer`,
      );
    }
    if (!answer) continue;
    if (new Set(values).size !== values.length) {
      throw new HumanInputResponseValidationError(
        "INVALID_RESPONSE",
        `Question ${question.id} contains duplicate values`,
      );
    }
    if (question.kind === "secret") {
      validateSecretHumanInputAnswer(question.id, values, other, answeredByValue);
      continue;
    }
    if (question.kind === "text") {
      if (values.length > 1 || other) {
        throw new HumanInputResponseValidationError(
          "INVALID_RESPONSE",
          `Text question ${question.id} accepts one value`,
        );
      }
      // Text answers have no agent-chosen char bounds — only the platform
      // string cap on HumanInputAnswer.values. Ignore legacy minLength/maxLength
      // still present on older persisted question JSON.
      continue;
    }
    const optionIds = new Set(question.options.map((option) => option.id));
    if (values.some((value) => !optionIds.has(value))) {
      throw new HumanInputResponseValidationError(
        "INVALID_RESPONSE",
        `Question ${question.id} contains an unknown option`,
      );
    }
    if (question.kind === "single_select" && suppliedCount > 1) {
      throw new HumanInputResponseValidationError(
        "INVALID_RESPONSE",
        `Single-select question ${question.id} accepts one selection`,
      );
    }
    if (question.kind === "multi_select") {
      const minSelections = question.validation?.minSelections;
      const maxSelections = question.validation?.maxSelections;
      if (minSelections != null && suppliedCount < minSelections) {
        throw new HumanInputResponseValidationError(
          "INVALID_RESPONSE",
          `Question ${question.id} has too few selections`,
        );
      }
      if (maxSelections != null && suppliedCount > maxSelections) {
        throw new HumanInputResponseValidationError(
          "INVALID_RESPONSE",
          `Question ${question.id} has too many selections`,
        );
      }
    }
  }
  return answers;
}

/**
 * A secret question is answered either by a value the API already moved into
 * `secretAnswers` (values stay empty here) or, for agents and API callers
 * relaying an existing secret, by exactly one secret reference (AC-7).
 */
function validateSecretHumanInputAnswer(
  questionId: string,
  values: string[],
  other: string,
  answeredByValue: boolean,
): void {
  if (other) {
    throw new HumanInputResponseValidationError(
      "INVALID_RESPONSE",
      `Secret question ${questionId} does not take free text`,
    );
  }
  if (answeredByValue) {
    if (values.length > 0) {
      throw new HumanInputResponseValidationError(
        "INVALID_RESPONSE",
        `Secret question ${questionId} was answered twice`,
      );
    }
    return;
  }
  if (values.length === 0) return;
  let reference: SecretReference | null = null;
  if (values.length === 1) {
    try {
      reference = parseSecretReference(values[0]!.trim());
    } catch {
      reference = null;
    }
  }
  if (!reference || reference.kind !== "secret") {
    throw new HumanInputResponseValidationError(
      "INVALID_RESPONSE",
      `Secret question ${questionId} accepts a secret value through secretAnswers or one {{secret:...}} reference, never a plain value`,
    );
  }
}

/**
 * "Let the agent decide" may settle an agent's own question, but never a
 * secret question, a Skill review or a secret-use approval card: those stay
 * with the person.
 */
export function humanInputAgentMayDecide(
  request: Pick<SessionHumanInputRequest, "questions"> &
    Partial<Pick<SessionHumanInputRequest, "origin">>,
): boolean {
  if ((request.origin ?? "tool_call") !== "tool_call") return false;
  return request.questions.every(
    (question) =>
      question.kind !== "secret" &&
      question.secret == null &&
      question.skillReview == null &&
      secretUseApprovalIdFromQuestionId(question.id) === null,
  );
}

export function validateHumanInputResponse(
  request: Pick<SessionHumanInputRequest, "questions" | "allowSkip"> &
    Partial<Pick<SessionHumanInputRequest, "origin">>,
  rawResponse: unknown,
  secretAnswerQuestionIds: ReadonlySet<string> = new Set(),
): HumanInputResponse {
  const response = SubmitHumanInputResponseRequest.parse(rawResponse);
  if (response.outcome === "answered" && response.secretAnswers?.length) {
    // Values travel only through the caller's prepared, encrypted answers.
    throw new HumanInputResponseValidationError(
      "INVALID_RESPONSE",
      "secretAnswers must be submitted separately from the stored response",
    );
  }
  if (response.outcome === "skipped") {
    if (response.agentDecides) {
      if (!humanInputAgentMayDecide(request)) {
        throw new HumanInputResponseValidationError(
          "SKIP_NOT_ALLOWED",
          "Only the person can answer this request",
        );
      }
      return { outcome: "skipped", agentDecides: true };
    }
    if (!request.allowSkip) {
      throw new HumanInputResponseValidationError(
        "SKIP_NOT_ALLOWED",
        "This human-input request cannot be skipped",
      );
    }
    return response;
  }
  return {
    outcome: "answered",
    answers: validateAnsweredHumanInput(
      request.questions,
      response.answers,
      secretAnswerQuestionIds,
    ),
  };
}

export type AcceptSessionHumanInputResponseResult =
  | {
      action: "accepted";
      request: SessionHumanInputRequest;
      event: SessionEvent;
      events: SessionEvent[];
      /** Null when no wake was needed (an approval card answered while its chat is busy). */
      workflowWakeRevision: number | null;
    }
  | {
      action: "completed";
      request: SessionHumanInputRequest;
      event: SessionEvent;
      events: SessionEvent[];
      workflowWakeRevision: number | null;
      /**
       * `same_submission`: this exact submission (its clientEventId) already
       * committed and is replayed. `earlier_response`: another response, an
       * expiry or a cancellation settled the request first; this submission
       * was not used.
       */
      settledBy: "same_submission" | "earlier_response";
    }
  | {
      action: "conflict";
      request: SessionHumanInputRequest;
      events: SessionEvent[];
      workflowWakeRevision: number | null;
    }
  | { action: "not_found" };

/**
 * One requires-action boundary admits one question answer: only the trigger
 * carries an answer into the resume. Approval decisions never block it; the
 * peek resumes from the answer first, and that resume applies every approval
 * decision of the pause recorded before it.
 */
async function hasAcceptedRequiresActionAdvance(
  tx: Database,
  input: {
    workspaceId: string;
    sessionId: string;
    turnId: string;
    turnGeneration: number;
    triggerEventId: string;
  },
): Promise<boolean> {
  const [trigger] = await tx
    .select({ sequence: schema.sessionEvents.sequence })
    .from(schema.sessionEvents)
    .where(
      and(
        eq(schema.sessionEvents.workspaceId, input.workspaceId),
        eq(schema.sessionEvents.sessionId, input.sessionId),
        eq(schema.sessionEvents.id, input.triggerEventId),
      ),
    )
    .limit(1);
  if (!trigger) throw new Error(`Turn trigger not found: ${input.triggerEventId}`);
  const [accepted] = await tx
    .select({ id: schema.sessionEvents.id })
    .from(schema.sessionEvents)
    .where(
      and(
        eq(schema.sessionEvents.workspaceId, input.workspaceId),
        eq(schema.sessionEvents.sessionId, input.sessionId),
        eq(schema.sessionEvents.turnId, input.turnId),
        eq(schema.sessionEvents.turnGeneration, input.turnGeneration),
        eq(schema.sessionEvents.type, "user.humanInputResponse"),
        gt(schema.sessionEvents.sequence, trigger.sequence),
      ),
    )
    .limit(1);
  return accepted !== undefined;
}

async function humanInputResponseEventForRequest(
  tx: Database,
  input: {
    workspaceId: string;
    sessionId: string;
    requestId: string;
  },
): Promise<SessionEvent | null> {
  const [event] = await tx
    .select()
    .from(schema.sessionEvents)
    .where(
      and(
        eq(schema.sessionEvents.workspaceId, input.workspaceId),
        eq(schema.sessionEvents.sessionId, input.sessionId),
        eq(schema.sessionEvents.type, "user.humanInputResponse"),
        sql`${schema.sessionEvents.payload} ->> 'requestId' = ${input.requestId}`,
      ),
    )
    .orderBy(desc(schema.sessionEvents.sequence))
    .limit(1);
  return event ? mapEvent(event) : null;
}

type AcceptSessionHumanInputResponseInput = Parameters<typeof acceptSessionHumanInputResponse>[1];

async function humanInputRequestIsSecretUseApprovalCard(
  db: Database,
  input: Pick<AcceptSessionHumanInputResponseInput, "workspaceId" | "sessionId" | "requestId">,
): Promise<boolean> {
  if (!UUID_PATTERN.test(input.requestId)) return false;
  return await withWorkspaceRls(db, input.workspaceId, async (scopedDb) => {
    const [row] = await scopedDb
      .select({ origin: schema.sessionHumanInputRequests.origin })
      .from(schema.sessionHumanInputRequests)
      .where(
        and(
          eq(schema.sessionHumanInputRequests.workspaceId, input.workspaceId),
          eq(schema.sessionHumanInputRequests.sessionId, input.sessionId),
          eq(schema.sessionHumanInputRequests.id, input.requestId),
        ),
      )
      .limit(1);
    return row?.origin === "secret_use_approval";
  });
}

/** Unwinds the answer transaction when another answer settled the card first. */
class SecretUseApprovalCardSettledError extends Error {
  constructor() {
    super("The approval card was already answered");
  }
}

/**
 * Answer one of Opengeni's own secret approval cards. Only the person the
 * blocked run acted for, signed in to Opengeni themselves, may answer, with
 * one of the card's choices. In one transaction the card is answered, the
 * request becomes a grant (or a denial), and the agent gets a
 * `secret_use_approval_decided` input that wakes an idle chat. The turn that
 * was blocked is never resumed: nothing ran, so the agent retries the call.
 */
/** The session's current receiving context turn, when it has one. */
async function sessionExecutionContextTurnTx(
  tx: Database,
  input: { workspaceId: string; sessionId: string },
) {
  const [session] = await tx
    .select({ executionContextTurnId: schema.sessions.executionContextTurnId })
    .from(schema.sessions)
    .where(
      and(
        eq(schema.sessions.workspaceId, input.workspaceId),
        eq(schema.sessions.id, input.sessionId),
      ),
    )
    .limit(1);
  if (!session?.executionContextTurnId) return null;
  const [context] = await tx
    .select()
    .from(schema.sessionTurns)
    .where(
      and(
        eq(schema.sessionTurns.workspaceId, input.workspaceId),
        eq(schema.sessionTurns.sessionId, input.sessionId),
        eq(schema.sessionTurns.id, session.executionContextTurnId),
      ),
    )
    .limit(1);
  return context ?? null;
}

async function acceptSecretUseApprovalCardResponse(
  db: Database,
  input: AcceptSessionHumanInputResponseInput,
): Promise<AcceptSessionHumanInputResponseResult> {
  const loaded = await withWorkspaceRls(db, input.workspaceId, async (scopedDb) => {
    const [request] = await scopedDb
      .select()
      .from(schema.sessionHumanInputRequests)
      .where(
        and(
          eq(schema.sessionHumanInputRequests.workspaceId, input.workspaceId),
          eq(schema.sessionHumanInputRequests.sessionId, input.sessionId),
          eq(schema.sessionHumanInputRequests.id, input.requestId),
        ),
      )
      .limit(1);
    if (!request) return null;
    const approvalId = secretUseApprovalIdFromQuestionId(request.toolCallId);
    const approvals = approvalId
      ? await secretUseApprovalsForSessionTx(scopedDb, {
          workspaceId: input.workspaceId,
          sessionId: input.sessionId,
          ids: [approvalId],
        })
      : new Map<string, SecretUseApprovalRow>();
    const sameSubmission = input.clientEventId
      ? (
          await scopedDb
            .select()
            .from(schema.sessionEvents)
            .where(
              and(
                eq(schema.sessionEvents.workspaceId, input.workspaceId),
                eq(schema.sessionEvents.sessionId, input.sessionId),
                eq(schema.sessionEvents.clientEventId, input.clientEventId),
              ),
            )
            .limit(1)
        )[0]
      : undefined;
    const answer =
      request.status === "pending"
        ? null
        : await humanInputResponseEventForRequest(scopedDb, {
            workspaceId: input.workspaceId,
            sessionId: input.sessionId,
            requestId: request.id,
          });
    return {
      request,
      approval: approvalId ? (approvals.get(approvalId) ?? null) : null,
      sameSubmission,
      answer,
      context:
        request.status === "pending" ? await sessionExecutionContextTurnTx(scopedDb, input) : null,
    };
  });
  if (!loaded) return { action: "not_found" };
  const { request, approval } = loaded;
  const settled = async (): Promise<AcceptSessionHumanInputResponseResult> => {
    const current = await withWorkspaceRls(db, input.workspaceId, async (scopedDb) => {
      const [row] = await scopedDb
        .select()
        .from(schema.sessionHumanInputRequests)
        .where(
          and(
            eq(schema.sessionHumanInputRequests.workspaceId, input.workspaceId),
            eq(schema.sessionHumanInputRequests.sessionId, input.sessionId),
            eq(schema.sessionHumanInputRequests.id, input.requestId),
          ),
        )
        .limit(1);
      const event = row
        ? await humanInputResponseEventForRequest(scopedDb, {
            workspaceId: input.workspaceId,
            sessionId: input.sessionId,
            requestId: row.id,
          })
        : null;
      return row ? { row, event } : null;
    });
    if (!current) return { action: "not_found" };
    const mapped = mapSessionHumanInputRequest(current.row);
    if (!current.event) {
      return { action: "conflict", request: mapped, events: [], workflowWakeRevision: null };
    }
    return {
      action: "completed",
      request: mapped,
      event: current.event,
      events: [],
      workflowWakeRevision: null,
      settledBy:
        input.clientEventId && current.event.clientEventId === input.clientEventId
          ? "same_submission"
          : "earlier_response",
    };
  };
  if (loaded.sameSubmission) {
    if (
      loaded.sameSubmission.type !== "user.humanInputResponse" ||
      (loaded.sameSubmission.payload as { requestId?: unknown }).requestId !== request.id
    ) {
      throw new Error("clientEventId belongs to a different session operation");
    }
    return await settled();
  }
  if (request.status !== "pending") return await settled();
  const mappedRequest = mapSessionHumanInputRequest(request);
  // The card has no deadline, so there is nothing to expire.
  if (input.expireOnly) {
    return { action: "conflict", request: mappedRequest, events: [], workflowWakeRevision: null };
  }
  if ((input.secretAnswers?.length ?? 0) > 0) {
    throw new HumanInputResponseValidationError(
      "INVALID_RESPONSE",
      "An approval card takes no secret answers.",
    );
  }
  const response = validateHumanInputResponse(mappedRequest, input.response);
  const question = request.questions[0];
  const answer =
    response.outcome === "answered" && question
      ? response.answers.find((candidate) => candidate.questionId === question.id)
      : undefined;
  const decision = answer?.values[0];
  if (
    !answer ||
    answer.values.length !== 1 ||
    Boolean(answer.other?.trim()) ||
    !(SECRET_USE_APPROVAL_DECISIONS as readonly string[]).includes(decision ?? "")
  ) {
    throw new HumanInputResponseValidationError(
      "INVALID_RESPONSE",
      "Choose one of the card's options to allow or deny this secret.",
    );
  }
  const responderKind = childRequiresActionRespondedByKindFor(
    input.respondedBy,
    input.respondedByKind,
  );
  if (
    responderKind !== "human" ||
    input.personSignedIn !== true ||
    !approval ||
    input.respondedBy !== approval.approverSubjectId
  ) {
    throw new HumanInputResponseValidationError(
      "HUMAN_AUTH_REQUIRED",
      "Only the person this agent works for can allow it to use this secret, signed in to Opengeni themselves.",
    );
  }
  const chosen = decision as SecretUseApprovalDecision;
  const view = secretUseApprovalView(approval);
  // The answer stands in for the person's own "go ahead": like a goal
  // continuation it runs in their receiving context, so the agent resumes
  // with their vaults and accounts. Someone else's context gives it no
  // authority, and the claim re-checks the context it finds then.
  const context = loaded.context;
  const receivingAuthority = (() => {
    if (!context || turnHuman(context) !== approval.approverSubjectId) {
      return {};
    }
    const human = approval.approverSubjectId;
    const personalConnectionDelegations = parsedPersonalConnectionDelegations(
      context.personalConnectionDelegations,
      `session_turns:${input.workspaceId}:${input.sessionId}:${context.id}`,
    );
    const xaiProviderAccountAuthoritySnapshot = XaiProviderAccountAuthoritySnapshotV1.parse(
      context.xaiProviderAccountAuthoritySnapshot,
    );
    const claudeProviderAccountAuthoritySnapshot = ClaudeProviderAccountAuthoritySnapshotV1.parse(
      context.claudeProviderAccountAuthoritySnapshot,
    );
    return {
      lineage: {
        causalTurnId: context.id,
        ...(personalConnectionDelegations.length > 0
          ? { connectionAuthoritySubjectId: human }
          : {}),
        ...(xaiProviderAccountAuthoritySnapshot.scope === "user"
          ? { xaiAuthoritySubjectId: human }
          : {}),
        ...(claudeProviderAccountAuthoritySnapshot.scope === "user"
          ? { claudeAuthoritySubjectId: human }
          : {}),
      },
      personalConnectionDelegations,
      mcpAccountBindings: parseAcceptedMcpAccountBindings(context.mcpAccountBindings),
      xaiProviderAccountAuthoritySnapshot,
      claudeProviderAccountAuthoritySnapshot,
    };
  })();
  const answered: { event?: SessionEvent; request?: SessionHumanInputRequest } = {};
  try {
    const result = await withWorkspaceSessionActivityRls(db, input.workspaceId, (scopedDb) =>
      addSessionSystemUpdateWithSourceMutation(
        scopedDb,
        {
          accountId: input.accountId,
          workspaceId: input.workspaceId,
          sessionId: input.sessionId,
          kind: "secret_use_approval_decided",
          classification: chosen === "deny" ? "info" : "action_required",
          sourceId: approval.id,
          dedupeKey: `secret-use-approval-decided:${approval.id}`,
          summary: secretUseApprovalDecisionSummary(view, chosen),
          payload: {
            type: "secret_use_approval_decided",
            approvalId: approval.id,
            requestId: request.id,
            decision: chosen,
            secrets: view.targets
              .slice(0, 20)
              .map((target) =>
                (target.fieldName
                  ? `${target.itemName} › ${target.fieldName}`
                  : target.itemName
                ).slice(0, 512),
              ),
            surface: view.surface.slice(0, 64),
            toolName: view.toolName.slice(0, 200),
            destination: view.destination?.slice(0, 500) ?? null,
          },
          ...receivingAuthority,
        },
        async () => undefined,
        {
          prepareSource: async (tx, sessionId) => {
            const locks = await lockSessionEventWriteRows(tx, {
              workspaceId: input.workspaceId,
              controlLock: "share",
              sessionIds: [sessionId],
            });
            const session = locks.sessions[0];
            if (!session) throw new Error("Failed to answer the approval card");
            const [locked] = await tx
              .select()
              .from(schema.sessionHumanInputRequests)
              .where(
                and(
                  eq(schema.sessionHumanInputRequests.workspaceId, input.workspaceId),
                  eq(schema.sessionHumanInputRequests.sessionId, sessionId),
                  eq(schema.sessionHumanInputRequests.id, request.id),
                ),
              )
              .for("update")
              .limit(1);
            if (locked?.status !== "pending") throw new SecretUseApprovalCardSettledError();
            const now = new Date();
            const decided = await decideSecretUseApprovalTx(tx, {
              workspaceId: input.workspaceId,
              sessionId,
              approvalId: approval.id,
              decision: chosen,
              subjectId: input.respondedBy,
              now,
            });
            if (!decided) throw new SecretUseApprovalCardSettledError();
            const [updated] = await tx
              .update(schema.sessionHumanInputRequests)
              .set({
                status: "answered",
                response,
                respondedBy: input.respondedBy,
                respondedAt: now,
                updatedAt: now,
              })
              .where(eq(schema.sessionHumanInputRequests.id, request.id))
              .returning();
            if (!updated) throw new Error("Failed to answer the approval card");
            // Turnless: the card belongs to no waiting turn, and the answer
            // must not read as a resume of the turn that was blocked.
            const [event] = await tx
              .insert(schema.sessionEvents)
              .values(
                withLosslessContentWriteVersion(
                  {
                    accountId: session.accountId,
                    workspaceId: input.workspaceId,
                    sessionId,
                    sequence: session.lastSequence + 1,
                    type: "user.humanInputResponse",
                    payload: { requestId: request.id, response, respondedByKind: responderKind },
                    clientEventId: input.clientEventId ?? null,
                    occurredAt: now,
                  },
                  "payload",
                  "payloadCodecVersion",
                ),
              )
              .returning();
            if (!event) throw new Error("Failed to append the approval card's answer");
            answered.event = mapEvent(event);
            answered.request = mapSessionHumanInputRequest(updated);
            return { events: [answered.event] };
          },
        },
      ),
    );
    if (!("update" in result) || !answered.event || !answered.request) {
      // An archived or cancelled chat takes no more work.
      return {
        action: "conflict",
        request: mappedRequest,
        events: [],
        workflowWakeRevision: null,
      };
    }
    return {
      action: "accepted",
      request: answered.request,
      event: answered.event,
      events: result.events,
      workflowWakeRevision: result.workflowWakeRevision,
    };
  } catch (error) {
    if (error instanceof SecretUseApprovalCardSettledError) return await settled();
    throw error;
  }
}

/**
 * First-writer-wins settlement for one structured input boundary. Session +
 * logical turn + current freeze generation are locked with the row; the
 * creation attempt is provenance and is intentionally not the resume owner.
 * A committed response replays its original event without another event or
 * workflow wake. Historical cancelled rows missing that canonical event are
 * repaired exactly once under the same locks, but never wake terminal work.
 */
export async function acceptSessionHumanInputResponse(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    sessionId: string;
    requestId: string;
    response: unknown;
    respondedBy: string;
    /** API-owned sign-in proof for Skill review and existing native secret answers. */
    canonicalHumanSession?: boolean;
    /** API-owned proof for saving a secret answer to Only me. Not a proof for any other card. */
    privateSecretAnswerAuthorized?: boolean;
    /**
     * API-owned: the response comes from the person's own Opengeni sign-in
     * (browser, desktop or phone app), not an agent, personal key or
     * integration acting as them. Secret approval cards require it.
     */
    personSignedIn?: boolean;
    /** Bounded responder kind for the parent's resolution notice; derived from `respondedBy` when omitted. */
    respondedByKind?: ChildRequiresActionRespondedByKind;
    /** The answer was sent with a limited credential, so the rest of the turn keeps its limit. */
    limitedCredential?: boolean;
    clientEventId?: string | null;
    expireOnly?: boolean;
    /** Validated/encrypted by the API; never copied into the response event. */
    mcpCredentialUpdates?: UpdateSessionMcpServerCredentialsInput[];
    /**
     * Secret ask-card answers, already generated and encrypted by the caller.
     * They are written to vaults in this transaction, except those already
     * saved in the person's chosen vault; the stored response and event carry
     * only the resulting references.
     */
    secretAnswers?: readonly (PreparedSecretAnswer | SavedSecretAnswer)[];
    /** Whose authority writes `secretAnswers` (the responding person or attempt). */
    secretWriteContext?: VaultDbContext;
  },
): Promise<AcceptSessionHumanInputResponseResult> {
  // Opengeni's own secret approval cards wait on no turn; their answer is a
  // grant plus a machine input for the agent. `origin` never changes.
  if (await humanInputRequestIsSecretUseApprovalCard(db, input)) {
    return await acceptSecretUseApprovalCardResponse(db, input);
  }
  const secretAnswers = input.expireOnly ? [] : (input.secretAnswers ?? []);
  const secretAnswerQuestionIds = new Set(secretAnswers.map((answer) => answer.questionId));
  if (secretAnswerQuestionIds.size !== secretAnswers.length) {
    throw new HumanInputResponseValidationError(
      "INVALID_RESPONSE",
      "Each secret question takes one secret answer",
    );
  }
  return await withSessionActivityRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) =>
      await scopedDb.transaction(async (tx) => {
        // Skill activation shares the response transaction. Acquire its canonical
        // organization/workspace/publication prefix before any session row lock.
        // Questions are immutable after request creation; recheck below anyway.
        const [requestPreview] = await tx
          .select({ questions: schema.sessionHumanInputRequests.questions })
          .from(schema.sessionHumanInputRequests)
          .where(
            and(
              eq(schema.sessionHumanInputRequests.workspaceId, input.workspaceId),
              eq(schema.sessionHumanInputRequests.sessionId, input.sessionId),
              eq(schema.sessionHumanInputRequests.id, input.requestId),
            ),
          )
          .limit(1);
        const skillScopeLocked =
          requestPreview?.questions.some((question) => question.skillReview != null) ?? false;
        if (skillScopeLocked) {
          await tx.execute(
            sql`SELECT pg_advisory_xact_lock(hashtextextended(${`organization-membership:${input.accountId}`}, 0))`,
          );
          await tx.execute(
            sql`SELECT id FROM workspaces WHERE id=${input.workspaceId}::uuid AND account_id=${input.accountId}::uuid FOR KEY SHARE`,
          );
          await lockSkillPublication(tx as unknown as Database, input.workspaceId);
        }
        // The parent (when notices are enabled) joins the same UUID-ordered
        // session lock so the resolution notice can be enqueued for it here.
        const sessionIds = await sessionIdsWithParentTx(
          tx as unknown as Database,
          input.workspaceId,
          input.sessionId,
        );
        const locks = await lockSessionEventWriteRows(tx as unknown as Database, {
          workspaceId: input.workspaceId,
          controlLock: "none",
          sessionIds,
        });
        const session = locks.sessions.find((row) => row.id === input.sessionId);
        if (!session) return { action: "not_found" } as const;
        const [request] = await tx
          .select()
          .from(schema.sessionHumanInputRequests)
          .where(
            and(
              eq(schema.sessionHumanInputRequests.workspaceId, input.workspaceId),
              eq(schema.sessionHumanInputRequests.sessionId, input.sessionId),
              eq(schema.sessionHumanInputRequests.id, input.requestId),
            ),
          )
          .for("update")
          .limit(1);
        if (!request) return { action: "not_found" } as const;
        const hasSkillReview = request.questions.some((question) => question.skillReview != null);
        if (hasSkillReview && !skillScopeLocked) {
          throw new HumanInputResponseValidationError(
            "INVALID_RESPONSE",
            "The review request changed. Reload before responding.",
          );
        }
        if (hasSkillReview && !input.expireOnly && input.canonicalHumanSession !== true) {
          throw new HumanInputResponseValidationError(
            "HUMAN_AUTH_REQUIRED",
            "Skill approval requires a verified human browser session.",
          );
        }
        if (input.clientEventId) {
          const [existing] = await tx
            .select()
            .from(schema.sessionEvents)
            .where(
              and(
                eq(schema.sessionEvents.workspaceId, input.workspaceId),
                eq(schema.sessionEvents.sessionId, input.sessionId),
                eq(schema.sessionEvents.clientEventId, input.clientEventId),
              ),
            )
            .limit(1);
          if (existing) {
            if (
              existing.type !== "user.humanInputResponse" ||
              (existing.payload as { requestId?: unknown }).requestId !== request.id
            ) {
              throw new Error("clientEventId belongs to a different session operation");
            }
            return {
              action: "completed",
              request: mapSessionHumanInputRequest(request),
              event: mapEvent(existing),
              events: [],
              workflowWakeRevision: null,
              settledBy: "same_submission",
            } as const;
          }
        }
        if (request.status !== "pending") {
          // A timeout that lost the first-writer race has nothing left to expire.
          // It does not acknowledge a human response or repair historical receipts.
          if (input.expireOnly) {
            return {
              action: "conflict",
              request: mapSessionHumanInputRequest(request),
              events: [],
              workflowWakeRevision: null,
            } as const;
          }
          let event = await humanInputResponseEventForRequest(tx as unknown as Database, {
            workspaceId: input.workspaceId,
            sessionId: input.sessionId,
            requestId: request.id,
          });
          let repairedEvents: SessionEvent[] = [];
          if (
            !event &&
            request.status === "cancelled" &&
            (request.response as { outcome?: unknown } | null)?.outcome === "cancelled"
          ) {
            const turnLocks = await lockSessionEventWriteRows(tx as unknown as Database, {
              workspaceId: input.workspaceId,
              controlLock: "already_locked",
              workspaceLock: "already_locked",
              turnIds: [request.turnId],
            });
            const turn = turnLocks.turns[0];
            if (!turn || turn.sessionId !== session.id) {
              throw new SessionControlInvariantError(
                `Cancelled human-input request ${request.id} has no owning turn`,
              );
            }
            const occurredAt = request.respondedAt ?? request.updatedAt;
            const [inserted] = await tx
              .insert(schema.sessionEvents)
              .values(
                withLosslessContentWriteVersion(
                  {
                    accountId: session.accountId,
                    workspaceId: input.workspaceId,
                    sessionId: session.id,
                    turnId: request.turnId,
                    turnGeneration: request.turnGeneration,
                    turnAssociation: "current",
                    sequence: session.lastSequence + 1,
                    type: "user.humanInputResponse",
                    payload: {
                      requestId: request.id,
                      response: { outcome: "cancelled" },
                    },
                    clientEventId: null,
                    occurredAt,
                  },
                  "payload",
                  "payloadCodecVersion",
                ),
              )
              .returning();
            if (!inserted) {
              throw new SessionControlInvariantError(
                `Cancelled human-input request ${request.id} could not repair its response event`,
              );
            }
            await mirrorSessionRealtimeContextInTransaction(tx as unknown as Database, {
              accountId: session.accountId,
              workspaceId: input.workspaceId,
              sessionId: session.id,
              sourceKind: "human_input_response",
              sourceId: inserted.id,
              turnId: request.turnId,
              channel: null,
              text: renderRealtimeHumanInputResponseContext({
                requestId: request.id,
                questions: request.questions,
                response: { outcome: "cancelled" },
              }),
              payload: {
                requestId: request.id,
                outcome: "cancelled",
                sourceEventId: inserted.id,
              },
              now: occurredAt,
            });
            await tx
              .update(schema.sessions)
              .set({
                updatedAt: new Date(),
              })
              .where(eq(schema.sessions.id, session.id));
            event = mapEvent(inserted);
            repairedEvents = [event];
          }
          if (!event) {
            throw new Error(`Terminal human-input request has no response event: ${request.id}`);
          }
          return {
            action: "completed",
            request: mapSessionHumanInputRequest(request),
            event,
            events: repairedEvents,
            workflowWakeRevision: null,
            settledBy: "earlier_response",
          } as const;
        }
        const [turnPreview] = session.activeTurnId
          ? await tx
              .select()
              .from(schema.sessionTurns)
              .where(
                and(
                  eq(schema.sessionTurns.workspaceId, input.workspaceId),
                  eq(schema.sessionTurns.sessionId, input.sessionId),
                  eq(schema.sessionTurns.id, session.activeTurnId),
                ),
              )
              .limit(1)
          : [];
        const turn = turnPreview
          ? (
              await lockSessionEventWriteRows(tx as unknown as Database, {
                workspaceId: input.workspaceId,
                controlLock: "already_locked",
                workspaceLock: "already_locked",
                turnIds: [turnPreview.id],
              })
            ).turns[0]
          : undefined;
        if (
          hasSkillReview &&
          !input.expireOnly &&
          turn &&
          input.respondedBy !==
            (turn.initiatingHumanSubjectId ??
              (turn.initiatorKind === "subject" ? turn.initiatorSubjectId : null))
        ) {
          throw new HumanInputResponseValidationError(
            "HUMAN_AUTH_REQUIRED",
            "Only the human who started this work can answer its Skill review.",
          );
        }
        const boundaryOwnsRequest =
          session.status === "requires_action" &&
          turn?.status === "requires_action" &&
          turn.id === request.turnId &&
          turn.executionGeneration === request.turnGeneration;
        if (!boundaryOwnsRequest) {
          return {
            action: "conflict",
            request: mapSessionHumanInputRequest(request),
            events: [],
            workflowWakeRevision: null,
          } as const;
        }
        if (
          await hasAcceptedRequiresActionAdvance(tx as unknown as Database, {
            workspaceId: input.workspaceId,
            sessionId: input.sessionId,
            turnId: turn.id,
            turnGeneration: turn.executionGeneration,
            triggerEventId: turn.triggerEventId,
          })
        ) {
          return {
            action: "conflict",
            request: mapSessionHumanInputRequest(request),
            events: [],
            workflowWakeRevision: null,
          } as const;
        }
        const now = new Date();
        const expired = request.expiresAt !== null && request.expiresAt.getTime() <= now.getTime();
        if (input.expireOnly && !expired) {
          return {
            action: "conflict",
            request: mapSessionHumanInputRequest(request),
            events: [],
            workflowWakeRevision: null,
          } as const;
        }
        let response: HumanInputResponse = expired
          ? { outcome: "expired" }
          : validateHumanInputResponse(
              mapSessionHumanInputRequest(request),
              input.response,
              secretAnswerQuestionIds,
            );
        // "Let the agent decide" is the person's choice: an agent or the
        // system cannot hand the decision back to the asking agent this way
        // (it would skip a request that cannot be skipped and tell the agent
        // a person chose it).
        if (
          response.outcome === "skipped" &&
          response.agentDecides &&
          !["human", "api"].includes(
            childRequiresActionRespondedByKindFor(input.respondedBy, input.respondedByKind),
          )
        ) {
          throw new HumanInputResponseValidationError(
            "SKIP_NOT_ALLOWED",
            "Only a person can let the agent decide. Answer the question, or skip it if skipping is allowed.",
          );
        }
        if (
          hasSkillReview &&
          !expired &&
          (response.outcome !== "answered" ||
            response.answers.length !== 1 ||
            response.answers[0]!.values.length !== 1 ||
            !["save", "skip"].includes(response.answers[0]!.values[0]!) ||
            Boolean(response.answers[0]!.other?.trim()))
        ) {
          throw new HumanInputResponseValidationError(
            "INVALID_RESPONSE",
            "Choose Save or Don't save for this Skill review.",
          );
        }
        if (response.outcome === "answered" && secretAnswers.length > 0) {
          if (
            secretAnswers.some((answer) => answer.saveTo === "user") &&
            input.canonicalHumanSession !== true &&
            input.privateSecretAnswerAuthorized !== true
          ) {
            throw new HumanInputResponseValidationError(
              "HUMAN_AUTH_REQUIRED",
              "Saving to Only me needs a person signed in.",
            );
          }
          if (!input.secretWriteContext) {
            throw new Error("Secret answers need the responder's vault write context");
          }
          // Written before the response row so a vault failure rolls back the
          // whole answer; the stored response and event hold references only.
          const saved = await applyPreparedSecretAnswersInTransaction(
            tx as unknown as Database,
            input.secretWriteContext,
            {
              sessionId: input.sessionId,
              turnId: request.turnId,
              questions: request.questions,
              answers: secretAnswers,
            },
          );
          response = {
            ...response,
            answers: response.answers.map((answer) => {
              const secret = saved.get(answer.questionId);
              return secret ? { ...answer, values: [secret.reference], secret } : answer;
            }),
          };
        }
        const [updated] = await tx
          .update(schema.sessionHumanInputRequests)
          .set({
            status: response.outcome,
            response,
            respondedBy: expired ? "system:expired" : input.respondedBy,
            skillReviewHumanAuthorized:
              !expired && hasSkillReview && input.canonicalHumanSession === true,
            respondedAt: now,
            updatedAt: now,
          })
          .where(
            and(
              eq(schema.sessionHumanInputRequests.id, request.id),
              eq(schema.sessionHumanInputRequests.status, "pending"),
              eq(schema.sessionHumanInputRequests.turnGeneration, turn.executionGeneration),
            ),
          )
          .returning();
        if (!updated) {
          if (secretAnswers.length > 0) {
            // Unreachable under the row lock; never commit vault writes for a lost answer.
            throw new SessionControlInvariantError(
              `Human-input request ${request.id} changed while saving its secret answers`,
            );
          }
          return {
            action: "conflict",
            request: mapSessionHumanInputRequest(request),
            events: [],
            workflowWakeRevision: null,
          } as const;
        }
        if (input.limitedCredential && !expired) {
          await markTurnLimitedInTransaction(tx as unknown as Database, turn);
        }
        if (!expired && hasSkillReview) {
          await confirmSkillHumanResponse(tx as unknown as Database, {
            accountId: input.accountId,
            workspaceId: input.workspaceId,
            subjectId: input.respondedBy,
            requestId: request.id,
          });
        }
        await applySessionResponseMcpCredentialUpdatesInTransaction(
          tx as unknown as Database,
          input,
        );
        // Bounded responder kind (never a subject id): lets the conversation
        // say who answered, and the parent notice report the same.
        const respondedByKind = expired
          ? ("system" as const)
          : childRequiresActionRespondedByKindFor(input.respondedBy, input.respondedByKind);
        const [event] = await tx
          .insert(schema.sessionEvents)
          .values(
            withLosslessContentWriteVersion(
              {
                accountId: session.accountId,
                workspaceId: input.workspaceId,
                sessionId: input.sessionId,
                turnId: turn.id,
                turnGeneration: turn.executionGeneration,
                turnAssociation: "current",
                sequence: session.lastSequence + 1,
                type: "user.humanInputResponse",
                payload: { requestId: request.id, response, respondedByKind },
                clientEventId: expired ? null : (input.clientEventId ?? null),
                occurredAt: now,
              },
              "payload",
              "payloadCodecVersion",
            ),
          )
          .returning();
        if (!event) throw new Error("Failed to append human-input response");
        await enqueueChildRequiresActionResolvedOutboxTx(
          tx as unknown as Database,
          input.workspaceId,
          session,
          {
            turnId: turn.id,
            turnGeneration: turn.executionGeneration,
            requestId: request.id,
            approvalId: null,
            outcome: response.outcome,
            respondedByKind,
          },
        );
        await mirrorSessionRealtimeContextInTransaction(tx as unknown as Database, {
          accountId: session.accountId,
          workspaceId: input.workspaceId,
          sessionId: input.sessionId,
          sourceKind: "human_input_response",
          sourceId: event.id,
          turnId: turn.id,
          channel:
            response.outcome === "answered" || response.outcome === "skipped" ? "speakable" : null,
          text: renderRealtimeHumanInputResponseContext({
            requestId: request.id,
            questions: request.questions,
            response,
          }),
          payload: {
            requestId: request.id,
            outcome: response.outcome,
            sourceEventId: event.id,
          },
          now,
        });
        const workflowWakeRevision = await enqueueSessionWorkflowWakeInTransaction(
          tx as unknown as Database,
          {
            accountId: session.accountId,
            workspaceId: input.workspaceId,
            sessionId: session.id,
            temporalWorkflowId: session.temporalWorkflowId ?? `session-${session.id}`,
            reason: "approval_decision",
          },
        );
        const mappedEvent = mapEvent(event);
        const result = {
          request: mapSessionHumanInputRequest(updated),
          events: [mappedEvent],
          workflowWakeRevision,
        };
        return { action: "accepted", event: mappedEvent, ...result } as const;
      }),
  );
}

export async function expireSessionHumanInputRequest(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    sessionId: string;
    requestId: string;
  },
): Promise<AcceptSessionHumanInputResponseResult> {
  return await acceptSessionHumanInputResponse(db, {
    ...input,
    response: { outcome: "skipped" },
    respondedBy: "system:expired",
    expireOnly: true,
  });
}

export async function getHumanInputResumeForEvent(
  db: Database,
  workspaceId: string,
  sessionId: string,
  event: Pick<SessionEvent, "type" | "payload">,
): Promise<{
  requestId: string;
  toolCallId: string;
  response: HumanInputResponse;
} | null> {
  if (event.type !== "user.humanInputResponse") return null;
  const requestId = (event.payload as { requestId?: unknown }).requestId;
  if (typeof requestId !== "string") return null;
  const request = await getSessionHumanInputRequest(db, workspaceId, sessionId, requestId);
  return request?.response
    ? {
        requestId: request.id,
        toolCallId: request.toolCallId,
        response: request.response,
      }
    : null;
}
