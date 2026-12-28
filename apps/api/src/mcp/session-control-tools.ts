import * as z4 from "zod/v4";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  type AccessGrant,
  type Permission,
  SessionMcpCredentialUpdateInput,
  SubmitHumanInputResponseRequest,
} from "@opengeni/contracts";
import {
  callerHasLimitedCredential,
  type ApiRouteDeps,
  acceptSessionUserMessageWithOutcome,
  controlAgentSessionWorkstream,
  controlHumanSessionWorkstreamWithOutcome,
  sendAgentSessionMessage,
  setSessionModel,
  steerAgentSession,
} from "@opengeni/core";
import {
  HumanInputResponseValidationError,
  acceptSessionHumanInputResponse,
  isVaultError,
  projectEffectiveControlForRelatedAccess,
  requireSession,
  serializeEffectiveSessionControl,
  vaultErrorFromDatabase,
} from "@opengeni/db";
import { publishDurableSessionEvents } from "@opengeni/events";
import { HTTPException } from "hono/http-exception";
import {
  SecretAnswerRejectedError,
  attemptSecretWriteContext,
  prepareSecretAnswers,
  splitSecretAnswers,
} from "../secret-answers";
import { orchestrationFailureResult } from "./failure-results";
import {
  agentSessionInputReceipt,
  mcpMutationReceipt,
  operatorSessionInputSummary,
  sessionControlMutationReceipt,
} from "./receipts";
import { workspaceIdToolInput } from "./session-other-workspace";
import {
  SESSION_PROFILE_TOOL_GUIDANCE,
  sessionProfileToolInputShape,
  setSessionProfileFromTool,
} from "./session-profile-tools";
import type { SessionToolHelpers } from "./session-tool-helpers";
import {
  ToolArgumentError,
  ToolRefusal,
  isVaultRefusalCode,
  markToolRefusal,
} from "./tool-refusal";
import {
  type JsonResult,
  authorizeFirstPartySession,
  exactAgentCommandContext,
} from "./tool-support";

// A person's message to a session on someone else's personal machine waits
// for that machine's owner; said on the receipt of a sent or steered message.
const WAITS_FOR_MACHINE_OWNER_WARNING =
  "The session runs on another person's personal machine, so this message waits for its owner instead of running. Their next message brings it to their agent, or it runs once the session moves to a machine you may use.";

const sessionQueueMessageInput = {
  sessionId: z4.string().uuid(),
  text: z4.string().min(1),
  idempotencyKey: z4.guid(),
  // Header-value rotation only. URL/name/tool settings are immutable
  // after create; core enforces mcp_servers:attach on this field.
  mcpCredentialUpdates: z4.array(SessionMcpCredentialUpdateInput).optional(),
  workspaceId: workspaceIdToolInput(),
};

const sessionPauseInput = {
  sessionId: z4.string().uuid(),
  idempotencyKey: z4.guid(),
  reason: z4.string().min(1).max(500).optional(),
  stop: z4.boolean().optional(),
  workspaceId: workspaceIdToolInput(),
};

const sessionResumeInput = {
  sessionId: z4.string().uuid(),
  idempotencyKey: z4.guid(),
  reason: z4.string().min(1).max(500).optional(),
  workspaceId: workspaceIdToolInput(),
};

const sessionSteerInput = {
  sessionId: z4.string().uuid(),
  instruction: z4.string().min(1),
  idempotencyKey: z4.guid(),
  workspaceId: workspaceIdToolInput(),
};

const sessionHumanInputRespondInput = {
  sessionId: z4.string().uuid(),
  requestId: z4.string().uuid(),
  response: SubmitHumanInputResponseRequest,
  idempotencyKey: z4.guid(),
};

const setOtherSessionTitleInput = {
  session_id: z4.string().uuid(),
  title: z4.string().min(1).max(200).optional(),
  ...sessionProfileToolInputShape,
};

const sessionSetModelInput = {
  sessionId: z4
    .string()
    .uuid()
    .optional()
    .describe("The session to change; omit it for this chat."),
  model: z4.string().min(1).max(512),
  reasoningEffort: z4.enum(["none", "minimal", "low", "medium", "high", "xhigh", "max"]),
  idempotencyKey: z4.string().uuid(),
};

