import * as z4 from "zod/v4";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { type Settings, sandboxSizeOffered, servedSandboxBackends } from "@opengeni/config";
import {
  AGENT_IDENTITY_MAX_CHARACTERS,
  type AccessGrant,
  CreateSessionRequest,
  type FirstPartyMcpToolName,
  GoalSpec,
  Permission,
  ResourceRef,
  SESSION_INSTRUCTIONS_MAX_CHARACTERS,
  SESSION_TITLE_MAX_CHARACTERS,
  type SandboxBackend,
  SessionMcpServerInput,
  ToolRef,
} from "@opengeni/contracts";
import {
  AGENT_LIST_CHATS_TOOL,
  type AccessGrantAuthorization,
  type ApiRouteDeps,
  createSessionForRequestWithOutcome,
  organizationPlanAllowsLargeSandbox,
} from "@opengeni/core";
import {
  type AgentTaskReach,
  agentTaskToStart,
  getSessionAgentMemoryState,
  giveStartedChatItsTask,
  startedChatsTask,
} from "@opengeni/db";
import { HTTPException } from "hono/http-exception";
import {
  agentRefToolInput,
  delegatedChatHasListChatsTool,
  delegatedChatInstructions,
  delegationAgentSubject,
  resolveDelegationAgent,
} from "../agent-delegation";
import { contractToolInput } from "./contract-input";
import {
  agentDelegationFailureResult,
  orchestrationFailureResult,
  sessionCreateValidationFailureResult,
} from "./failure-results";
import { sessionCreateMutationReceipt } from "./receipts";
import { ToolArgumentError, ToolRefusal } from "./tool-refusal";
import type { SessionToolHelpers } from "./session-tool-helpers";
import { type JsonResult, authorizeFirstPartySession } from "./tool-support";

const sessionCreateToolInputs = new Map<string, ReturnType<typeof buildSessionCreateToolInput>>();

/** Whether a child on `backend` (omitted: the deployment's) can be large. */
function largeSandboxOfferedFor(settings: Settings, backend: SandboxBackend | undefined): boolean {
  const chosen = backend ?? settings.sandboxBackend;
  return sandboxSizeOffered(
    settings,
    chosen === "selfhosted" ? settings.sandboxBackend : chosen,
    "large",
  );
}

/** Distinct selections are few; cache each built contract for reuse. */
function sessionCreateToolInput(
  allowedTools: readonly FirstPartyMcpToolName[],
  servedBackends: readonly SandboxBackend[],
  personalGitHub = false,
  largeSandbox = false,
  tasks = false,
) {
  const key = `${allowedTools.join(",")}|${servedBackends.join(",")}|${personalGitHub}|${largeSandbox}|${tasks}`;
  let input = sessionCreateToolInputs.get(key);
  if (!input) {
    if (sessionCreateToolInputs.size >= 256) sessionCreateToolInputs.clear();
    input = buildSessionCreateToolInput(
      allowedTools,
      servedBackends,
      personalGitHub,
      largeSandbox,
      tasks,
    );
    sessionCreateToolInputs.set(key, input);
  }
  return input;
}

