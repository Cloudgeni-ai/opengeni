import { type Settings, resolveFirstPartyMcpToolPolicy } from "@opengeni/config";
import type {
  FirstPartyMcpToolName,
  Permission,
  ResolvedAgentConfig,
  ScheduledTask,
  ToolRef,
} from "@opengeni/contracts";
import {
  AGENT_LIST_CHATS_TOOL,
  agentListChatsToolAvailable,
  agentListChatsToolPermitted,
  agentMemoryAccess,
  agentMemoryGuidance,
  applySessionAgentConfigWriteThrough,
  newSessionKnowledgeSearchTools,
  resolveSessionAgentConfigForCreate,
} from "@opengeni/core";
import {
  type Database,
  getAgent,
  type getScheduledTaskCreatorPolicy,
  requireWorkspace,
} from "@opengeni/db";
import { scheduledAgentRunInstructions } from "../session-policy";
import type { RefuseAdmission } from "./admission-contract";

/** The agent a run's new chat is with: its configuration, instructions, tools and memory. */
export async function resolveOccurrenceAgent({
  db,
  task,
  refuseAdmission,
  onlyMeRunChat,
  settings,
  runTools,
  taskTools,
  creatorPolicy,
  firstPartyMcpTools,
  resolvedAgentConfig,
  resolvedAgentInstructions,
  agentFirstPartyAdditions,
  firstPartyMcpPermissions,
  generatedTarget,
}: {
  db: Database;
  task: ScheduledTask;
  refuseAdmission: RefuseAdmission;
  onlyMeRunChat: boolean;
  settings: Settings;
  runTools: ToolRef[];
  taskTools: ToolRef[];
  creatorPolicy: Awaited<ReturnType<typeof getScheduledTaskCreatorPolicy>>;
  firstPartyMcpTools: FirstPartyMcpToolName[];
  resolvedAgentConfig: ResolvedAgentConfig | null;
  resolvedAgentInstructions: string | undefined;
  agentFirstPartyAdditions: FirstPartyMcpToolName[];
  firstPartyMcpPermissions: Permission[];
  generatedTarget: boolean;
}) {
  if (generatedTarget) {
    // An agent's run is a chat with that agent: its Memory guidance and
    // tools are part of what the run accepts, which the database checks
    // the run's chat against when the run binds it.
    const runAgent = task.agentConfig.agentId
      ? await getAgent(
          db,
          { accountId: task.accountId, workspaceId: task.workspaceId },
          task.agentConfig.agentId,
        )
      : null;
    const runMemoryAccess = runAgent?.memoryEnabled
      ? agentMemoryAccess(runAgent, {
          private: onlyMeRunChat,
          ownerSubjectId: task.ownerSubjectId,
          memoryOff: false,
        })
      : null;
    try {
      const agentResolution = resolveSessionAgentConfigForCreate({
        settings,
        creator: "scheduled",
        request: task.agentConfig.agent,
        instructions: undefined,
        workspaceSettings: (await requireWorkspace(db, task.workspaceId)).settings,
        parent: null,
        goal: task.agentConfig.goal !== undefined,
      });
      resolvedAgentConfig = agentResolution.config;
      // As in an app chat with the agent, the list-chats tool joins a
      // selection that follows the defaults, under the deployment's
      // ceiling, when the run's permissions can admit it; an explicit
      // creator selection stays as chosen. The agent's Can use still
      // narrows it below. A run whose owner can't be reached keeps an
      // exact list instead of following the defaults (see
      // `unreachableHuman`); the tool is in that list under the same
      // ceiling and narrowing, since listing chats notifies nobody.
      if (
        runMemoryAccess?.listChats &&
        !creatorPolicy?.firstPartyMcpTools &&
        resolveFirstPartyMcpToolPolicy(settings).allowed.includes(AGENT_LIST_CHATS_TOOL) &&
        agentListChatsToolPermitted(firstPartyMcpPermissions)
      ) {
        agentFirstPartyAdditions = [AGENT_LIST_CHATS_TOOL];
        firstPartyMcpTools = [...new Set([...firstPartyMcpTools, AGENT_LIST_CHATS_TOOL])];
      }
      const written = applySessionAgentConfigWriteThrough({
        config: resolvedAgentConfig,
        firstPartyMcpTools,
        tools: taskTools,
        toolPolicy: { mode: "explicit", inheritedFromSessionId: null },
        productServerIds: runTools.map((tool) => tool.id),
      });
      firstPartyMcpTools = written.firstPartyMcpTools;
      taskTools = newSessionKnowledgeSearchTools(
        written.tools,
        resolvedAgentConfig,
        firstPartyMcpTools,
        settings.mcpServers,
      );
      // The guidance names the list-chats tool only when the chat has it.
      resolvedAgentInstructions = runMemoryAccess
        ? scheduledAgentRunInstructions(
            agentResolution.instructions,
            agentMemoryGuidance(runMemoryAccess, {
              listChatsTool: agentListChatsToolAvailable(
                firstPartyMcpTools,
                firstPartyMcpPermissions,
              ),
            }),
          )
        : agentResolution.instructions;
    } catch (error) {
      const status =
        error instanceof Error ? (error as Error & { status?: unknown }).status : undefined;
      if (!(error instanceof Error) || status !== 422) throw error;
      return {
        exit: await refuseAdmission(
          "scheduled_authority_unavailable",
          false,
          `scheduled agent configuration is not admissible: ${error.message}`,
        ),
      };
    }
  }
  return {
    exit: null,
    taskTools,
    firstPartyMcpTools,
    resolvedAgentConfig,
    resolvedAgentInstructions,
    agentFirstPartyAdditions,
  };
}
