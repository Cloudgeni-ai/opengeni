import * as z4 from "zod/v4";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  type AccessGrant,
  type FirstPartyMcpToolName,
  type Permission,
  SESSION_EVENT_RAW_DELTA_TYPES,
  type Session,
  SessionEventLatestClass,
  SessionEventPayloadMode,
  SessionEventReadDirection,
  SessionEventReadMode,
  SessionEventResultMode,
  SessionEventSemanticClass,
  SessionEventType,
  type SessionStatus,
  SetSessionTargetRequest,
  WORK_CLAIM_CANONICAL_KEY_MAX_BYTES,
  WORK_CLAIM_DISCOVERY_LIMIT,
  WORK_CLAIM_NAMESPACE_MAX_BYTES,
  WORK_DISCOVERY_QUERY_MAX_CHARS,
  WORK_DISCOVERY_RECENT_HOURS_MAX,
  type WorkClaimSubjectFilter,
  WorkClaimSubjectType,
  compactSessionEventResult,
  sessionEventLatestClassToSemanticClass,
  sessionMcpIncludesRelatedWork,
  sessionTargetContext,
  turnCompletedReply,
} from "@opengeni/contracts";
import {
  type AccessGrantAuthorization,
  type ApiRouteDeps,
  SessionAuthorizationDeniedError,
  requireLiveAgentAttemptAuthorization,
  requireSessionAuthorizationListScope,
  sessionWithEffectiveToolPolicy,
  workspaceSessionEffectiveToolsContext,
  workspaceSessionToolPolicyContext,
  withStoredToolCalls,
} from "@opengeni/core";
import {
  type SessionDiscoveryOrderBy,
  getSession,
  getSessionMcpMonitoringSummary,
  getSessionMessageOutcomeEvent,
  getSessionQueueMonitoringSummary,
  getSessionQueueSnapshot,
  getSessionSystemUpdateById,
  getSessionTurn,
  listSessionDiscoverySummaries,
  listSessionEventPage,
  projectSessionForRelatedAccess,
  requireSession,
  requireWorkspace,
  setSessionTargetContext,
} from "@opengeni/db";
import {
  COMMAND_OUTPUT_MAX_BYTES,
  getSessionBackgroundCommand,
  parseCommandOutputCursor,
  readSessionBackgroundCommandOutput,
} from "@opengeni/db/session-background-commands";
import { loadCodexSessionPointerProjection } from "../codex-session-pointers";
import { exactAgentAttemptClaims } from "../sandbox/agent-fleet-context";
import { observeWorkDiscovery, summarizeWorkDiscoveryRows } from "../work-discovery-observability";
import { completeChildReadSequences } from "./child-read-evidence";
import {
  COMMAND_READ_DEFAULT_SECONDS,
  COMMAND_READ_MAX_WAIT_SECONDS,
  COMMAND_WAIT_DEFAULT_SECONDS,
  COMMAND_WAIT_MAX_COMMANDS,
  readCommandWithWait,
  readCommandsWithWait,
} from "./command-read";
import { sessionMessageStatusSummary } from "./receipts";
import type { SessionAdminReach } from "./session-admin-access-tools";
import { registerSessionControlTools } from "./session-control-tools";
import { registerSessionCreateTool, type StartedChatTasks } from "./session-create-tool";
import {
  boundedSessionDiscoveryLimit,
  capSessionDiscoveryCompactPage,
  capSessionDiscoveryPage,
  decodeSessionDiscoveryCursor,
} from "./session-discovery";
import {
  addUnknownSessionEventTypeIssues,
  sessionEventAuditSelectorMessage,
  unknownSessionEventTypeMessage,
} from "./session-event-errors";
import {
  decodeSessionEventSearchCursor,
  encodeSessionEventSearchCursor,
} from "./session-event-search";
import { listWorkspaceIdToolInput, workspaceIdToolInput } from "./session-other-workspace";
import { type SessionToolHelpers, createSessionToolHelpers } from "./session-tool-helpers";
import {
  SESSION_EVENT_MCP_MAX_BYTES,
  boundSessionCompactDetailMcp,
  boundSessionDetailMcp,
  boundSessionEventCompactResult,
  boundSessionEventMcpPage,
} from "./session-view";
import {
  SESSION_WAIT_COMPLETION_EVENT_TYPES,
  SESSION_WAIT_DEFAULT_SECONDS,
  SESSION_WAIT_EVENTS_PER_TARGET,
  SESSION_WAIT_EVENT_TYPES,
  SESSION_WAIT_MAX_SECONDS,
  SESSION_WAIT_MAX_TARGETS,
  type SessionWaitResult,
  sessionWaitChangeEventMatches,
  sessionWaitCompletionEventMatches,
  waitForSessionChanges,
  withOwnPendingUpdateKinds,
} from "./session-wait";
import { ToolArgumentError, ToolRefusal } from "./tool-refusal";
import {
  type JsonResult,
  SESSION_DISCOVERY_PREVIEW_MAX_BYTES,
  authorizeFirstPartySession,
  normalizeSessionDiscoveryRevision,
} from "./tool-support";

// Keep pathological raw MCP payloads away from Unicode normalization while
// leaving the shared DB normalizer authoritative for the exact post-NFKC
// code-point limit. The multiplier admits supplementary-plane characters,
// decomposed forms, and ordinary whitespace folding without reopening the
// API-wide request-body ceiling for this 200-code-point field.
const MCP_DISCOVERY_QUERY_MAX_UTF16_CODE_UNITS = WORK_DISCOVERY_QUERY_MAX_CHARS * 8;

const sessionMessageStatusInput = { sessionId: z4.string().uuid(), updateId: z4.string().uuid() };

const sessionTargetSetInput = SetSessionTargetRequest.shape;