function buildSessionCreateToolInput(
  allowedTools: readonly FirstPartyMcpToolName[],
  servedBackends: readonly SandboxBackend[],
  personalGitHub = false,
  // Offered only where the deployment has a large sandbox size.
  largeSandbox = false,
  // Where the workspace has tasks between chats on.
  tasks = false,
) {
  const capabilityToggle = z4.boolean().optional();
  const sessionCreateAgentInput = z4
    .object({
      capabilities: z4
        .union([
          z4.enum(["all", "none"]),
          z4
            .object({
              from: z4.enum(["all", "none"]),
              webSearch: capabilityToggle,
              humanInput: capabilityToggle,
              skills: z4
                .union([z4.literal("read"), z4.literal("manage"), z4.literal(false)])
                .optional(),
              goals: capabilityToggle,
              subagents: capabilityToggle,
              knowledge: capabilityToggle,
              schedules: capabilityToggle,
              artifacts: capabilityToggle,
              browser: capabilityToggle,
              media: capabilityToggle,
              workspaceFiles: capabilityToggle,
              workspaceConnectors: capabilityToggle,
              workspaceAdmin: capabilityToggle,
            })
            .strict(),
        ])
        .optional(),
      identity: z4.string().min(1).max(AGENT_IDENTITY_MAX_CHARACTERS).nullable().optional(),
      instructions: z4.string().min(1).max(SESSION_INSTRUCTIONS_MAX_CHARACTERS).optional(),
      renderer: z4.enum(["opengeni", "markdown"]).optional(),
    })
    .strict()
    .optional()
    .describe(
      "Optional agent configuration for the child. Omit to inherit this session's. capabilities 'all' means everything this session has; 'none' keeps only essentials; an object starts from one and switches capabilities off (or back on within this session's own set). A child may only narrow: enabling a capability this session lacks is rejected. For a worker that must not start, message, or follow other sessions, use agent: { capabilities: { from: 'all', subagents: false } } and omit firstPartyMcpTools. This keeps the parent's other capabilities and tool selections; the worker's final answer still reaches its parent automatically.",
    );
  const sessionCreateInput = z4
    .object({
      ...(tasks
        ? {
            initialMessage: z4.string().min(1).optional(),
            task: z4
              .string()
              .optional()
              .describe(
                "Existing task for this worker to own, instead of initialMessage. Otherwise initialMessage becomes its task. Its final answer settles it.",
              ),
          }
        : { initialMessage: z4.string().min(1) }),
      projectId: z4
        .string()
        .uuid()
        .nullable()
        .optional()
        .describe(
          "Workspace project to file the new session into. Omit for existing default behavior; does not change runtime or visibility.",
        ),
      title: z4
        .string()
        .min(1)
        .max(SESSION_TITLE_MAX_CHARACTERS)
        .optional()
        .describe(
          "Concise semantic title for the child session. Omit only when the delegated goal or initial message already provides a suitable title, a sensitive-safe bounded fallback is derived from that text.",
        ),
      instructions: z4.string().min(1).max(SESSION_INSTRUCTIONS_MAX_CHARACTERS).optional(),
      goal: GoalSpec.optional(),
      resources: z4
        .array(ResourceRef)
        .optional()
        .describe(
          `Omit to inherit parent repositories only. Files are never inherited automatically; explicitly include file resources to attach them. An empty array inherits no resources.${
            personalGitHub
              ? ' For a repository as the person, give uri, ref and connectionType "github_personal"; the rest comes from this turn\'s Your GitHub access.'
              : ""
          }`,
        ),
      tools: z4.array(ToolRef).optional(),
      mcpServers: z4.array(SessionMcpServerInput).optional(),
      rigId: z4.string().uuid().optional(),
      model: z4
        .string()
        .min(1)
        .optional()
        .describe(
          "Model for the worker. Omit to inherit the exact calling turn's model, including its Codex subscription billing path.",
        ),
      reasoningEffort: CreateSessionRequest.out.shape.reasoningEffort.describe(
        "Omit to inherit the exact calling turn's reasoning effort.",
      ),
      latencyMode: CreateSessionRequest.out.shape.latencyMode.describe(
        "Omit for standard latency, even when model and reasoning are inherited. Fast, priority or ultrafast must be selected explicitly and supported by the model.",
      ),
      // Advertise only the backends this deployment serves; core rejects any
      // other value at create (sandboxBackendServed).
      sandboxBackend: z4.enum(servedBackends as [SandboxBackend, ...SandboxBackend[]]).optional(),
      // Model-only structural coupling: workingDir cannot exist without a
      // targetSandboxId because both live inside one optional object. The
      // handler maps this back to the stable public REST/SDK request fields.
      machineTarget: z4
        .object({
          targetSandboxId: z4.string().uuid(),
          workingDir: z4.string().optional(),
        })
        .strict()
        .optional(),
      metadata: z4.record(z4.string(), z4.unknown()).optional(),
      idempotencyKey: z4.string().min(1).max(200).optional(),
      firstPartyMcpPermissions: z4
        .array(Permission)
        .optional()
        .describe(
          "Optional first-party capability set for the child. Omit to inherit this session's effective permissions. An explicit set may only narrow capabilities held by this session. A goal-bearing child requires goals:manage in the resulting set; creation fails rather than adding it implicitly.",
        ),
      firstPartyMcpTools: z4
        .array(
          allowedTools.length
            ? z4.enum(allowedTools as [FirstPartyMcpToolName, ...FirstPartyMcpToolName[]])
            : z4.never(),
        )
        .optional()
        .describe(
          "Exact model-visible first-party tool selection for the child. Omit it in almost every case: omission inherits this session's effective selection, which is what workers normally need. The allowed values are exactly the tools this session holds that a child may keep. An explicit array replaces the entire inherited selection, including browser, computer, and scheduling tools; it is not an additions list. Do not construct a partial list merely because a worker has a specialist role or bounded task. For a worker that must not coordinate other sessions, prefer agent.capabilities with from: 'all' and subagents: false. Use an explicit array only for deliberate per-tool restrictions. A tool outside the allowed values is rejected, and [] selects no tools from this server. This does not grant permissions.",
        ),
      // The child's agent-access scope and end-user label are never model
      // choices: it inherits this session's exactly. Only the Memory
      // selector may be narrowed here (workspace > user > off).
      memoryScope: z4
        .enum(["workspace", "user", "off"])
        .optional()
        .describe(
          "Optional Memory selector for the child. Omit to inherit this session's selector. An explicit value may only narrow it (workspace > user > off); off gives the child no Memory tools. Use task notes for task-local findings.",
        ),
      // Omission is the ordinary safe sharing path. Literal "shared" remains
      // available to advanced REST/SDK callers but is intentionally absent
      // from the model surface because it turns compatibility drift into a
      // deterministic failure instead of the omission path's safe own-box fallback.
      sandbox: z4.union([z4.literal("new"), z4.object({ groupId: z4.string().uuid() })]).optional(),
      ...(largeSandbox
        ? {
            sandboxSize: z4
              .literal("large")
              .optional()
              .describe(
                "A larger sandbox (more memory and processors) for heavy work such as a full typecheck or database test suites, at a higher cost. Omit to keep the standard size or share the creator's box.",
              ),
          }
        : {}),
      agent: sessionCreateAgentInput,
      agentName: agentRefToolInput().optional(),
    })
    .strict();
  return contractToolInput(sessionCreateInput, sessionCreateInput, {
    jsonObjectFields: ["agent", "goal", "machineTarget"],
  });
}

