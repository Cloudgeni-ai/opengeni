import * as z4 from "zod/v4";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  type AccessGrant,
  GOAL_SESSION_FAILED_RATIONALE,
  LIMITED_CREDENTIAL_CONTEXT_KEY,
  SESSION_GOAL_PROGRESS_MAX_BYTES,
  SESSION_GOAL_RATIONALE_MAX_BYTES,
  SESSION_GOAL_SUCCESS_CRITERIA_MAX_BYTES,
  SESSION_GOAL_TEXT_MAX_BYTES,
  SessionGoalReportDeliveries,
  SessionGoalReportRequirements,
  goalStoppedWithFailedChat,
  sessionGoalUtf8Bytes,
} from "@opengeni/contracts";
import { type ApiRouteDeps, assertGoalResumeAllowed, workflowIdForSession } from "@opengeni/core";
import {
  SESSION_INPUT_WAIT_MAX_SECONDS,
  SESSION_INPUT_WAIT_MIN_SECONDS,
  getSessionGoal,
  getSessionTurn,
  recordSessionGoalProgressWithEvent,
  requireSession,
  setSessionGoalStatusWithEvent,
  updateSessionGoalWithEvent,
  upsertSessionGoalWithEvent,
  waitForSessionInputWithEvent,
} from "@opengeni/db";
import { publishDurableSessionEvents } from "@opengeni/events";
import { createHash } from "node:crypto";
import { goalLimitedByCaller } from "../goal-caller";
import { editableArtifactActorForGrant } from "../routes/editable-artifacts";
import { mcpMutationReceipt } from "./receipts";
import { ToolArgumentError, ToolRefusal } from "./tool-refusal";
import { authorizeFirstPartySession, exactAgentCommandContext } from "./tool-support";

/** The server reads the limited-credential marker itself; the model has no use for it. */
function goalForModel<Goal extends { metadata: Record<string, unknown> }>(goal: Goal): Goal {
  if (!Object.hasOwn(goal.metadata, LIMITED_CREDENTIAL_CONTEXT_KEY)) return goal;
  const { [LIMITED_CREDENTIAL_CONTEXT_KEY]: _limited, ...metadata } = goal.metadata;
  return { ...goal, metadata };
}

/** Only a prompt explicitly supplied through the human/API channel may redirect a user-paused goal. */
export function isHumanDirectedTurn(turn: { source: string }): boolean {
  return turn.source === "user" || turn.source === "api";
}

/**
 * Sacred user pause: a goal a human paused (pausedReason 'user_pause') must
 * never be resurrected by a MACHINE turn. Child-completion notification turns
 * carry a "resume it now" nudge; without this guard the agent processing one of
 * them would call goal_set and re-arm the exact autonomous loop the user just
 * paused (the runaway that made Pause feel broken). A genuine user message
 * still redirects freely (it is not a child-notification turn), and the
 * human-driven API resume path (PATCH /goal) is unaffected.
 *
 * Classification is by CALLER IDENTITY — `callerTurnId` is the turn that minted
 * this MCP token (signed into it by the worker at turn setup). We deliberately
 * do NOT read the session's live `active_turn_id`: that pointer can flip to a
 * different turn between reads (a machine turn ends and a human turn becomes
 * active mid-check), which would misclassify the caller and, worst case, refuse
 * a legitimate human `goal_set` — inverting the guard against the very human
 * power it must preserve. A caller turn's source/metadata are immutable, so this
 * read is race-free. No caller identity ⇒ fail OPEN (only a positively
 * identified machine child-notification caller is refused).
 */
export async function assertGoalReactivationAllowed(
  deps: ApiRouteDeps,
  workspaceId: string,
  sessionId: string,
  callerTurnId: string | null,
): Promise<void> {
  if (!callerTurnId) {
    return;
  }
  const goal = await getSessionGoal(deps.db, workspaceId, sessionId);
  if (!goal || goal.status !== "paused" || goal.pausedReason !== "user_pause") {
    return;
  }
  const turn = await getSessionTurn(deps.db, workspaceId, callerTurnId);
  if (turn && !isHumanDirectedTurn(turn)) {
    throw new ToolRefusal(
      "This session was paused by the user. An internal turn cannot resume or replace the goal — only a new human/API prompt can. Report your findings and do not call goal_set.",
    );
  }
}

