// Which chats can take a task: those with the tools of tasks. The API resolves their
// tools, as the worker does for a turn, from what is read here.
import {
  type FirstPartyMcpToolName,
  resolveWorkspaceAgentTasksChats,
  type SessionToolPolicy,
} from "@opengeni/contracts";
import { and, eq, inArray, sql } from "drizzle-orm";
import { type Database, rawRows, withWorkspaceRls } from "../database";
import * as schema from "../schema";
import { parseStoredSessionAgentConfig } from "../sessions/session-rows";
import { AGENT_TASK_CHAT_FACTS } from "./chat-facts";
import type { AgentTaskScope } from "./facts";
import { giveAgentTask, lock } from "./write";

const { sessions, workspaces } = schema;

/** What decides the tools of these chats. */
export async function agentTaskTakerFacts(
  db: Database,
  workspaceId: string,
  chats: readonly string[],
) {
  const rows = await withWorkspaceRls(db, workspaceId, (tx) =>
    tx
      .select({
        id: sessions.id,
        rootSessionId: sessions.rootSessionId,
        firstPartyMcpTools: sessions.firstPartyMcpTools,
        toolPolicy: sessions.toolPolicy,
        agentConfig: sessions.agentConfig,
        workspaceSettings: workspaces.settings,
      })
      .from(sessions)
      .innerJoin(workspaces, eq(workspaces.id, sessions.workspaceId))
      .where(and(eq(sessions.workspaceId, workspaceId), inArray(sessions.id, [...chats]))),
  );
  return {
    workspaceSettings: rows[0]?.workspaceSettings as unknown,
    sessions: rows.map(({ id, rootSessionId, ...row }) => ({
      id,
      rootSessionId,
      firstPartyMcpTools: row.firstPartyMcpTools as FirstPartyMcpToolName[],
      toolPolicy: row.toolPolicy as SessionToolPolicy,
      agent: parseStoredSessionAgentConfig(row.agentConfig),
    })),
  };
}

/**
 * The top-level chat of each of these. It is read only where the workspace gives tasks
 * to some chats, so a chat that another started counts as its own everywhere else.
 */
export async function agentTaskRoots(
  db: Database,
  workspaceId: string,
  workspaceSettings: unknown,
  chats: readonly { id: string; parentSessionId: string | null }[],
): Promise<Map<string, string>> {
  const roots = new Map(chats.map(({ id }) => [id, id]));
  const children = chats.flatMap(({ id, parentSessionId }) => (parentSessionId ? [id] : []));
  const listed = resolveWorkspaceAgentTasksChats(workspaceSettings);
  if (listed === "all" || listed.length === 0 || children.length === 0) return roots;
  const rows = await withWorkspaceRls(db, workspaceId, (tx) =>
    tx
      .select({ id: sessions.id, root: sessions.rootSessionId })
      .from(sessions)
      .where(and(eq(sessions.workspaceId, workspaceId), inArray(sessions.id, children))),
  );
  for (const { id, root } of rows) roots.set(id, root);
  return roots;
}

/**
 * For a chat that may not have the tools of tasks any more: nobody owns its open tasks
 * then, so they stand still, and whoever asked is told. One that its final answer settles
 * needs no tools, so it stays.
 */
export async function handBackAgentTasks(
  db: Database,
  scope: AgentTaskScope,
  chat: string,
): Promise<void> {
  const nobody = { sessionId: null, turnId: null, subjectId: null, authority: null };
  await withWorkspaceRls(db, scope.workspaceId, (scoped) =>
    scoped.transaction(async (raw) => {
      const tx = raw as unknown as Database;
      const its = () =>
        rawRows<{ id: string }>(
          tx,
          sql`select id from agent_tasks where workspace_id = ${scope.workspaceId}
            and owner_session_id = ${chat} and state = 'open' and not settled_by_answer
            order by number`,
        );
      if ((await its()).length === 0) return;
      await lock(tx, scope, []);
      for (const { id: taskId } of await its()) {
        await giveAgentTask(tx, scope, AGENT_TASK_CHAT_FACTS, nobody, { taskId, owner: null });
      }
    }),
  );
}