export function registerSessionControlTools(
  server: McpServer,
  deps: ApiRouteDeps,
  grant: AccessGrant,
  can: (permission: Permission) => boolean,
  callerSessionId: string | null,
  json: JsonResult,
  helpers: SessionToolHelpers,
): void {
  const { denialHint, inThisWorkspaceOr } = helpers;
  if (can("sessions:control")) {
    server.registerTool(
      "session_queue_message",
      {
        description:
          "Send a message to another session or agent: send messages to a worker you spawned, your parent or a peer session. Like a person's Queue in the chat, a session that is mid-turn gets the message only after its current turn ends, and it does not change what that session is doing now; an idle session starts its next turn with it. To change what a session is doing now, use session_steer instead. Message another agent only when it needs to act or answer: each message wakes it and costs it a turn, so do not send acknowledgements, thanks or unchanged status. When relaying a person's direction, quote their own words rather than restating them as a stricter or looser specification. To continue related work, by default queue a follow-up to a worker you already spawned instead of spawning a new one; it keeps its context. Explicit user requests and applicable Skill guidance for independent review or fresh workers override that default within existing authority. The result's summary says when the target gets it. Queued is not delivered: follow the returned updateId with session_message_status; another of the target's turns finishing does not prove it got your message. Do not send a message again while it is still queued; inspect blockers and report a stalled handoff if it cannot safely progress. Sessionless operator calls append a human/API prompt that queues the same way, and resource.id is its turn ID.",
        inputSchema: sessionQueueMessageInput,
      },
      inThisWorkspaceOr(
        "session_queue_message",
        sessionQueueMessageInput,
        async ({ sessionId: targetSessionId, text, idempotencyKey, mcpCredentialUpdates }) => {
          try {
            await authorizeFirstPartySession(deps, grant, targetSessionId, "session.append");
            if (callerSessionId !== null) {
              if ((mcpCredentialUpdates?.length ?? 0) > 0) {
                throw new HTTPException(422, {
                  message: "internal session updates cannot change MCP credentials",
                });
              }
              const result = await sendAgentSessionMessage(
                deps,
                exactAgentCommandContext(grant, callerSessionId),
                { targetSessionId, text, idempotencyKey },
              );
              return json(
                agentSessionInputReceipt({
                  operation: "session_queue_message",
                  targetSessionId,
                  updateId: result.updateId,
                  readAt: result.readAt,
                  replay: result.replay,
                  timestamp: result.receipt.createdAt.toISOString(),
                }),
              );
            }
            const { accepted, turn, replay, routing, waitsForMachineOwner } =
              await acceptSessionUserMessageWithOutcome(
                deps,
                grant,
                grant.workspaceId,
                targetSessionId,
                {
                  text,
                  delivery: "send",
                  origin: "operator",
                  clientEventId: idempotencyKey,
                  mcpCredentialUpdates: (mcpCredentialUpdates ?? []).map((update) =>
                    SessionMcpCredentialUpdateInput.parse(update),
                  ),
                },
              );
            return json(
              mcpMutationReceipt({
                operation: "session_queue_message",
                committed: true,
                outcome: replay ? "replayed" : "queued",
                changed: !replay,
                summary: operatorSessionInputSummary({ routing, replay }),
                resource: {
                  type: "session_turn",
                  id: turn.id,
                  version: turn.version,
                  state: turn.status,
                },
                relatedResources: [
                  { type: "session", id: targetSessionId },
                  {
                    type: "session_event",
                    id: accepted.id,
                    state: accepted.type,
                  },
                ],
                timestamp: accepted.occurredAt,
                idempotency: { status: replay ? "replayed" : "applied" },
                ...(waitsForMachineOwner ? { warnings: [WAITS_FOR_MACHINE_OWNER_WARNING] } : {}),
                nextAction: {
                  tool: "session_get",
                  arguments: { sessionId: targetSessionId },
                },
              }),
            );
          } catch (error) {
            return orchestrationFailureResult(
              "session_queue_message",
              error,
              deps,
              grant,
              denialHint,
            );
          }
        },
      ),
    );

    server.registerTool(
      "session_pause",
      {
        description:
          "Pause the selected session workstream, including descendants. From an agent, pausing an ancestor also pauses this caller; it cannot then issue its own Resume. Do not use ancestor Pause merely to prevent concurrent edits. Waiting prompts stay saved and inert until Resume. To abandon or replace a sub-chat instead, set stop: its work is cancelled and its goal paused, and nothing waits for Resume.",
        inputSchema: sessionPauseInput,
      },
      inThisWorkspaceOr(
        "session_pause",
        sessionPauseInput,
        async ({ sessionId, idempotencyKey, reason, stop }) => {
          if (callerSessionId !== null) {
            const controlled = await controlAgentSessionWorkstream(
              deps,
              exactAgentCommandContext(grant, callerSessionId, "first_party_mcp"),
              {
                targetSessionId: sessionId,
                action: stop ? "stop" : "pause",
                idempotencyKey,
                reason: reason ?? (stop ? "agent_mcp_stop" : "agent_mcp_pause"),
              },
            );
            const effectiveControl = projectEffectiveControlForRelatedAccess(
              serializeEffectiveSessionControl(controlled.control),
              sessionId,
              controlled.authorization?.relatedSessionAccess ?? "root",
            );
            return json(
              sessionControlMutationReceipt({
                operation: "session_pause",
                sessionId,
                state: effectiveControl.state,
                receiptId: controlled.receipt.id,
                timestamp: controlled.receipt.createdAt.toISOString(),
                outcome: controlled.outcome,
                interruptionCount: controlled.interruptionCount,
                ...(stop ? { stopped: true } : {}),
              }),
            );
          }
          const controlled = await controlHumanSessionWorkstreamWithOutcome(
            deps,
            {
              accountId: grant.accountId,
              workspaceId: grant.workspaceId,
              sessionId,
              subjectId: grant.subjectId,
              authorizationSurface: "first_party_mcp",
            },
            {
              action: stop ? "stop" : "pause",
              clientEventId: idempotencyKey,
              ...(reason ? { reason } : {}),
            },
          );
          return json(
            sessionControlMutationReceipt({
              operation: "session_pause",
              sessionId,
              state: controlled.response.effectiveControl.state,
              receiptId: controlled.response.receipt.id,
              timestamp: controlled.response.receipt.createdAt,
              outcome: controlled.outcome,
              interruptionCount: controlled.response.interruptionCount,
              ...(stop ? { stopped: true } : {}),
            }),
          );
        },
      ),
    );

    server.registerTool(
      "session_resume",
      {
        description:
          "Resume the selected session workstream through older parent/workspace pauses. This creates no message.",
        inputSchema: sessionResumeInput,
      },
      inThisWorkspaceOr(
        "session_resume",
        sessionResumeInput,
        async ({ sessionId, idempotencyKey, reason }) => {
          if (callerSessionId !== null) {
            const controlled = await controlAgentSessionWorkstream(
              deps,
              exactAgentCommandContext(grant, callerSessionId, "first_party_mcp"),
              {
                targetSessionId: sessionId,
                action: "resume",
                idempotencyKey,
                reason: reason ?? "agent_mcp_resume",
              },
            );
            const effectiveControl = projectEffectiveControlForRelatedAccess(
              serializeEffectiveSessionControl(controlled.control),
              sessionId,
              controlled.authorization?.relatedSessionAccess ?? "root",
            );
            return json(
              sessionControlMutationReceipt({
                operation: "session_resume",
                sessionId,
                state: effectiveControl.state,
                receiptId: controlled.receipt.id,
                timestamp: controlled.receipt.createdAt.toISOString(),
                outcome: controlled.outcome,
                interruptionCount: controlled.interruptionCount,
              }),
            );
          }
          const controlled = await controlHumanSessionWorkstreamWithOutcome(
            deps,
            {
              accountId: grant.accountId,
              workspaceId: grant.workspaceId,
              sessionId,
              subjectId: grant.subjectId,
              authorizationSurface: "first_party_mcp",
            },
            {
              action: "resume",
              clientEventId: idempotencyKey,
              ...(reason ? { reason } : {}),
            },
          );
          return json(
            sessionControlMutationReceipt({
              operation: "session_resume",
              sessionId,
              state: controlled.response.effectiveControl.state,
              receiptId: controlled.response.receipt.id,
              timestamp: controlled.response.receipt.createdAt,
              outcome: controlled.outcome,
              interruptionCount: controlled.response.interruptionCount,
            }),
          );
        },
      ),
    );

    server.registerTool(
      "session_steer",
      {
        description:
          "Change what another session or agent (a worker you spawned, your parent or a peer) is doing now. Like a person's Steer in the chat, it gets your instruction at its next step, after its current tool calls finish, and the instruction replaces its current direction. A paused session is resumed; a session with no turn running starts one. To add information without changing what a session is doing now, use session_queue_message instead. When relaying a person's direction, quote their own words rather than restating them as a stricter or looser specification. A newer steer replaces an older one the target has not received yet. The Agent Steer is a typed machine input shown in the target queue/timeline and durably retained in model history; it never impersonates a human prompt. Follow the returned updateId with session_message_status. Sessionless operator calls append a human/API steer and resource.id is its turn ID.",
        inputSchema: sessionSteerInput,
      },
      inThisWorkspaceOr(
        "session_steer",
        sessionSteerInput,
        async ({ sessionId, instruction, idempotencyKey }) => {
          try {
            if (callerSessionId === null) {
              await authorizeFirstPartySession(deps, grant, sessionId, "session.steer");
              const { accepted, turn, replay, routing, waitsForMachineOwner } =
                await acceptSessionUserMessageWithOutcome(
                  deps,
                  grant,
                  grant.workspaceId,
                  sessionId,
                  {
                    text: instruction,
                    delivery: "steer",
                    origin: "operator",
                    clientEventId: idempotencyKey,
                  },
                );
              return json(
                mcpMutationReceipt({
                  operation: "session_steer",
                  committed: true,
                  outcome: replay ? "replayed" : "steered",
                  changed: !replay,
                  summary: operatorSessionInputSummary({ routing, replay }),
                  resource: {
                    type: "session_turn",
                    id: turn.id,
                    version: turn.version,
                    state: turn.status,
                  },
                  relatedResources: [
                    { type: "session", id: sessionId },
                    { type: "session_event", id: accepted.id, state: accepted.type },
                  ],
                  timestamp: accepted.occurredAt,
                  idempotency: { status: replay ? "replayed" : "applied" },
                  ...(waitsForMachineOwner ? { warnings: [WAITS_FOR_MACHINE_OWNER_WARNING] } : {}),
                  nextAction: { tool: "session_get", arguments: { sessionId } },
                }),
              );
            }
            const result = await steerAgentSession(
              deps,
              exactAgentCommandContext(grant, callerSessionId, "first_party_mcp"),
              { targetSessionId: sessionId, instruction, idempotencyKey },
            );
            return json(
              agentSessionInputReceipt({
                operation: "session_steer",
                targetSessionId: sessionId,
                updateId: result.updateId,
                readAt: result.readAt,
                replay: result.replay,
                timestamp: result.receipt.createdAt.toISOString(),
              }),
            );
          } catch (error) {
            return orchestrationFailureResult("session_steer", error, deps, grant, denialHint);
          }
        },
      ),
    );

    if (callerSessionId !== null) {
      server.registerTool(
        "session_human_input_respond",
        {
          description:
            "Answer (or skip, when the request allows it) a structured human-input request that another session is blocked on, typically a worker you spawned after a `child_requires_action` update named its requestId and questions. The person is shown the same question, and the first answer wins. Answer when you can from your task context; leave questions only a person can answer (decisions, preferences, credentials, approvals) to the person, and never answer a question meant for the person on their behalf. Tool approvals and questions marked humanOnly are decided by humans only and cannot be answered here. An accepted response is recorded as an agent answer and resumes that session's blocked turn. If the result reports alreadyAnswered, someone answered first and your answer was not used; do not answer again.",
          inputSchema: sessionHumanInputRespondInput,
        },
        async ({ sessionId, requestId, response, idempotencyKey }) => {
          await authorizeFirstPartySession(deps, grant, sessionId, "session.human_input.write");
          const context = exactAgentCommandContext(grant, callerSessionId, "first_party_mcp");
          // Secret questions take a {{secret:...}} reference in `values` or a
          // generate spec in secretAnswers; a raw value is refused (AC-7).
          const { response: parsedResponse, secretAnswers: rawSecretAnswers } = splitSecretAnswers(
            SubmitHumanInputResponseRequest.parse(response),
            undefined,
          );
          let accepted: Awaited<ReturnType<typeof acceptSessionHumanInputResponse>>;
          try {
            const secretAnswers = prepareSecretAnswers(deps.settings, rawSecretAnswers, "agent");
            if (secretAnswers.some((answer) => answer.saveTo === "user")) {
              throw new SecretAnswerRejectedError(
                "An agent cannot save to Only me; use saveTo task or workspace.",
              );
            }
            accepted = await acceptSessionHumanInputResponse(deps.db, {
              accountId: grant.accountId,
              workspaceId: grant.workspaceId,
              sessionId,
              requestId,
              response: parsedResponse,
              ...(secretAnswers.length
                ? {
                    secretAnswers,
                    secretWriteContext: attemptSecretWriteContext({
                      kind: "attempt",
                      accountId: grant.accountId,
                      workspaceId: grant.workspaceId,
                      sessionId: context.callerSessionId,
                      turnId: context.callerTurnId,
                      attemptId: context.callerAttemptId,
                      executionGeneration: context.callerExecutionGeneration,
                    }),
                  }
                : {}),
              respondedBy: `agent_attempt:${context.callerAttemptId}`,
              respondedByKind: "agent_attempt",
              limitedCredential: await callerHasLimitedCredential(deps.db, grant),
              clientEventId: idempotencyKey,
            });
          } catch (error) {
            if (error instanceof HumanInputResponseValidationError) {
              throw new ToolRefusal(`human-input response rejected: ${error.message}`, {
                cause: error,
              });
            }
            if (error instanceof SecretAnswerRejectedError) {
              throw new ToolRefusal(`human-input response rejected: ${error.message}`, {
                cause: error,
              });
            }
            const vaultError = isVaultError(error) ? error : vaultErrorFromDatabase(error);
            if (vaultError) {
              const message = `human-input response rejected: ${vaultError.code}: ${vaultError.message}`;
              throw isVaultRefusalCode(vaultError.code)
                ? new ToolRefusal(message, { cause: error })
                : new Error(message, { cause: error });
            }
            throw error;
          }
          if (accepted.action === "not_found") {
            throw new ToolArgumentError("human-input request not found");
          }
          await publishDurableSessionEvents(
            deps.bus,
            grant.workspaceId,
            sessionId,
            accepted.events,
          );
          if (accepted.workflowWakeRevision !== null) {
            await deps.workflowClient.signalApprovalDecision({
              accountId: grant.accountId,
              workspaceId: grant.workspaceId,
              sessionId,
              eventId: accepted.events[0]?.id ?? requestId,
              workflowId: `session-${sessionId}`,
              workflowWakeRevision: accepted.workflowWakeRevision,
            });
          }
          if (accepted.action === "conflict") {
            throw new ToolRefusal("human-input request is not currently actionable");
          }
          if (accepted.action === "completed" && accepted.settledBy === "earlier_response") {
            // Lost the first-writer race (or the request had already expired
            // or been cancelled): a clear non-error result, so the agent does
            // not retry or assume its answer was used.
            const winner = accepted.request.respondedBy ?? "";
            const winnerPayload = accepted.event.payload as { respondedByKind?: unknown } | null;
            // The kind the winning response recorded; older rows fall back to
            // the responder string.
            const winnerKind =
              typeof winnerPayload?.respondedByKind === "string"
                ? winnerPayload.respondedByKind
                : winner.startsWith("agent_attempt:")
                  ? "agent_attempt"
                  : winner.startsWith("system:")
                    ? "system"
                    : "human";
            const answeredBy =
              accepted.request.status === "expired" || winnerKind === "system"
                ? "system"
                : winner === `agent_attempt:${context.callerAttemptId}`
                  ? "you"
                  : winnerKind === "agent_attempt"
                    ? "agent"
                    : winnerKind === "api"
                      ? "api"
                      : "person";
            const answeredByText =
              answeredBy === "person"
                ? "a person"
                : answeredBy === "agent"
                  ? "another agent"
                  : answeredBy === "api"
                    ? "an API client"
                    : answeredBy === "you"
                      ? "your earlier call"
                      : "the system";
            const state = accepted.request.status;
            return json(
              mcpMutationReceipt({
                operation: "session_human_input_respond",
                committed: true,
                outcome: "unchanged",
                changed: false,
                resource: { type: "session_human_input_request", id: requestId, state },
                relatedResources: [{ type: "session", id: sessionId }],
                timestamp: accepted.request.respondedAt ?? new Date().toISOString(),
                idempotency: { status: "applied" },
                facts: {
                  alreadyAnswered: true,
                  answeredBy,
                  outcome: accepted.request.response?.outcome ?? state,
                },
                warnings: [
                  state === "answered" || state === "skipped"
                    ? `Already ${state} by ${answeredByText}; this answer was not used. Do not answer again.`
                    : `This request is already ${state}; this answer was not used. Do not answer again.`,
                ],
                nextAction: { tool: "session_get", arguments: { sessionId } },
              }),
            );
          }
          return json(
            mcpMutationReceipt({
              operation: "session_human_input_respond",
              committed: true,
              outcome: accepted.action === "completed" ? "replayed" : "updated",
              changed: accepted.events.length > 0,
              resource: {
                type: "session_human_input_request",
                id: requestId,
                state: accepted.request.status,
              },
              relatedResources: [{ type: "session", id: sessionId }],
              timestamp: accepted.request.respondedAt ?? new Date().toISOString(),
              idempotency: {
                status: accepted.action === "completed" ? "replayed" : "applied",
              },
              facts: { outcome: accepted.request.response?.outcome ?? null },
              nextAction: { tool: "session_get", arguments: { sessionId } },
            }),
          );
        },
      );
    }

    server.registerTool(
      "set_other_session_title",
      {
        description: `Name a chat other than this one, by its session_id, or set its description and avatar. A title is a concise 3-7 word topic label with the same rules as set_session_title, unless the person gave the name. ${SESSION_PROFILE_TOOL_GUIDANCE}`,
        inputSchema: setOtherSessionTitleInput,
      },
      async ({ session_id, ...input }) => {
        await authorizeFirstPartySession(deps, grant, session_id, "session.title.write");
        await requireSession(deps.db, grant.workspaceId, session_id);
        return json(await setSessionProfileFromTool(deps, grant, session_id, input));
      },
    );

    server.registerTool(
      "session_set_model",
      {
        description:
          "Switch a session's model and reasoning effort for its future turns. Omit sessionId to switch this chat, for example when the person asks for a faster or smarter model: pick a sensible model from list_models, then tell them which model the chat uses now, that it applies from their next message, and that they can switch back by asking you or with the model chooser. Does not send a message, resume a paused session, wake an idle session, change latency mode, or rewrite already accepted turns/scheduled occurrences. Older queued turns keep their settings but cannot undo this choice when they start. Reuse the exact idempotencyKey for retries; session_get detail=full reads current effective defaults.",
        inputSchema: sessionSetModelInput,
      },
      async ({ sessionId: requestedSessionId, ...request }) => {
        const sessionId = requestedSessionId ?? callerSessionId;
        if (!sessionId) {
          return markToolRefusal({
            isError: true,
            content: [
              { type: "text" as const, text: "Pass the sessionId of the session to change." },
            ],
          });
        }
        const result = await setSessionModel(deps, grant, sessionId, request, "first_party_mcp");
        return json(
          mcpMutationReceipt({
            operation: "session_set_model",
            committed: true,
            outcome: result.replay ? "replayed" : "updated",
            changed: !result.replay,
            resource: { type: "session", id: sessionId },
            relatedResources: [
              { type: "session_command_receipt", id: result.receiptId },
              { type: "session_event", id: result.eventId },
            ],
            timestamp: result.timestamp,
            idempotency: { status: result.replay ? "replayed" : "applied" },
            facts: {
              model: result.model,
              reasoningEffort: result.reasoningEffort,
              latencyMode: result.latencyMode,
              effectiveFrom: result.effectiveFrom,
              // The turn that was waiting for subscription capacity continues on this model now.
              ...(result.releasedCapacityWaitTurnId
                ? { capacityWaitingTurnContinuesNow: result.releasedCapacityWaitTurnId }
                : {}),
            },
            nextAction: { tool: "session_get", arguments: { sessionId, detail: "full" } },
          }),
        );
      },
    );
  }
}