/**
 * `wait_for_input`'s description: the single statement of how a wait behaves.
 * It names no tool or feature a session may lack (goals, child sessions,
 * Steer, Codemode); the system prompt adds that guidance only where it applies.
 */
export const WAIT_FOR_INPUT_DESCRIPTION =
  "End this turn and wait out of turn. If you are only waiting for the person's answer, do not call it: reply and end your turn, and their answer arrives as a new message. Use it only while something you started is still running or for an explicit timer, not for work you can still advance; for a long or uncertain wait, use it in place of sleeping or polling inside the turn. When this turn answers a person's message, put the complete answer in reply, shown exactly as written; text written before this call may reach them only as a short summary. On success the runtime ends the turn after this tool batch. A new message, scheduled input, the result of work you started through your tools (outside systems such as CI only through a configured event trigger or schedule), or the deadline starts the next turn. timeoutSeconds is a safety deadline, not a blocking wait: choose it for the dependency or an explicit check or update cadence, potentially hours or days within the schema limits, not for reassurance; no short wait or status check is needed first, and the deadline never cancels a command. The turn's first absolute deadline persists and repeated calls do not extend it: after answering a question during a wait, keep the same reason and pass the time remaining. If less than the schema minimum remains or the deadline has passed, a turn that only answered a question and consumed no other machine input may end without a new wait, and the deadline still wakes you once to recheck what you were waiting for; otherwise register a valid wait if still needed and say how the deadline changed.";

const goalCompleteInput = {
  evidence: z4.string().min(1).max(8192).describe("Short ledger proof; not the final answer."),
  // Read by the runtime, which ends the turn with it as the final
  // answer once the completion succeeds; the ledger never stores it.
  reply: z4
    .string()
    .nullish()
    .describe(
      "Your final answer, shown verbatim (Markdown, tables and artifact images work); do not also write it before this call.",
    ),
  reportDeliveries: SessionGoalReportDeliveries.optional(),
};

// Each tool's description states its byte limits and the normal-spacing,
// ledger-not-answer rule once; the schema enforces the limit per field.
const boundedGoalToolString = (maxBytes: number, field: string, purpose: string) =>
  z4
    .string()
    .min(1)
    .max(maxBytes)
    .describe(purpose)
    .refine((value) => sessionGoalUtf8Bytes(value) <= maxBytes, {
      message: `${field} exceeds ${maxBytes} UTF-8 bytes`,
    });
const goalText = boundedGoalToolString(
  SESSION_GOAL_TEXT_MAX_BYTES,
  "goal text",
  "The human-readable standing objective, not a progress report.",
);
const successCriteriaSchema = boundedGoalToolString(
  SESSION_GOAL_SUCCESS_CRITERIA_MAX_BYTES,
  "goal success criteria",
  "Human-readable conditions that prove the full objective is achieved.",
);
const goalRationale = boundedGoalToolString(
  SESSION_GOAL_RATIONALE_MAX_BYTES,
  "goal rationale",
  "A short human-readable explanation of the goal change or blocker and what must happen next.",
);
const progressNoteSchema = boundedGoalToolString(
  SESSION_GOAL_PROGRESS_MAX_BYTES,
  "goal progress note",
  "A short human-readable status of concrete progress toward the unchanged goal.",
);
const inputWaitReasonSchema = boundedGoalToolString(
  2 * 1024,
  "session input wait reason",
  "One short human-readable sentence explaining the dependency being awaited.",
).refine((value) => value.trim().length > 0, {
  message: "session input wait reason must not be blank",
});

const goalSetInput = {
  text: goalText,
  successCriteria: successCriteriaSchema.optional(),
  reportRequirements: SessionGoalReportRequirements.optional(),
};

const goalUpdateInput = {
  text: goalText.optional(),
  successCriteria: successCriteriaSchema.nullable().optional(),
  changeKind: z4.enum(["refinement", "adaptation", "replacement"]),
  rationale: goalRationale,
  expectedObjectiveRevision: z4.number().int().positive(),
  idempotencyKey: z4.guid(),
};

const goalProgressInput = {
  progressNote: progressNoteSchema,
  idempotencyKey: z4.guid(),
  reportRequirements: SessionGoalReportRequirements.optional(),
};