function registerSessionTargetTools(
  server: McpServer,
  deps: ApiRouteDeps,
  grant: AccessGrant,
  can: (permission: Permission) => boolean,
  callerSessionId: string | null,
  json: JsonResult,
): void {
  if (callerSessionId && can("sessions:read")) {
    server.registerTool(
      "session_target_get",
      {
        description:
          "Read this conversation's optional selected session. Selection is context, not permission to send, steer, resume or transfer a call. Access is checked live; clear an unavailable target with session_target_set(sessionId=null).",
        inputSchema: {},
      },
      async () => {
        await authorizeFirstPartySession(deps, grant, callerSessionId, "session.read");
        const own = await getSession(deps.db, grant.workspaceId, callerSessionId);
        if (!own) throw new Error("Calling session is unavailable");
        const target = sessionTargetContext(own.metadata);
        if (target.sessionId) {
          try {
            await authorizeFirstPartySession(deps, grant, target.sessionId, "session.read");
          } catch (error) {
            if (!(error instanceof SessionAuthorizationDeniedError)) throw error;
            return json({
              version: target.version,
              sessionId: null,
              unavailable: true,
              selectionOnly: true,
            });
          }
          const selected = await getSession(deps.db, grant.workspaceId, target.sessionId);
          if (!selected) throw new ToolRefusal("Selected session is unavailable");
          return json({ ...target, title: selected.title, selectionOnly: true });
        }
        return json({ ...target, title: null, selectionOnly: true });
      },
    );
    server.registerTool(
      "session_message_status",
      {
        description:
          "Follow the exact update ID returned by session_queue_message or session_steer. Returns a plain summary, delivery state (pending until the target gets it), the turn that read it and an exact outcome read when present; acceptance or another turn finishing is not completion. Never resends. Use session_wait for changes, then read again. A paused pending target requires an explicitly authorized resume; do not silently steer it.",
        inputSchema: sessionMessageStatusInput,
      },
      async ({ sessionId, updateId }) => {
        await authorizeFirstPartySession(deps, grant, sessionId, "session.events.read");
        const update = await getSessionSystemUpdateById(
          deps.db,
          grant.workspaceId,
          sessionId,
          updateId,
        );
        if (
          !update ||
          update.sourceId !== callerSessionId ||
          !["agent_message", "agent_steer_instruction"].includes(update.kind)
        )
          throw new ToolArgumentError("Message receipt not found for this caller and target");
        const turn = update.deliveredTurnId
          ? await getSessionTurn(deps.db, grant.workspaceId, update.deliveredTurnId)
          : null;
        if (turn && turn.sessionId !== sessionId) throw new Error("Message receipt turn mismatch");
        const outcome = turn
          ? await getSessionMessageOutcomeEvent(
              deps.db,
              grant.workspaceId,
              sessionId,
              turn.id,
              turn.executionGeneration,
            )
          : null;
        await authorizeFirstPartySession(deps, grant, sessionId, "session.events.read");
        return json({
          summary: sessionMessageStatusSummary({
            kind: update.kind as "agent_message" | "agent_steer_instruction",
            state: update.state,
            deliveredAt: update.deliveredAt,
            hasOutcome: outcome !== null,
          }),
          sessionId,
          updateId,
          delivery: update.state,
          turnId: turn?.id ?? null,
          turnStatus: turn?.status ?? null,
          outcome: outcome ? { type: outcome.type, sequence: outcome.sequence } : null,
          nextAction: outcome
            ? {
                tool: "session_events",
                arguments: {
                  sessionId,
                  ...(outcome.type === "turn.cancelled" || outcome.type === "turn.superseded"
                    ? {
                        view: "debug",
                        includeTypes: [outcome.type],
                        payloadMode: "full",
                      }
                    : { view: "results" }),
                  after: outcome.sequence - 1,
                  before: outcome.sequence + 1,
                  limit: 1,
                },
              }
            : { tool: "session_get", arguments: { sessionId } },
        });
      },
    );
    if (can("sessions:control"))
      server.registerTool(
        "session_target_set",
        {
          description:
            "Select an accessible session as conversational context, or clear with sessionId=null. Read session_target_get first and pass its version. Does not dispatch work, change authority or transfer/restart voice. Keep the same operationId for an exact retry.",
          inputSchema: sessionTargetSetInput,
        },
        async (request) => {
          await authorizeFirstPartySession(
            deps,
            grant,
            callerSessionId,
            "session.first_party_mcp.call",
          );
          const claims = exactAgentAttemptClaims(grant);
          if (!claims || claims.sessionId !== callerSessionId)
            throw new Error("Exact caller attempt required");
          return json(
            await setSessionTargetContext(deps.db, {
              workspaceId: grant.workspaceId,
              actor: { type: "agent_attempt", ...claims },
              request,
              authorizeTarget: async (db, sessionId) => {
                await authorizeFirstPartySession({ ...deps, db }, grant, sessionId, "session.read");
              },
            }),
          );
        },
      );
  }
}

const sessionsListInput = {
  limit: z4.number().int().positive().max(100).optional(),
  cursor: z4.string().max(512).optional(),
  detail: z4
    .enum(["compact", "full"])
    .optional()
    .describe(
      "compact (default) omits empty diagnostics but retains positive descendant attention counts and incomplete-tree loss facts; full restores the legacy bounded rows and pagination diagnostics.",
    ),
  includeRelatedWork: z4.boolean().optional(),
  includeLastMessage: z4.boolean().optional(),
  orderBy: z4.enum(["createdAt", "updatedAt", "relevance"]).optional(),
  updatedAfter: z4.string().max(64).optional(),
  query: z4.string().max(MCP_DISCOVERY_QUERY_MAX_UTF16_CODE_UNITS).optional(),
  statuses: z4
    .array(
      z4.enum([
        "queued",
        "running",
        "idle",
        "requires_action",
        "recovering",
        "waiting_capacity",
        "failed",
        "cancelled",
      ]),
    )
    .max(8)
    .optional(),
  activeOnly: z4.boolean().optional(),
  mineOnly: z4
    .boolean()
    .optional()
    .describe(
      "true keeps only sessions you started or prompted, with their child sessions. Keep unchanged when paging.",
    ),
  visibility: z4
    .enum(["private", "workspace"])
    .optional()
    .describe(
      "private: only you can see it; workspace: shared with everyone. Keep unchanged when paging.",
    ),
  originSiteId: z4
    .string()
    .uuid()
    .optional()
    .describe(
      "Conversations created through this app, regardless of their project. Keep unchanged when paging.",
    ),
  recentHours: z4.number().int().positive().max(WORK_DISCOVERY_RECENT_HOURS_MAX).optional(),
  projectId: z4
    .string()
    .uuid()
    .nullable()
    .optional()
    .describe(
      "Filter by workspace project; null selects unfiled sessions. Keep unchanged when paging.",
    ),
  rootSessionId: z4.string().uuid().optional(),
  parentSessionId: z4.string().uuid().nullable().optional(),
  subject: z4
    .object({
      namespace: z4.string().min(1).max(WORK_CLAIM_NAMESPACE_MAX_BYTES),
      type: WorkClaimSubjectType,
      canonicalKey: z4.string().min(1).max(WORK_CLAIM_CANONICAL_KEY_MAX_BYTES),
    })
    .strict()
    .optional(),
  claimLimit: z4.number().int().positive().max(WORK_CLAIM_DISCOVERY_LIMIT).optional(),
  workspaceId: listWorkspaceIdToolInput(),
};

const sessionGetInput = {
  sessionId: z4
    .string()
    .uuid()
    .optional()
    .describe(
      "Omit only to read the authenticated current agent session, never its parent or root. Sessionless callers must provide an explicit ID.",
    ),
  detail: z4.enum(["compact", "full"]).optional(),
  workspaceId: workspaceIdToolInput(),
};

