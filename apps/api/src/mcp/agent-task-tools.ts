// `task_set` and `task_read`: work the chats of a workspace give each other
// (docs/design/agent-tasks.md, whose texts and schemas these are). Listed only
// where the workspace has turned tasks on.
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  allowedFirstPartyMcpToolsForSession,
  resolveSessionFirstPartyMcpTools,
  type Settings,
  withAgentTaskTools,
} from "@opengeni/config";
import type { AccessGrant, FirstPartyMcpToolName } from "@opengeni/contracts";
import {
  type ApiRouteDeps,
  requireSessionAuthorizations,
  SessionAuthorizationDeniedError,
} from "@opengeni/core";
import {
  type AgentTaskReach,
  agentTaskTakerFacts,
  callAgentTasks,
  type Database,
  readAgentTasks,
} from "@opengeni/db";
import * as z from "zod/v4";
import { ToolRefusal } from "./tool-refusal";
import type { exactAgentCommandContext } from "./tool-support";

const TITLE_MAX_CHARS = 200;
const TEXT_MAX_CHARS = 16_000;

const taskItem = z
  .object({
    task: z.string().optional().describe("Number of an existing task."),
    key: z
      .string()
      .max(200)
      .optional()
      .describe(
        "Your own name for it, such as a URL. If you already have a task with this key, you get that one.",
      ),
    title: z.string().max(TITLE_MAX_CHARS).optional(),
    text: z
      .string()
      .max(TEXT_MAX_CHARS)
      .optional()
      .describe("What is wanted and how to know it is done."),
    to: z
      .string()
      .optional()
      .describe('Owner: session ID, "me" (default for a new task) or "back" to whoever asked.'),
    under: z
      .string()
      .optional()
      .describe("Task this is part of. Default: the one you own, if just one."),
    needs: z
      .array(z.string())
      .max(50)
      .optional()
      .describe("Tasks that must be settled first, by number or key."),
    state: z.enum(["open", "done", "dropped"]).optional(),
    say: z
      .string()
      .max(TEXT_MAX_CHARS)
      .optional()
      .describe("Result, reason or note. After compaction you get your latest back."),
  })
  .strict();

const taskSetInput = z.object({ tasks: z.array(taskItem).min(1).max(1000) }).strict();

const taskReadInput = z
  .object({
    task: z.string().optional().describe("Number or key."),
    under: z.string().optional().describe("All tasks below this one."),
    find: z.string().optional().describe("Words in the title or text of any task you can see."),
    settled: z.boolean().optional().describe("Include settled ones."),
    cursor: z.string().optional(),
  })
  .strict();

const TASK_SET = [
  "Give, change or finish work between chats. A task says what is wanted and has one owner, the chat that must finish it. It reaches the owner like a message, so don't send both. Use a message for a question or a fact, and a task for work you want a result from.",
  "An item without `task` creates one; with it, only the fields you give change. Tasks created in one call are a group: you hear once, with the results, when all are settled, and earlier if some are dropped or stand still. End your turn meanwhile; don't ask how it goes.",
  "Close a task you own with state done and the result in `say`, or dropped and why. That reaches whoever asked. If a result isn't good enough, open the same task again and say what is missing.",
].join("\n\n");

const TASK_READ =
  "You are told when something needs you, so read only what you lack. Default: open tasks you own or asked for, one line each. `task` gives one in full with its notes.";

/** Those of these chats that have the tools of tasks in their own selection, as the worker gives them. */
export async function chatsThatTakeTasks(
  db: Database,
  settings: Settings,
  workspaceId: string,
  chats: string[],
): Promise<Set<string>> {
  const { workspaceSettings, sessions } = await agentTaskTakerFacts(db, workspaceId, chats);
  const takes = ({ rootSessionId, ...session }: (typeof sessions)[number]) =>
    withAgentTaskTools(
      settings,
      resolveSessionFirstPartyMcpTools(settings, session, workspaceSettings),
      workspaceSettings,
      rootSessionId,
    ).includes("task_set");
  return new Set(sessions.filter(takes).map(({ id }) => id));
}

/** Which chats the agent may read, which it may send a message, and which can take a task. */
export function agentTaskReach(deps: ApiRouteDeps, grant: AccessGrant): AgentTaskReach {
  const allowed = (operation: "session.read" | "session.append") => async (chats: string[]) => {
    const decisions = await requireSessionAuthorizations(deps, grant, {
      sessionIds: chats,
      operation,
      surface: "first_party_mcp",
    });
    return new Set(
      chats.filter((_, index) => {
        const decision = decisions[index]!;
        if (decision.status === "fulfilled") return true;
        // Whoever decides may only be down for a moment. That mustn't read as a no.
        if (!(decision.reason instanceof SessionAuthorizationDeniedError)) throw decision.reason;
        return false;
      }),
    );
  };
  // A limit somebody has set on a chat holds for tasks too.
  const selected = grant.metadata?.["firstPartyMcpTools"] as FirstPartyMcpToolName[] | undefined;
  const messages = allowedFirstPartyMcpToolsForSession(deps.settings, selected ?? []).includes(
    "session_queue_message",
  );
  return {
    read: allowed("session.read"),
    message: messages ? allowed("session.append") : null,
    take: (chats) => chatsThatTakeTasks(deps.db, deps.settings, grant.workspaceId, chats),
  };
}

export function registerAgentTaskTools(input: {
  server: McpServer;
  deps: ApiRouteDeps;
  grant: AccessGrant;
  authorize: () => Promise<void>;
  /** The calling attempt; what it writes is fenced to it. */
  attempt: () => ReturnType<typeof exactAgentCommandContext>;
}): void {
  const { server, deps, grant, authorize, attempt } = input;
  const scope = { accountId: grant.accountId, workspaceId: grant.workspaceId };

  const reach = agentTaskReach(deps, grant);

  const said = ({ ok, text }: { ok: boolean; text: string }) => {
    if (!ok) throw new ToolRefusal(text);
    return { content: [{ type: "text" as const, text }] };
  };

  server.registerTool(
    "task_set",
    { description: TASK_SET, inputSchema: taskSetInput },
    async ({ tasks }, extra) => {
      await authorize();
      const caller = attempt();
      const operation = extra._meta?.["opengeniOperationId"];
      const answer = await callAgentTasks(deps.db, {
        ...scope,
        actor: {
          type: "agent_attempt",
          sessionId: caller.callerSessionId,
          turnId: caller.callerTurnId,
          attemptId: caller.callerAttemptId,
          executionGeneration: caller.callerExecutionGeneration,
        },
        // The same for a call that is sent again, which then changes nothing.
        operationKey: typeof operation === "string" ? operation : crypto.randomUUID(),
        items: tasks,
        reach,
      });
      if (answer === "replaced") {
        throw new ToolRefusal("The calling turn was replaced before the tasks were saved.");
      }
      return said(answer);
    },
  );

  server.registerTool(
    "task_read",
    { description: TASK_READ, inputSchema: taskReadInput },
    async (query) => {
      await authorize();
      const { callerSessionId: sessionId, callerTurnId: turnId } = attempt();
      return said(
        await readAgentTasks(deps.db, { ...scope, chat: { sessionId, turnId }, query, reach }),
      );
    },
  );
}