const waitForInputInput = {
  reply: z4
    .string()
    .nullish()
    .describe(
      "Your complete message to the person, shown verbatim (Markdown, tables and artifact images work); do not also write it before this call.",
    ),
  reason: inputWaitReasonSchema.describe(
    "Shown directly to the user (at most 2048 UTF-8 bytes): one short, natural sentence with normal spacing saying what you are waiting for, without internal IDs, cursors, commit hashes, paths or continuation instructions. Example: Waiting for the build and database checks to finish.",
  ),
  timeoutSeconds: z4
    .number()
    .int()
    .min(SESSION_INPUT_WAIT_MIN_SECONDS)
    .max(SESSION_INPUT_WAIT_MAX_SECONDS),
  idempotencyKey: z4.guid().optional(),
};

const goalPauseInput = { rationale: goalRationale };

export function registerGoalTools(
  server: McpServer,
  deps: ApiRouteDeps,
  grant: AccessGrant,
  sessionId: string,
  json: (value: unknown) => { content: Array<{ type: "text"; text: string }> },
): void {
  server.registerTool(
    "goal_set",
    {
      description:
        "Create a goal for a long-running objective that needs several turns or continued autonomous work, when this session has none or its goal is completed; answer a short or single-step request directly without a goal. text is the human-readable objective and successCriteria states its completion conditions; each allows 8192 UTF-8 bytes. These are ledger fields, not the final answer: keep normal spaces and sentences, and summarize instead of squeezing words. Declare user-facing native document reports with reportRequirements before producing them. While active, idle moments synthesize continuation turns until goal_complete or goal_pause. To change an active or paused goal, use goal_update with its objective revision, a change kind, and rationale.",
      // `maxAutoContinuations` is deliberately not agent-facing: the ceiling is
      // API/scheduled-task pacing configuration, and an agent that set its own
      // cap used to silence its orchestration for hours. Continuation pacing is
      // the deployment's input-aware idle backoff instead.
      inputSchema: goalSetInput,
    },
    async ({ text, successCriteria, reportRequirements }) => {
      await authorizeFirstPartySession(deps, grant, sessionId, "session.goal.write");
      await requireSession(deps.db, grant.workspaceId, sessionId);
      const existing = await getSessionGoal(deps.db, grant.workspaceId, sessionId);
      if (existing && existing.status !== "completed") {
        throw new ToolRefusal(
          `this session's goal is ${existing.status} at objective revision ${existing.objectiveRevision}; use goal_update to revise it`,
        );
      }
      const callerTurnId =
        typeof grant.metadata?.["turnId"] === "string"
          ? (grant.metadata["turnId"] as string)
          : null;
      await assertGoalReactivationAllowed(deps, grant.workspaceId, sessionId, callerTurnId);
      const context = exactAgentCommandContext(grant, sessionId);
      const { goal, replaced, events } = await upsertSessionGoalWithEvent(deps.db, {
        accountId: grant.accountId,
        workspaceId: grant.workspaceId,
        sessionId,
        text,
        successCriteria: successCriteria ?? null,
        ...(reportRequirements !== undefined ? { reportRequirements } : {}),
        maxAutoContinuations: null,
        createdBy: "agent",
        actor: "agent",
        commandActor: {
          type: "agent_attempt",
          sessionId: context.callerSessionId,
          turnId: context.callerTurnId,
          attemptId: context.callerAttemptId,
          executionGeneration: context.callerExecutionGeneration,
        },
      });
      if (events.length > 0) {
        await deps.bus.publish(grant.workspaceId, sessionId, events);
      }
      return json(
        mcpMutationReceipt({
          operation: "goal_set",
          committed: true,
          outcome: replaced ? "updated" : "created",
          changed: true,
          resource: {
            type: "session_goal",
            id: goal.id,
            version: goal.version,
            state: goal.status,
          },
          timestamp: goal.updatedAt,
          idempotency: { status: "not_supported" },
          facts: { replaced },
          nextAction: { tool: "session_get", arguments: { sessionId } },
        }),
      );
    },
  );

  server.registerTool(
    "goal_update",
    {
      description:
        "Maintain your operational goal as user direction or meaningful new evidence clarifies the intended outcome. text and successCriteria each allow 8192 UTF-8 bytes; rationale allows 2048 UTF-8 bytes for a short human-readable explanation. These are ledger fields, not the final answer: use normal spaces and summarize instead of squeezing words. Changes apply directly unless the user explicitly configured review_changes; refinement, adaptation, and replacement are audit classifications, not approval gates under the default policy. Use the exact expected objective revision. Updating a goal grants no additional authority and cannot change root constraints. Progress notes belong in goal_progress (8192 UTF-8 bytes), not a semantic goal rewrite; deliver the answer in your final reply.",
      inputSchema: goalUpdateInput,
    },
    async ({
      text,
      successCriteria,
      changeKind,
      rationale,
      expectedObjectiveRevision,
      idempotencyKey,
    }) => {
      await authorizeFirstPartySession(deps, grant, sessionId, "session.goal.write");
      if (text === undefined && successCriteria === undefined) {
        throw new ToolArgumentError("goal_update requires text or successCriteria");
      }
      const context = exactAgentCommandContext(grant, sessionId);
      const command = {
        accountId: grant.accountId,
        actor: {
          type: "agent_attempt" as const,
          attemptId: context.callerAttemptId,
          sessionId: context.callerSessionId,
          turnId: context.callerTurnId,
          executionGeneration: context.callerExecutionGeneration,
        },
        operationKey: idempotencyKey,
      };
      const semantic = await updateSessionGoalWithEvent(deps.db, grant.workspaceId, sessionId, {
        ...(text !== undefined ? { text } : {}),
        ...(successCriteria !== undefined ? { successCriteria } : {}),
        changeKind,
        rationale,
        expectedObjectiveRevision,
        actor: "agent",
        command,
      });
      await publishDurableSessionEvents(deps.bus, grant.workspaceId, sessionId, semantic.events);
      return json({
        ...goalForModel(semantic.goal),
        operationId: semantic.operationId,
        replay: semantic.replay,
        outcome: semantic.outcome,
        proposalId: semantic.proposalId,
        ...(semantic.outcome === "unchanged"
          ? {
              message: `Nothing changed: the goal already has this content, so its objective revision stays ${semantic.goal.objectiveRevision}.`,
            }
          : {}),
      });
    },
  );

  server.registerTool(
    "goal_progress",
    {
      description:
        "Record concrete progress toward the unchanged active goal. progressNote is a short human-readable status with useful milestones, at most 8192 UTF-8 bytes. Use normal spaces and sentences; summarize instead of compressing words. It is not the deliverable, a raw command transcript, or instructions for the next turn; the final answer still belongs in chat. Optionally append reportRequirements for secondary user-facing reports discovered during other work; existing requirement IDs and titles cannot be changed or removed. This does not change goal text, success criteria, mutation policy, or objective revision. Do not use it merely to keep the continuation loop alive.",
      inputSchema: goalProgressInput,
    },
    async ({ progressNote, idempotencyKey, reportRequirements }) => {
      await authorizeFirstPartySession(deps, grant, sessionId, "session.goal.write");
      const context = exactAgentCommandContext(grant, sessionId);
      const { goal, events, operationId, replay } = await recordSessionGoalProgressWithEvent(
        deps.db,
        grant.workspaceId,
        sessionId,
        {
          progressNote,
          ...(reportRequirements !== undefined ? { reportRequirements } : {}),
          command: {
            accountId: grant.accountId,
            actor: {
              type: "agent_attempt",
              attemptId: context.callerAttemptId,
              sessionId: context.callerSessionId,
              turnId: context.callerTurnId,
              executionGeneration: context.callerExecutionGeneration,
            },
            operationKey: idempotencyKey,
          },
        },
      );
      await publishDurableSessionEvents(deps.bus, grant.workspaceId, sessionId, events);
      return json({ ...goalForModel(goal), operationId, replay });
    },
  );

  server.registerTool(
    "wait_for_input",
    {
      // The one statement of how a wait behaves. The system prompt says only
      // when to end a turn on one, and only for the features a session has,
      // so this text names no tool or feature a session may lack.
      description: WAIT_FOR_INPUT_DESCRIPTION,
      inputSchema: waitForInputInput,
    },
    async ({ reason, timeoutSeconds, idempotencyKey }) => {
      await authorizeFirstPartySession(deps, grant, sessionId, "session.control");
      const context = exactAgentCommandContext(grant, sessionId);
      // A key identifies one wait of the calling turn. Agents reuse keys, and an
      // earlier turn's receipt would answer for a wait that has already ended.
      const operationKey = `wait-for-input:${context.callerTurnId}:${
        idempotencyKey
          ? `key:${idempotencyKey}`
          : createHash("sha256")
              .update(JSON.stringify({ reason, timeoutSeconds }))
              .digest("hex")
              .slice(0, 32)
      }`;
      const { events, operationId, replay, deadlineAt } = await waitForSessionInputWithEvent(
        deps.db,
        grant.workspaceId,
        sessionId,
        {
          reason,
          timeoutSeconds,
          command: {
            accountId: grant.accountId,
            actor: {
              type: "agent_attempt",
              attemptId: context.callerAttemptId,
              sessionId: context.callerSessionId,
              turnId: context.callerTurnId,
              executionGeneration: context.callerExecutionGeneration,
            },
            operationKey,
          },
        },
      );
      await publishDurableSessionEvents(deps.bus, grant.workspaceId, sessionId, events);
      return json({
        status: "waiting_for_input",
        deadlineAt,
        operationId,
        replay,
        nextAction:
          "The runtime yields this turn after the tool batch settles. Relevant input or the timeout deadline will start a new turn; the timeout does not cancel commands.",
      });
    },
  );

  server.registerTool(
    "goal_complete",
    {
      description:
        "Mark the session goal as completed with short concrete proof for the goal ledger (evidence: at most 8192 characters). Evidence is not the deliverable; do not squeeze a report into it or remove spaces to fit. Put your final answer to the user in reply (the requested deliverable, or its summary and retained artifact link): it is shown exactly as written and the runtime ends the turn after this tool batch, so call this tool on its own after you have seen your last results. Without reply, reply to the user after this tool succeeds. Completion stops automatic goal continuations. Every persisted report requirement must have a matching reportDeliveries entry with a native document artifactId and its server-issued inspectionReceiptId from a post-edit body inspection; missing, stale, inaccessible or summary-only proof fails, so inspect again after an edit. Omit reportDeliveries only when no reports were declared.",
      inputSchema: goalCompleteInput,
    },
    async ({ evidence, reply, reportDeliveries }) => {
      await authorizeFirstPartySession(deps, grant, sessionId, "session.goal.write");
      await requireSession(deps.db, grant.workspaceId, sessionId);
      const existing = await getSessionGoal(deps.db, grant.workspaceId, sessionId);
      if (!existing) {
        throw new ToolRefusal("this session has no goal; use goal_set first");
      }
      const context = exactAgentCommandContext(grant, sessionId);
      const reportArtifactActor = editableArtifactActorForGrant(grant, "0000000000000001");
      if (reportArtifactActor.kind !== "agent")
        throw new Error("Goal completion requires exact agent authority");
      const { goal, events } = await setSessionGoalStatusWithEvent(
        deps.db,
        grant.workspaceId,
        sessionId,
        {
          status: "completed",
          evidence,
          ...(reportDeliveries !== undefined ? { reportDeliveries } : {}),
          reportArtifactActor,
          commandActor: {
            type: "agent_attempt",
            sessionId: context.callerSessionId,
            turnId: context.callerTurnId,
            attemptId: context.callerAttemptId,
            executionGeneration: context.callerExecutionGeneration,
          },
          event: { type: "goal.completed", evidence },
        },
      );
      const changed = events.length > 0;
      if (events.length > 0) {
        await deps.bus.publish(grant.workspaceId, sessionId, events);
      }
      return json({
        ...mcpMutationReceipt({
          operation: "goal_complete",
          committed: true,
          outcome: changed ? "updated" : "unchanged",
          changed,
          resource: {
            type: "session_goal",
            id: goal.id,
            version: goal.version,
            state: goal.status,
          },
          timestamp: goal.updatedAt,
          idempotency: { status: "not_supported" },
          nextAction: { tool: "session_get", arguments: { sessionId } },
        }),
        reportDeliveries: SessionGoalReportDeliveries.parse(
          goal.metadata.reportDeliveriesV1 ?? [],
        ).map((delivery) => ({
          ...delivery,
          artifactReference: `[Open report](artifact:${delivery.artifactId})`,
        })),
        handoff: reply?.trim()
          ? "Your reply is this turn's final answer and ends the turn after this tool batch; if this turn still continues, give that answer as your final reply."
          : "Now reply to the user with the requested deliverable, or its summary and retained artifact link. The evidence is only ledger proof; this receipt does not deliver your final answer.",
      });
    },
  );

  server.registerTool(
    "goal_pause",
    {
      description:
        "Pause the session goal with an evidence-based rationale when no meaningful authorized progress remains. rationale (at most 2048 UTF-8 bytes; keep normal spaces and summarize instead of compressing words) states the blocker and what must change to resume. Investigate recoverable failures and try plausible safe alternatives that could materially help; no fixed turn or retry count is required. A task that seems infeasible, missing data or a result you cannot verify is not by itself a reason to pause: if you still pause after trying those alternatives, name the ones you tried. A definitive missing permission or required human decision can justify pausing immediately. Work already in flight or a meaningful timed recheck uses the available waiting mechanism instead. Tool approvals remain human-only. No further continuation turns are synthesized until the goal is resumed or replaced.",
      inputSchema: goalPauseInput,
    },
    async ({ rationale }) => {
      await authorizeFirstPartySession(deps, grant, sessionId, "session.goal.write");
      await requireSession(deps.db, grant.workspaceId, sessionId);
      const existing = await getSessionGoal(deps.db, grant.workspaceId, sessionId);
      if (!existing) {
        throw new ToolRefusal("this session has no goal; use goal_set first");
      }
      const { goal, events } = await setSessionGoalStatusWithEvent(
        deps.db,
        grant.workspaceId,
        sessionId,
        {
          status: "paused",
          rationale,
          pausedReason: "agent",
          event: {
            type: "goal.paused",
            actor: "agent",
            reason: "agent",
            rationale,
          },
        },
      );
      const changed = events.length > 0;
      if (events.length > 0) {
        await deps.bus.publish(grant.workspaceId, sessionId, events);
      }
      return json(
        mcpMutationReceipt({
          operation: "goal_pause",
          committed: true,
          outcome: changed ? "updated" : "unchanged",
          changed,
          resource: {
            type: "session_goal",
            id: goal.id,
            version: goal.version,
            state: goal.status,
          },
          timestamp: goal.updatedAt,
          idempotency: { status: "not_supported" },
          nextAction: { tool: "session_get", arguments: { sessionId } },
        }),
      );
    },
  );
  server.registerTool(
    "goal_resume",
    {
      description:
        "Resume this session's paused goal when the user asks you to continue (whoever paused it), or when the blocker you paused for has cleared. A user's question alone is not a reason to resume: answer it and leave the goal paused. Already active is a successful no-op. Preserves the objective and resets continuation counters.",
      inputSchema: {},
    },
    async () => {
      await authorizeFirstPartySession(deps, grant, sessionId, "session.goal.write");
      const goalSession = await requireSession(deps.db, grant.workspaceId, sessionId);
      const existing = await getSessionGoal(deps.db, grant.workspaceId, sessionId);
      if (!existing) {
        throw new ToolRefusal("this session has no goal; use goal_set first");
      }
      // A goal whose chat a failure stopped continues only when a message
      // revives the chat, as the REST resume answers.
      if (goalStoppedWithFailedChat(existing, goalSession.status)) {
        throw new ToolRefusal(GOAL_SESSION_FAILED_RATIONALE);
      }
      const { goal, events, workflowWakeRevision } = await setSessionGoalStatusWithEvent(
        deps.db,
        grant.workspaceId,
        sessionId,
        {
          status: "active",
          beforeResume: (tx, session, causalTurn) =>
            assertGoalResumeAllowed({ ...deps, db: tx }, session, causalTurn),
          limitedCredential: await goalLimitedByCaller(deps.db, grant),
          event: { type: "goal.resumed", actor: "agent" },
        },
      );
      const changed = events.length > 0;
      if (events.length > 0) {
        await deps.bus.publish(grant.workspaceId, sessionId, events);
      }
      if (workflowWakeRevision !== null) {
        await deps.workflowClient.wakeSessionWorkflow({
          accountId: grant.accountId,
          workspaceId: grant.workspaceId,
          sessionId,
          workflowId: workflowIdForSession(sessionId),
          wakeRevision: workflowWakeRevision,
        });
      }
      return json(
        mcpMutationReceipt({
          operation: "goal_resume",
          committed: true,
          outcome: changed ? "updated" : "unchanged",
          changed,
          resource: {
            type: "session_goal",
            id: goal.id,
            version: goal.version,
            state: goal.status,
          },
          timestamp: goal.updatedAt,
          idempotency: { status: "not_supported" },
          nextAction: { tool: "session_get", arguments: { sessionId } },
        }),
      );
    },
  );
}