const sessionEventsInput = {
  sessionId: z4.string().uuid(),
  view: z4.enum(["conversation", "results", "tools", "debug"]).optional(),
  query: z4
    .string()
    .min(1)
    .max(200)
    .optional()
    .describe(
      "Literal, case-insensitive search of user/assistant messages, newest first: each matching message's sequence and a snippet. Read around one with before/after.",
    ),
  cursor: z4.string().max(4096).optional(),
  callId: z4.string().max(512).optional(),
  toolName: z4
    .string()
    .min(1)
    .max(256)
    .optional()
    .describe(
      "Exact tool name; selects calls in view=tools. With includeOutput=true each call carries its result.",
    ),
  includeArguments: z4.boolean().optional(),
  includeOutput: z4.boolean().optional(),
  after: z4.number().int().nonnegative().optional(),
  before: z4.number().int().positive().optional(),
  limit: z4
    .number()
    .int()
    .positive()
    .optional()
    .describe("Page size, 1–50 for conversation/results/tools. Continuations preserve it."),
  direction: z4.enum(SessionEventReadDirection.options).optional(),
  mode: z4.enum(SessionEventReadMode.options).optional(),
  payloadMode: z4.enum(SessionEventPayloadMode.options).optional(),
  resultMode: z4.enum(SessionEventResultMode.options).optional(),
  includeTypes: z4
    .array(z4.string())
    .max(100)
    .superRefine((values, context) =>
      addUnknownSessionEventTypeIssues(
        values,
        (value) => SessionEventType.safeParse(value).success,
        (issue) => context.addIssue(issue),
      ),
    )
    .describe(
      "Debug audit event types, e.g. turn.completed, user.message, agent.message.completed, agent.toolCall.output. Validated against the canonical event-type registry.",
    )
    .optional(),
  excludeTypes: z4
    .array(z4.string())
    .max(100)
    .superRefine((values, context) =>
      addUnknownSessionEventTypeIssues(
        values,
        (value) => SessionEventType.safeParse(value).success,
        (issue) => context.addIssue(issue),
      ),
    )
    .describe(
      "Debug audit event types to exclude; validated against the canonical event-type registry.",
    )
    .optional(),
  includeClasses: z4
    .array(z4.enum(SessionEventSemanticClass.options))
    .max(SessionEventSemanticClass.options.length)
    .optional(),
  excludeClasses: z4
    .array(z4.enum(SessionEventSemanticClass.options))
    .max(SessionEventSemanticClass.options.length)
    .optional(),
  latest: z4.enum(SessionEventLatestClass.options).optional(),
  workspaceId: workspaceIdToolInput(),
};

const commandReadPaging = {
  cursor: z4.string().max(128).optional(),
  waitSeconds: z4.number().int().min(0).max(COMMAND_READ_MAX_WAIT_SECONDS).optional(),
  maxOutputBytes: z4.number().int().min(4).max(COMMAND_OUTPUT_MAX_BYTES).optional(),
};

const commandReadInput = { commandId: z4.string().uuid(), ...commandReadPaging };

const commandWaitInput = {
  commandId: z4.string().uuid().optional(),
  commandIds: z4.array(z4.string().uuid()).min(1).max(COMMAND_WAIT_MAX_COMMANDS).optional(),
  waitFor: z4.enum(["all", "any"]).optional(),
  cursors: z4.array(z4.string().max(128)).max(COMMAND_WAIT_MAX_COMMANDS).optional(),
  ...commandReadPaging,
};

const sessionWaitInput = {
  targets: z4
    .array(
      z4.object({
        sessionId: z4.string().uuid(),
        afterSequence: z4.number().int().nonnegative(),
      }),
    )
    .min(1)
    .max(SESSION_WAIT_MAX_TARGETS),
  includeOwnPendingUpdates: z4
    .boolean()
    .optional()
    .describe("Also return when your own session has pending machine input (default true)."),
  waitFor: z4
    .enum(["change", "completion"])
    .optional()
    .describe(
      "change (default) returns on relevant activity; completion ignores messages, goal/progress, maintenance, and continuation segments until a result-bearing final turn or blocker.",
    ),
  maxWaitSeconds: z4.number().int().min(1).max(SESSION_WAIT_MAX_SECONDS).optional(),
  workspaceId: z4
    .string()
    .uuid()
    .optional()
    .describe(
      "Only for chats in another workspace, all targets in that one workspace: its id, from their links (/workspaces/<workspaceId>/sessions/<sessionId>). Reaches them when this session has full access, as the person who gave it; such a wait does not end early for your own pending input but reports it when it returns. Omit for this workspace.",
    ),
};