/** What a chat needs to give those it starts their tasks (packages/db/src/agent-tasks/start.ts). */
export type StartedChatTasks = {
  attempt: () => { callerSessionId: string; callerTurnId: string };
  reach: AgentTaskReach;
};

export function registerSessionCreateTool(
  server: McpServer,
  deps: ApiRouteDeps,
  grant: AccessGrant,
  can: (permission: Permission) => boolean,
  callerSessionId: string | null,
  sessionCreateVisible: boolean,
  childSelectableTools: readonly FirstPartyMcpToolName[],
  json: JsonResult,
  organizationAuthority: AccessGrantAuthorization | undefined,
  helpers: SessionToolHelpers,
  tasks: StartedChatTasks | null,
): void {
  const { chatUrlFor } = helpers;
  if (can("sessions:create") && sessionCreateVisible) {
    server.registerTool(
      "session_create",
      {
        description:
          "Spawn a new agent session (a worker) only for a concrete, bounded subtask that can run independently and has a defined integration point in your current work. Delegation has setup and coordination overhead: by default, answer directly when the work takes only a few steps, and queue a related follow-up to a worker you already spawned with session_queue_message instead of spawning another. Explicit user requests and applicable Skill guidance for delegation, independent review, or fresh workers override that default within existing authority. After spawning work that needs minutes, once nothing else can advance, call wait_for_input and end the turn instead of alternating session_wait and session_get; no preliminary short wait or status recheck is required. The worker's terminal result wakes you and carries its final answer (payload.finalAnswer). Do not duplicate a child's implementation; independent review or comparison may intentionally examine the same subject with a distinct deliverable. Track the child and join its actual result before completing dependent work. Give the child a concise semantic title; if omitted, one is derived from its delegated goal or initial message. The child inherits this session's visibility, agent-access scope and end-user label; a private session can only create a same-owner private child, and memoryScope may only narrow this session's selector. Give a goal-bearing child its delegated objective. Its goal.rootConstraints may be an exact applicable subset of this accepted turn's frozen root constraints; omit that field to inherit all of them. Omit sandbox for the safe default: compatible children share the creator's box, while a different Sandbox Environment or machineTarget gets its own box. Use 'new' for deliberate isolation or {groupId} for a strict compatible sibling join. Put targetSandboxId and its optional workingDir together inside machineTarget; a machineTarget is always an own-box create even when the parent is backend none. Normally omit tools, mcpServers, and firstPartyMcpTools so the worker inherits this session's exact selections; specialize its task through initialMessage rather than a hand-written partial tool list. To create a worker that cannot start, message, or follow other sessions, use agent: { capabilities: { from: 'all', subagents: false } } and keep tool lists omitted; its final answer still reaches you automatically. Explicit tool arrays replace the inherited selection and are only for deliberate restrictions. To hand work to another agent of this workspace, give agentName (its name or id): the child runs with that agent's Instructions, Memory and Can use. Do not use a child-local depth override. Public REST/SDK callers retain advanced absolute depth and explicit shared-placement controls.",
        // `selfhosted` is reached through machineTarget, so it is not offered
        // as a bare backend choice.
        inputSchema: sessionCreateToolInput(
          childSelectableTools,
          servedSandboxBackends(deps.settings).filter((backend) => backend !== "selfhosted"),
          deps.settings.githubPersonalOauthEnabled,
          servedSandboxBackends(deps.settings).includes("compute") &&
            sandboxSizeOffered(deps.settings, "compute", "large"),
          tasks !== null,
        ),
      },
      async (args) => {
        try {
          if (callerSessionId !== null) {
            await authorizeFirstPartySession(deps, grant, callerSessionId, "session.child.create");
          }
          const {
            machineTarget,
            title,
            projectId,
            agentName,
            task,
            initialMessage: message,
            ...rest
          } = args as typeof args & { initialMessage?: string; task?: string };
          const scope = { accountId: grant.accountId, workspaceId: grant.workspaceId };
          let parent: { sessionId: string; turnId: string } | null = null;
          let toStart: Awaited<ReturnType<typeof agentTaskToStart>> | null = null;
          if (tasks) {
            if ((task === undefined) === (message === undefined)) {
              throw new ToolArgumentError(
                "Give the worker either initialMessage or, for a task that exists, task. One of them, not both.",
              );
            }
            const { callerSessionId: sessionId, callerTurnId: turnId } = tasks.attempt();
            parent = { sessionId, turnId };
            if (task !== undefined) {
              toStart = await agentTaskToStart(deps.db, scope, parent, task, tasks.reach);
              if ("refused" in toStart) throw new ToolRefusal(toStart.refused);
            }
          }
          const request = {
            ...rest,
            initialMessage: toStart ? `Do task #${toStart.number}: ${toStart.title}` : message,
          };
          let taskNumber: number | null = null;
          // Delegation by name: the child is a chat with that agent.
          let delegated: { agentId: string; instructions?: string } | null = null;
          // Its Memory's `slack_agent_chats`, added like an app chat's
          // addition. Only a chat created without a calling chat follows the
          // defaults and takes additions; a child sees only what its parent
          // sees.
          let delegatedFirstPartyAdditions: FirstPartyMcpToolName[] = [];
          // Whose agents the child may run, when not the grant's subject.
          let agentAccessSubjectId: string | undefined;
          if (agentName !== undefined) {
            // The child inherits the calling chat's privacy; its Memory
            // guidance must match what the knowledge tools will allow.
            const caller =
              callerSessionId !== null
                ? ((
                    await getSessionAgentMemoryState(deps.db, {
                      workspaceId: grant.workspaceId,
                      sessionId: callerSessionId,
                    })
                  )?.chat ?? null)
                : null;
            const resolved = await resolveDelegationAgent(
              deps,
              grant,
              grant.workspaceId,
              agentName,
              caller,
            );
            if (!resolved.ok) return agentDelegationFailureResult(resolved.code, resolved.message);
            const createRequest = request as {
              firstPartyMcpTools?: FirstPartyMcpToolName[];
              firstPartyMcpPermissions?: Permission[];
            };
            const listChatsTool =
              resolved.agent.memoryEnabled &&
              (await delegatedChatHasListChatsTool(deps, {
                workspaceId: grant.workspaceId,
                callerSessionId,
                requestedTools: createRequest.firstPartyMcpTools,
                requestedPermissions: createRequest.firstPartyMcpPermissions,
              }));
            const instructions = delegatedChatInstructions(resolved.agent, {
              instructions: request.instructions,
              ownerSubjectId: caller?.ownerSubjectId ?? grant.subjectId ?? null,
              private: caller?.private ?? false,
              slackDm: caller?.slackDm ?? false,
              memoryOff: request.memoryScope === "off" || (caller?.memoryOff ?? false),
              listChatsTool,
            });
            if (listChatsTool && callerSessionId === null) {
              delegatedFirstPartyAdditions = [AGENT_LIST_CHATS_TOOL];
            }
            delegated = {
              agentId: resolved.agent.id,
              ...(instructions !== undefined ? { instructions } : {}),
            };
            const agentSubject = delegationAgentSubject(grant, caller);
            if (agentSubject && agentSubject !== grant.subjectId) {
              agentAccessSubjectId = agentSubject;
            }
          }
          const rawRequest = {
            ...request,
            ...(delegated ?? {}),
            ...(projectId !== undefined ? { channelId: projectId } : {}),
            ...(machineTarget
              ? {
                  targetSandboxId: machineTarget.targetSandboxId,
                  ...(machineTarget.workingDir !== undefined
                    ? { workingDir: machineTarget.workingDir }
                    : {}),
                }
              : {}),
          };
          // Keep authorization above validation and let core parse the original
          // request. Only this preflight's failures are attributable to input;
          // arbitrary downstream schema failures retain the private fallback.
          const validation = CreateSessionRequest.safeParse(rawRequest);
          if (!validation.success) return sessionCreateValidationFailureResult(validation.error);
          const result = await createSessionForRequestWithOutcome(
            deps,
            grant,
            grant.workspaceId,
            rawRequest,
            undefined,
            title === undefined ? {} : { automaticTitleCandidate: title },
            {
              ...(agentAccessSubjectId ? { agentAccessSubjectId } : {}),
              ...(delegatedFirstPartyAdditions.length
                ? { firstPartyMcpToolAdditions: delegatedFirstPartyAdditions }
                : {}),
              ...(organizationAuthority ? { organizationAuthority } : {}),
              ...(parent
                ? {
                    onFirstTurn: async (tx, turn) => {
                      const its = toStart ?? { title, message: message! };
                      const given = await giveStartedChatItsTask(tx, scope, parent, turn, its);
                      if ("number" in given) taskNumber = given.number;
                      // A chat can work without a task of its own, but not on one it wasn't given.
                      else if (toStart) throw new HTTPException(422, { message: given.refused });
                    },
                  }
                : {}),
            },
          );
          if (parent) taskNumber ??= await startedChatsTask(deps.db, scope, result.session.id);
          // Why a child that asked for a large sandbox did not get one.
          const largeOffered =
            "sandboxSize" in request &&
            request.sandboxSize === "large" &&
            result.session.sandboxSize !== "large"
              ? largeSandboxOfferedFor(deps.settings, request.sandboxBackend)
              : null;
          return json(
            sessionCreateMutationReceipt(
              result,
              Boolean(request.idempotencyKey),
              chatUrlFor(result.session.id),
              "sandboxSize" in request && request.sandboxSize === "large"
                ? {
                    offered: largeOffered ?? true,
                    planAllows: largeOffered
                      ? await organizationPlanAllowsLargeSandbox(deps.db, deps.settings, {
                          accountId: grant.accountId,
                          workspaceId: grant.workspaceId,
                        })
                      : true,
                  }
                : undefined,
              taskNumber,
            ),
          );
        } catch (error) {
          if (error instanceof ToolRefusal) throw error;
          return orchestrationFailureResult("session_create", error, deps, grant);
        }
      },
    );
  }
}