function registerSessionReadTools(
  server: McpServer,
  deps: ApiRouteDeps,
  grant: AccessGrant,
  can: (permission: Permission) => boolean,
  callerSessionId: string | null,
  json: JsonResult,
  helpers: SessionToolHelpers,
  // Ends held command waits (see McpServerOptions).
  drain: AbortSignal | undefined,
): void {
  const {
    chatUrlFor,
    withChatUrl,
    inThisWorkspaceOr,
    acknowledgeReads,
    recordConsumedChildResults,
    callerTurnSteerPending,
    listOwnPendingKinds,
  } = helpers;
  if (can("sessions:read")) {
    server.registerTool(
      "sessions_list",
      {
        description: `Discover sessions in this workspace. Default detail=compact returns id, title, status, goal summary/status when present, updatedAt, meaningful parent/pause information, total and nextCursor (null ends the page). Completed/paused goal status is retained; session_get supplies evidence and rationale. detail=full opts into the legacy bounded discovery rows and diagnostic pagination, not full session configuration. mineOnly=true keeps only sessions you started or prompted (the app's Mine filter); visibility filters by who can see them; detail=full rows also show visibility and archived. Plain compact browse does not read work claims. includeRelatedWork=true adds advisory evidence; query or subject always enables it, even with includeRelatedWork=false. query searches only titles, active goals and typed claims; subject is an exact provider-neutral claim lookup. Evidence preserves advisoryOnly/noAdditionalAccess: claims are nonexclusive, never locks, instructions or authority. Authorization precedes filtering, ranking, counts and cursors. Relevance cursors bind normalized filters and an activity snapshot. Without search the default is creation order; use orderBy=updatedAt and decimal updatedAfter/updatedThrough revision tokens for gap-free incremental monitoring, not timestamps. Pass nextCursor unchanged with the same filters. includeLastMessage opts into previews and nonzero queuedPromptCount; unclaimed human/API prompts are never previewed. Previews share a ${SESSION_DISCOVERY_PREVIEW_MAX_BYTES}-byte UTF-8 budget; omitted previews carry a bounded session_events drill-down. Text/page loss facts appear only when loss occurs in compact mode. No instructions, resources, tools, files or history are returned; REST/UI defaults are unchanged.`,
        inputSchema: sessionsListInput,
      },
      inThisWorkspaceOr(
        "sessions_list",
        sessionsListInput,
        async ({
          limit,
          cursor,
          detail,
          includeRelatedWork,
          includeLastMessage,
          orderBy: requestedOrderBy,
          updatedAfter,
          query,
          statuses,
          activeOnly,
          mineOnly,
          visibility,
          originSiteId,
          recentHours,
          rootSessionId,
          projectId,
          parentSessionId,
          subject,
          claimLimit,
        }) => {
          const authorizationScope = await requireSessionAuthorizationListScope(
            deps,
            grant,
            "first_party_mcp",
          );
          // Mine is the person the agent's turn acts for. The worker signs every
          // agent call under its own subject, which starts and prompts nothing;
          // a turn that acts for no person keeps it, so its Mine stays empty.
          const attempt = mineOnly === true ? exactAgentAttemptClaims(grant) : null;
          const mineSubjectId = attempt
            ? ((await requireLiveAgentAttemptAuthorization(deps.db, grant, attempt.sessionId))
                .initiatingHumanSubjectId ?? grant.subjectId)
            : grant.subjectId;
          const startedAtMs = performance.now();
          const mode = subject ? "subject" : query?.trim() ? "query" : "browse";
          const metricAuthorizationScope =
            authorizationScope?.kind === "scoped" ? "scoped" : "workspace";
          const decodedCursor = cursor ? decodeSessionDiscoveryCursor(cursor) : undefined;
          const relevanceRequested = Boolean(query?.trim() || subject);
          const relatedWorkRequested = sessionMcpIncludesRelatedWork({
            detail,
            includeRelatedWork,
            query,
            subject,
          });
          try {
            const orderBy: SessionDiscoveryOrderBy =
              requestedOrderBy ??
              decodedCursor?.orderBy ??
              (relevanceRequested ? "relevance" : "createdAt");
            if (decodedCursor && decodedCursor.orderBy !== orderBy) {
              throw new ToolArgumentError("sessions_list cursor order does not match orderBy");
            }
            const normalizedUpdatedAfter =
              updatedAfter !== undefined
                ? normalizeSessionDiscoveryRevision(updatedAfter, "updatedAfter")
                : (decodedCursor?.updatedAfter ?? undefined);
            if (normalizedUpdatedAfter !== undefined && orderBy !== "updatedAt") {
              throw new ToolArgumentError("sessions_list updatedAfter requires orderBy=updatedAt");
            }
            if (decodedCursor && decodedCursor.updatedAfter !== (normalizedUpdatedAfter ?? null)) {
              throw new ToolArgumentError("sessions_list cursor does not match updatedAfter");
            }
            const page = await listSessionDiscoverySummaries(deps.db, grant.workspaceId, {
              limit: boundedSessionDiscoveryLimit(limit),
              ...(decodedCursor ? { cursor: decodedCursor } : {}),
              includeLastMessage: includeLastMessage === true,
              orderBy,
              ...(normalizedUpdatedAfter ? { updatedAfter: normalizedUpdatedAfter } : {}),
              ...(query?.trim() ? { query } : {}),
              ...(statuses ? { statuses: statuses as SessionStatus[] } : {}),
              activeOnly: activeOnly === true,
              ...(mineOnly === true ? { mineOnly: true } : {}),
              ...(visibility ? { visibility } : {}),
              ...(originSiteId ? { originSiteId } : {}),
              ...(recentHours !== undefined ? { recentHours } : {}),
              ...(rootSessionId ? { rootSessionId } : {}),
              ...(projectId !== undefined ? { channelId: projectId } : {}),
              ...(parentSessionId !== undefined ? { parentSessionId } : {}),
              ...(subject ? { subject: subject as WorkClaimSubjectFilter } : {}),
              ...(claimLimit !== undefined ? { claimLimit } : {}),
              includeWorkDiscovery: relatedWorkRequested,
              subjectId: grant.subjectId,
              ...(mineOnly === true ? { mineSubjectId } : {}),
              ...(authorizationScope ? { authorizationScope } : {}),
            });
            const result =
              detail === "full"
                ? capSessionDiscoveryPage(page, includeLastMessage === true, {
                    chatUrl: chatUrlFor,
                  })
                : capSessionDiscoveryCompactPage(page, {
                    includeLastMessage: includeLastMessage === true,
                    includeRelatedWork: relatedWorkRequested,
                    chatUrl: chatUrlFor,
                  });
            observeWorkDiscovery(deps.observability, {
              surface: "first_party_mcp",
              mode,
              outcome: result.sessions.length === 0 ? "empty" : "ok",
              authorizationScope: metricAuthorizationScope,
              durationMs: performance.now() - startedAtMs,
              responseBytes: Buffer.byteLength(JSON.stringify(result, null, 2), "utf8"),
              ...summarizeWorkDiscoveryRows(result.sessions),
            });
            return json(result);
          } catch (error) {
            observeWorkDiscovery(deps.observability, {
              surface: "first_party_mcp",
              mode,
              outcome: "error",
              authorizationScope: metricAuthorizationScope,
              durationMs: performance.now() - startedAtMs,
              responseBytes: 0,
              resultCount: 0,
              overlapCount: 0,
              matchCounts: {},
            });
            throw error;
          }
        },
      ),
    );

    server.registerTool(
      "session_get",
      {
        description:
          "Get an authorized session. Omit sessionId to read only the authenticated current agent session (a child reads itself, never its parent or root); sessionless/operator callers must provide an explicit ID. Both forms retain live-attempt and target authorization checks. Default detail=compact returns status, goal (including completion evidence or pause rationale), latest recorded goal progress, meaningful pause/wait state, queue counts, active turn and snapshot lastSequence. Queued status and updatedAt are not proof of execution; inspect the active turn and durable results. An unchanged snapshot is not new evidence of a child's progress: do not poll it between session_wait calls as a ritual. For a long or uncertain child wait, call wait_for_input instead; no preliminary snapshot or short wait is required. Its terminal result wakes you and carries its final answer (payload.finalAnswer). Meaningful user/task/Skill monitoring cadences remain supported. Goal completion is not a terminal child result: join with session_wait waitFor=completion from the last consumed event cursor (0 if none), not this snapshot lastSequence, which may already include an unread completion. For an already-settled child, retrieve its result-bearing completion with session_events or join from the last consumed cursor. Use detail=full for the legacy bounded configuration including resources, persisted tool refs and effectiveToolPolicy. Full mode is configuration, not a substitute for compact goal/progress facts. Self reads inspect session state, not conversation history, which is supplied directly. Text loss is explicit; REST/UI defaults are unchanged.",
        inputSchema: sessionGetInput,
      },
      inThisWorkspaceOr(
        "session_get",
        sessionGetInput,
        async ({ sessionId: requestedSessionId, detail }) => {
          const sessionId = requestedSessionId ?? exactAgentAttemptClaims(grant)?.sessionId;
          if (sessionId === undefined) {
            throw new ToolArgumentError(
              "session_get requires an explicit sessionId without authenticated current agent session context",
            );
          }
          const authorization = await authorizeFirstPartySession(
            deps,
            grant,
            sessionId,
            "session.read",
          );
          const session = await getSession(deps.db, grant.workspaceId, sessionId);
          if (!session) {
            throw new ToolArgumentError("session not found");
          }
          const queue = await (
            detail === "full" ? getSessionQueueSnapshot : getSessionQueueMonitoringSummary
          )(deps.db, grant.workspaceId, sessionId);
          const projected = projectSessionForRelatedAccess(
            {
              ...session,
              effectiveControl: queue?.effectiveControl ?? session.effectiveControl,
            },
            authorization?.relatedSessionAccess ?? "root",
          );
          if (detail !== "full") {
            return json(
              withChatUrl(
                boundSessionCompactDetailMcp(
                  projected,
                  await getSessionMcpMonitoringSummary(deps.db, grant.workspaceId, sessionId),
                  queue,
                ),
                sessionId,
              ),
            );
          }
          return json(
            withChatUrl(
              boundSessionDetailMcp(
                await withMcpEffectivePolicy(
                  deps,
                  grant.workspaceId,
                  grant.subjectId,
                  // The Codex pointers by cutover disposition, as REST shows them.
                  (
                    await loadCodexSessionPointerProjection(deps.db, grant.workspaceId, [projected])
                  )(projected),
                ),
              ),
              sessionId,
            ),
          );
        },
      ),
    );

    server.registerTool(
      "session_events",
      {
        description:
          "Read session history. Default view=conversation returns roughly ten complete user/assistant messages, including completed commentary, in a 16 KiB envelope; no token deltas or execution records. To reread a whole conversation, page through this default view with nextCursor and keep notes outside your context (for example a scratch file); do not pull view=tools, view=debug or raw events for that. Prefer fewer complete messages; a single oversized message has fragment offsets and a lossless nextCursor continuation over retained source text, including large legacy rows. Fragment unit is codepoint for plain text or utf16 for codec text; pass the opaque v2 cursor unchanged (v1 cursors must restart). Pass cursor=nextCursor with sessionId, omitting other selectors; it preserves the view, detail, direction and page size. Copy nextCursor byte-for-byte, never retype or build one; when you cannot, repeat the call with before=nextBefore (or after=nextAfter) instead. limit is 1–50 for content views; larger values are rejected. after/nextAfter and before/nextBefore only change position, never view or detail; use nextCursor when present to avoid skipping a message fragment. view=results returns final turn answers and actionable outcomes without duplicate message-completion text. view=tools returns compact call/result identities; toolName finds exact named calls across retained history. includeArguments/includeOutput opt into one text or JSON-encoded value, and callId selects an exact call (sparse scans can return an empty advancing page). toolName with includeOutput=true returns each named call with its result, limit 1-3 (default 1, the newest unless direction=after). sourceExact=false and sourceOmitted identify oversized structured values that were omitted, never partial JSON presented as complete; scalar text remains resumable. Conversation/results/tools omit never-claimed human/API prompts and stale duplicate events. view=debug exposes the existing authorized audit query with explicit type/class filters, mode=monitoring|forensic and payloadMode=none|summary|full; raw deltas and never-claimed prompts require mode=forensic. Explicit legacy audit selectors remain supported without view. latest is an exclusive semantic-class lookup; resultMode=compact requires latest. No read observes commands or changes append-only history. REST behavior is unchanged.",
        inputSchema: sessionEventsInput,
      },
      inThisWorkspaceOr(
        "session_events",
        sessionEventsInput,
        async (
          {
            sessionId,
            view,
            query,
            cursor,
            callId,
            toolName,
            includeArguments,
            includeOutput,
            after,
            before,
            limit,
            direction: requestedDirection,
            mode: requestedMode,
            payloadMode: requestedPayloadMode,
            resultMode: requestedResultMode,
            includeTypes: requestedIncludeTypes,
            excludeTypes: requestedExcludeTypes,
            includeClasses,
            excludeClasses,
            latest,
          },
          extra,
        ) => {
          await authorizeFirstPartySession(deps, grant, sessionId, "session.events.read");
          // Keep the model schema compact without weakening either MCP validation
          // or direct adapter calls: the canonical registry owns accepted types.
          const canonicalType = (type: string) => {
            const parsed = SessionEventType.safeParse(type);
            if (!parsed.success) throw new ToolArgumentError(unknownSessionEventTypeMessage(type));
            return parsed.data;
          };
          const includeTypes = requestedIncludeTypes?.map(canonicalType);
          const excludeTypes = requestedExcludeTypes?.map(canonicalType);
          const latestClass =
            latest === undefined ? undefined : sessionEventLatestClassToSemanticClass(latest);
          if (requestedResultMode === "compact" && latestClass === undefined) {
            throw new ToolArgumentError("resultMode=compact requires latest");
          }
          await requireSession(deps.db, grant.workspaceId, sessionId);
          const searchCursor = cursor !== undefined ? decodeSessionEventSearchCursor(cursor) : null;
          if (query !== undefined || searchCursor) {
            if (searchCursor && query !== undefined && query !== searchCursor.query)
              throw new ToolArgumentError(
                "cursor continues a search for a different query; repeat the call without cursor.",
              );
            const search = searchCursor ?? {
              query: query!,
              order: requestedDirection === "after" ? ("oldest" as const) : ("newest" as const),
              limit: Math.min(50, limit ?? 10),
            };
            const innerCursor = searchCursor ? searchCursor.inner : cursor;
            const { searchSessionMessagesInReadableSession, SessionMessageSearchCursorError } =
              await import("@opengeni/db");
            const found = await searchSessionMessagesInReadableSession(
              deps.db,
              grant.workspaceId,
              sessionId,
              {
                query: search.query,
                order: search.order,
                limit: search.limit,
                ...(innerCursor !== undefined ? { cursor: innerCursor } : {}),
              },
              { signal: extra.signal },
            ).catch((error: unknown) => {
              if (error instanceof SessionMessageSearchCursorError)
                throw new ToolArgumentError(
                  "cursor is not a nextCursor of this search; repeat the call without cursor.",
                );
              throw error;
            });
            return json({
              matches: found.matches.map((match) => ({
                sequence: match.sequence,
                role: match.role,
                snippet: match.snippet.text,
              })),
              nextCursor: found.nextCursor
                ? encodeSessionEventSearchCursor({ ...search, inner: found.nextCursor })
                : null,
            });
          }
          const auditRequested = [
            requestedMode,
            requestedPayloadMode,
            requestedResultMode,
            includeTypes,
            excludeTypes,
            includeClasses,
            excludeClasses,
            latest,
          ].some((value) => value !== undefined);
          if (
            ((view !== undefined && view !== "debug") || cursor !== undefined) &&
            auditRequested
          ) {
            throw new ToolArgumentError(
              sessionEventAuditSelectorMessage({
                sessionId,
                view,
                cursor,
                audit: {
                  mode: requestedMode,
                  payloadMode: requestedPayloadMode,
                  resultMode: requestedResultMode,
                  includeTypes,
                  excludeTypes,
                  includeClasses,
                  excludeClasses,
                  latest,
                },
                position: { after, before, direction: requestedDirection, limit },
              }),
            );
          }
          if (view !== "debug" && !auditRequested) {
            const { readSessionEventView } = await import("./session-event-view");
            const { listSessionEventSlices } = await import("@opengeni/db/session-event-slices");
            const page = await readSessionEventView(
              {
                sessionId,
                view,
                cursor,
                callId,
                toolName,
                includeArguments,
                includeOutput,
                after,
                before,
                direction: requestedDirection,
                limit,
              },
              (options) =>
                withStoredToolCalls(
                  deps,
                  "agent_event_read",
                  () =>
                    listSessionEventSlices(
                      deps.db,
                      grant.workspaceId,
                      sessionId,
                      options,
                      (legacyOptions) =>
                        listSessionEventPage(deps.db, grant.workspaceId, sessionId, legacyOptions),
                    ),
                  (slices) =>
                    slices.events.filter((event) =>
                      event.type === "agent.toolCall.output"
                        ? options.includeOutput
                        : options.includeArguments,
                    ),
                ),
            );
            const consumed = [{ sessionId, sequences: completeChildReadSequences(page) }];
            await acknowledgeReads(consumed);
            await recordConsumedChildResults(consumed, extra);
            return json(page);
          }
          if (
            cursor !== undefined ||
            callId !== undefined ||
            toolName !== undefined ||
            includeArguments !== undefined ||
            includeOutput !== undefined
          ) {
            throw new ToolArgumentError(
              `cursor/callId/toolName/includeArguments/includeOutput require a non-debug view; view=debug pages with after/before. Use ${JSON.stringify(
                callId === undefined &&
                  toolName === undefined &&
                  includeArguments === undefined &&
                  includeOutput === undefined
                  ? { sessionId, cursor: "<nextCursor, unchanged>" }
                  : {
                      sessionId,
                      view: "tools",
                      ...(callId !== undefined ? { callId } : {}),
                      ...(toolName !== undefined ? { toolName } : {}),
                      ...(includeArguments !== undefined ? { includeArguments } : {}),
                      ...(includeOutput !== undefined ? { includeOutput } : {}),
                    },
              )} instead.`,
            );
          }
          if (
            latest &&
            [includeTypes, excludeTypes, includeClasses, excludeClasses].some(
              (filter) => filter !== undefined,
            )
          ) {
            throw new ToolArgumentError("latest cannot be combined with event filters");
          }
          const mode = requestedMode ?? "monitoring";
          const direction = latestClass
            ? "before"
            : (requestedDirection ??
              (before !== undefined ? "before" : after !== undefined ? "after" : "before"));
          const payloadMode =
            requestedResultMode === "compact"
              ? "full"
              : (requestedPayloadMode ?? (mode === "monitoring" ? "summary" : "full"));
          const dbPage = await withStoredToolCalls(
            deps,
            "agent_event_read",
            () =>
              listSessionEventPage(deps.db, grant.workspaceId, sessionId, {
                after: after ?? 0,
                ...(before !== undefined ? { before } : {}),
                direction,
                limit: latestClass ? 1 : boundedSessionEventMcpLimit(limit),
                payloadMode,
                includeTypes: includeTypes ?? [],
                excludeTypes: excludeTypes ?? [],
                includeClasses: latestClass ? [latestClass] : (includeClasses ?? []),
                excludeClasses: excludeClasses ?? [],
                ...(mode === "monitoring"
                  ? { defaultExcludeTypes: SESSION_EVENT_RAW_DELTA_TYPES }
                  : {}),
                ...(mode === "monitoring" ? { excludeUnclaimedHumanPrompts: true } : {}),
                ...(latestClass ? { authoritativeLatest: true } : {}),
                maxBytes: SESSION_EVENT_MCP_MAX_BYTES * 4,
              }),
            (page) => (payloadMode === "full" ? page.events : []),
          );
          if (requestedResultMode === "compact") {
            const event = dbPage.events[0];
            const result = event
              ? boundSessionEventCompactResult(
                  compactSessionEventResult(
                    event,
                    latestClass!,
                    dbPage.coveredSequence ?? {
                      first: event.sequence,
                      last: event.sequence,
                    },
                  ),
                )
              : null;
            // The compact text of a turn that ended waiting for input is its
            // empty output, never the reply its human's message received, so
            // returning it is not proof of reading that reply.
            if (
              result &&
              event &&
              ["turn.completed", "agent.message.completed"].includes(result.type) &&
              turnCompletedReply(event.payload) === null &&
              !result.truncation.truncated &&
              dbPage.fullPayloadsExact
            ) {
              const consumed = [{ sessionId, sequences: [result.sequence] }];
              await acknowledgeReads(consumed);
              await recordConsumedChildResults(consumed, extra);
            }
            return json(result);
          }
          const page = boundSessionEventMcpPage({
            events: dbPage.events,
            mode,
            payloadMode,
            direction,
            sourceHasMore: dbPage.hasMore,
            sourceTruncatedBy: dbPage.truncatedBy,
            after: after ?? 0,
            before: before ?? null,
          });
          if (
            payloadMode === "full" &&
            dbPage.fullPayloadsExact &&
            !page.truncation?.reasons.includes("model_payload")
          ) {
            const consumed = [{ sessionId, sequences: page.events.map((event) => event.sequence) }];
            await acknowledgeReads(consumed);
            await recordConsumedChildResults(consumed, extra);
          }
          return json(page);
        },
      ),
    );

    server.registerTool(
      "session_wait",
      {
        description: `Wait once for durable session changes, your pending machine input, or maxWaitSeconds (default ${SESSION_WAIT_DEFAULT_SECONDS}, max ${SESSION_WAIT_MAX_SECONDS}). This is an optional in-turn execution wait, not a prerequisite for wait_for_input. Pass targets with sessionId and afterSequence: the last consumed cursor, or 0. Never substitute session_get.lastSequence, which may include an unread completion. waitFor=change returns on turn lifecycle, settled answers, terminal commands, blockers, goal facts, or session control. waitFor=completion joins a child result: only a result-bearing final turn or blocker qualifies, not commentary, goal.completed, background commands, maintenance turns, or continuation segments. Neither mode wakes on raw deltas, progress commentary, or tool receipts. Each target contains up to ${SESSION_WAIT_EVENTS_PER_TARGET} bounded summaries, latestSequence (the next afterSequence), and hasMore. For omitted rows use session_events view=results after=latestSequence for final outcomes, or view=debug with explicit filters for diagnostics; the default conversation view does not contain execution records. Byte limits can leave events=[] with hasMore=true. ownPendingUpdates > 0 means input will arrive when your next turn is claimed: finish this turn, or use includeOwnPendingUpdates=false to keep waiting. timedOut=true means no matching change; liveFanout=false means the deadline re-check supplied durable truth without the live bus. Do not immediately repeat a timeout without new evidence; an unchanged session_get snapshot between waits is not new evidence. For long or uncertain waits, including a child that needs minutes, call wait_for_input once and end the turn: the child's terminal result wakes you and carries its final answer (payload.finalAnswer). Use meaningful user/task/Skill monitoring cadences when needed; an out-of-turn wait may span hours or days within its own limits.`,
        inputSchema: sessionWaitInput,
      },
      inThisWorkspaceOr(
        "session_wait",
        sessionWaitInput,
        async ({ targets, includeOwnPendingUpdates, waitFor, maxWaitSeconds }, extra) => {
          const distinct = new Set(targets.map((target) => target.sessionId));
          if (distinct.size !== targets.length) {
            throw new ToolArgumentError("session_wait targets must name distinct sessions");
          }
          // Authorize and resolve every target exactly as session_events does,
          // before any live-fanout subscription exists for it.
          for (const target of targets) {
            await authorizeFirstPartySession(deps, grant, target.sessionId, "session.events.read");
            await requireSession(deps.db, grant.workspaceId, target.sessionId);
          }
          const ownSessionId = includeOwnPendingUpdates === false ? null : callerSessionId;
          const targetEventTypes =
            waitFor === "completion"
              ? SESSION_WAIT_COMPLETION_EVENT_TYPES
              : SESSION_WAIT_EVENT_TYPES;
          // The API serves one transport per POST, so the worker's MCP cancel
          // notification never reaches this handler; the route binds the HTTP
          // request's abort to transport.close() (mcp/request-abort.ts), which
          // aborts `extra.signal` when the worker drops the call on Steer/Pause.
          // The deadline bounds the wait regardless. Direct handler invocation
          // (tests) may pass no extra at all.
          const signal: AbortSignal | undefined = extra?.signal;
          const workspaceId = grant.workspaceId;
          const incompleteWaitEvents = new Set<string>();
          // A NATS subscription is live fanout only; the durable session_events
          // read below is the authority. Bun.serve idleTimeout (255 s) and the
          // 60 s MCP client request timeout both exceed the 50 s cap.
          const result = await waitForSessionChanges({
            targets,
            ownSessionId,
            maxWaitMs: (maxWaitSeconds ?? SESSION_WAIT_DEFAULT_SECONDS) * 1_000,
            targetEventTypes,
            targetEventMatches:
              waitFor === "completion"
                ? sessionWaitCompletionEventMatches
                : sessionWaitChangeEventMatches,
            signal,
            source: {
              reauthorizeTargets: async (sessionIds) => {
                for (const targetSessionId of sessionIds) {
                  await authorizeFirstPartySession(
                    deps,
                    grant,
                    targetSessionId,
                    "session.events.read",
                  );
                }
              },
              readTargetEvents: async (target) => {
                const page = await listSessionEventPage(deps.db, workspaceId, target.sessionId, {
                  after: target.afterSequence,
                  direction: "after",
                  limit: SESSION_WAIT_EVENTS_PER_TARGET,
                  payloadMode: "full",
                  includeTypes: targetEventTypes,
                  // Progress notes must not fill the page ahead of the outcome.
                  excludeStreamedAssistantMessages: waitFor !== "completion",
                  maxBytes: SESSION_EVENT_MCP_MAX_BYTES * 4,
                });
                if (!page.fullPayloadsExact) {
                  for (const event of page.events) incompleteWaitEvents.add(event.id);
                }
                return { events: page.events, hasMore: page.hasMore };
              },
              readOwnPendingUpdateKinds:
                ownSessionId === null ? null : async () => await listOwnPendingKinds(ownSessionId),
              subscribe: (targetSessionId, onEvents) =>
                deps.bus.subscribe(workspaceId, targetSessionId, onEvents),
              subscribeRecovery: deps.bus.sessionEventDurableFanout
                ? (onRecovery) =>
                    deps.bus.sessionEventDurableFanout!.subscribeRecovery(() => onRecovery())
                : undefined,
            },
          });
          if (!result.aborted && !result.truncated) {
            const consumed = result.changed.map((target) => ({
              sessionId: target.sessionId,
              sequences: target.events
                .filter((event) => event.contentComplete && !incompleteWaitEvents.has(event.id))
                .map((event) => event.sequence),
            }));
            await acknowledgeReads(consumed);
            await recordConsumedChildResults(consumed, extra);
            if (result.ownPendingUpdates > 0 && ownSessionId !== null) {
              // The returned answer may be the pending input this result
              // counted; report what is still pending so the caller is not told
              // to end its turn only to receive the answer it already has.
              const pending = await listOwnPendingKinds(ownSessionId);
              if (pending.length !== result.ownPendingUpdates) {
                return json(withOwnPendingUpdateKinds(result, pending));
              }
            }
          }
          return json(result);
        },
        // A wait in another workspace runs there without this caller; add the
        // caller's own pending input once it returns.
        async (value, { includeOwnPendingUpdates }) => {
          if (includeOwnPendingUpdates === false || callerSessionId === null) return value;
          const result = value as SessionWaitResult;
          if (!Array.isArray(result?.changed) || typeof result.maxBytes !== "number") return value;
          const pending = await listOwnPendingKinds(callerSessionId);
          return pending.length > 0 ? withOwnPendingUpdateKinds(result, pending) : value;
        },
      ),
    );

    if (callerSessionId !== null) {
      const commandReadNotes =
        "Output larger than maxOutputBytes (default 16384) returns its start and its end, with the size of the omitted middle and a cursor to read it; a read with a cursor pages on from there (pass waitSeconds 0 to page without waiting), and the end cursor continues after the newest output. Output remains readable after the process exits. A terminal read observes completion and suppresses only its still-pending inbox notification; running reads and already claimed history are unchanged. A finished command's result, with its exit status and output, also reaches the session on its own, so there is no need to read only to learn that it finished. These execution-wait limits do not cap wait_for_input: use it for long out-of-turn waits, except pending Codemode calls require observation in the same live attempt. Neither tool sends stdin or cancels the command.";
      for (const toolName of ["command_read", "command_wait"] as const) {
        const multi = toolName === "command_wait";
        server.registerTool(
          toolName,
          {
            description: multi
              ? `Wait for background commands owned by the current session to finish, across sandbox and Connected Machine providers, then read them like command_read. Pass commandId, or commandIds (up to ${COMMAND_WAIT_MAX_COMMANDS}) with waitFor "all" (default) or "any", and optionally the cursor of each command. Returns when the commands finish or after waitSeconds (default ${COMMAND_WAIT_DEFAULT_SECONDS}, at most ${COMMAND_READ_MAX_WAIT_SECONDS}); new output alone does not end the wait. Returns each command's state, exit code and output; the output budget is shared across the commands. ${commandReadNotes}`
              : `Read a background command owned by the current session, across sandbox and Connected Machine providers. While it runs, waits for it to finish for up to waitSeconds (default ${COMMAND_READ_DEFAULT_SECONDS}, at most ${COMMAND_READ_MAX_WAIT_SECONDS}; pass 0 to read at once); new output alone does not end the wait. Returns state, exit code and output. ${commandReadNotes}`,
            inputSchema: (multi ? commandWaitInput : commandReadInput) as z4.ZodRawShape,
          },
          async (args, extra) => {
            const { commandId, cursor, waitSeconds, maxOutputBytes } = args as {
              commandId?: string;
              cursor?: string;
              waitSeconds?: number;
              maxOutputBytes?: number;
            };
            const { commandIds, waitFor, cursors } = args as {
              commandIds?: string[];
              waitFor?: "all" | "any";
              cursors?: string[];
            };
            await authorizeFirstPartySession(deps, grant, callerSessionId, "session.events.read");
            const identity = {
              accountId: grant.accountId,
              workspaceId: grant.workspaceId,
              sessionId: callerSessionId,
            };
            // Durable checks after the first reauthorize at most once a
            // second, however many commands it waits on: a revoked caller
            // stops waiting at its next recheck and never gets another read.
            let authorizedAt = Date.now();
            const reauthorize = async () => {
              if (Date.now() - authorizedAt < 900) return;
              await authorizeFirstPartySession(deps, grant, callerSessionId, "session.events.read");
              authorizedAt = Date.now();
            };
            const isTerminal = async (id: string) => {
              await reauthorize();
              const command = await getSessionBackgroundCommand(deps.db, {
                ...identity,
                commandId: id,
              });
              if (!command)
                throw new ToolArgumentError("Background command not found in this session");
              return command.state === "exited" || command.state === "lost";
            };
            const readOutput = async (
              id: string,
              idCursor: string | undefined,
              budget: number | undefined,
            ) =>
              await readSessionBackgroundCommandOutput(deps.db, {
                ...identity,
                commandId: id,
                ...(idCursor === undefined ? {} : { cursor: idCursor }),
                ...(budget === undefined ? {} : { maxOutputBytes: budget }),
                // A read from the start returns the start and end of the
                // output; an explicit cursor pages on from there, so paging
                // through an omitted middle does not repeat the tail.
                headAndTail: idCursor === undefined,
              });
            const controls = {
              waitSeconds:
                waitSeconds ??
                (multi ? COMMAND_WAIT_DEFAULT_SECONDS : COMMAND_READ_DEFAULT_SECONDS),
              ...(maxOutputBytes === undefined ? {} : { maxOutputBytes }),
              ...(extra?.signal === undefined ? {} : { signal: extra.signal }),
              subscribe: (
                onEvents: Parameters<typeof deps.bus.subscribe>[2],
                onTerminated: () => void,
              ) =>
                deps.bus.subscribe(grant.workspaceId, callerSessionId, onEvents, { onTerminated }),
              subscribeRecovery: deps.bus.sessionEventDurableFanout
                ? (onRecovery: () => void) =>
                    deps.bus.sessionEventDurableFanout!.subscribeRecovery(() => onRecovery())
                : undefined,
              yieldTo: async () => await callerTurnSteerPending(callerSessionId),
              ...(drain === undefined ? {} : { drain }),
            };
            if (commandIds === undefined && cursors === undefined) {
              if (commandId === undefined)
                throw new ToolArgumentError("Pass commandId or commandIds");
              // A malformed cursor fails before any wait.
              parseCommandOutputCursor(cursor, commandId);
              return json(
                await readCommandWithWait({
                  ...controls,
                  commandId,
                  isTerminal: async () => await isTerminal(commandId),
                  read: async () => {
                    await reauthorize();
                    return await readOutput(commandId, cursor, maxOutputBytes);
                  },
                }),
              );
            }
            const ids = [
              ...new Set([...(commandId === undefined ? [] : [commandId]), ...(commandIds ?? [])]),
            ];
            if (ids.length === 0) throw new ToolArgumentError("Pass commandId or commandIds");
            // Each cursor names its own command; match them up by that prefix.
            const cursorById = new Map<string, string>();
            for (const value of [...(cursor === undefined ? [] : [cursor]), ...(cursors ?? [])]) {
              const owner = ids.find((id) => value.startsWith(`${id}:`));
              if (owner === undefined)
                throw new ToolArgumentError(
                  "Each cursor must belong to one of the listed commands",
                );
              parseCommandOutputCursor(value, owner);
              cursorById.set(owner, value);
            }
            return json(
              await readCommandsWithWait({
                ...controls,
                commandIds: ids,
                ...(waitFor === undefined ? {} : { waitFor }),
                isTerminal,
                read: async (id, budget) => {
                  await reauthorize();
                  return await readOutput(id, cursorById.get(id), budget);
                },
              }),
            );
          },
        );
      }
    }
  }
}

export function registerWorkspaceOrchestrationTools(
  server: McpServer,
  deps: ApiRouteDeps,
  grant: AccessGrant,
  can: (permission: Permission) => boolean,
  callerSessionId: string | null,
  sessionCreateVisible: boolean,
  childSelectableTools: readonly FirstPartyMcpToolName[],
  json: JsonResult,
  // Set only while this session has full access: how its session tools reach
  // a chat in another workspace.
  sessionAdminReach: SessionAdminReach | null = null,
  // Proves organization powers a created chat gives its agent (see McpServerOptions).
  organizationAuthority?: AccessGrantAuthorization,
  // Ends held command waits (see McpServerOptions).
  drain?: AbortSignal,
  // Set where the workspace has tasks between chats on and this session has them.
  startedChatTasks: StartedChatTasks | null = null,
): void {
  const helpers = createSessionToolHelpers(deps, grant, callerSessionId, sessionAdminReach);
  registerSessionTargetTools(server, deps, grant, can, callerSessionId, json);
  registerSessionReadTools(server, deps, grant, can, callerSessionId, json, helpers, drain);
  registerSessionCreateTool(
    server,
    deps,
    grant,
    can,
    callerSessionId,
    sessionCreateVisible,
    childSelectableTools,
    json,
    organizationAuthority,
    helpers,
    startedChatTasks,
  );
  registerSessionControlTools(server, deps, grant, can, callerSessionId, json, helpers);
}

function boundedSessionEventMcpLimit(limit: number | undefined): number {
  if (!limit || !Number.isFinite(limit)) return 40;
  return Math.min(250, Math.max(1, Math.floor(limit)));
}

async function withMcpEffectivePolicy(
  deps: ApiRouteDeps,
  workspaceId: string,
  subjectId: string,
  session: Session,
): Promise<Session> {
  // Share projection metadata only within this authorized full-detail response.
  const workspaceRead = requireWorkspace(deps.db, workspaceId);
  void workspaceRead.catch(() => undefined);
  const [policy, effectiveToolsContext] = await Promise.all([
    workspaceSessionToolPolicyContext(
      deps.db,
      workspaceId,
      deps.settings,
      subjectId,
      workspaceRead,
    ),
    workspaceSessionEffectiveToolsContext(deps, workspaceId, subjectId, [session], workspaceRead),
  ]);
  return sessionWithEffectiveToolPolicy(
    session,
    policy.workspaceServerIds,
    policy.workspaceDefaultServerIds,
    effectiveToolsContext,
  );
}
