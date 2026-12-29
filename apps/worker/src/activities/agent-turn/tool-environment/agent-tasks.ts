import {
  resolveSessionFirstPartyMcpTools,
  type Settings,
  withAgentTaskTools,
} from "@opengeni/config";
import {
  type FirstPartyMcpToolName,
  type Session,
  type WorkspaceSettings,
  WorkspaceSettingsSchema,
} from "@opengeni/contracts";
import { agentTaskRoots, type Database, handBackAgentTasks } from "@opengeni/db";

/**
 * Hands back the tasks of a chat that may not have their tools any more, such as one that
 * left the list of its workspace (docs/design/agent-tasks.md). That goes by what the chat is
 * set up with, so tools that are missing only from this turn cost it nothing. Nor do settings
 * that this release can't read, such as a value written by a newer one: they give no tools.
 */
export async function handBackTasksWithoutTools(
  db: Database,
  settings: Settings,
  session: Session,
  workspaceSettings: WorkspaceSettings,
  rootSessionId: string,
): Promise<void> {
  if (workspaceSettings.agentTasksEnabled !== true) return;
  if (!WorkspaceSettingsSchema.safeParse(workspaceSettings).success) return;
  const own = resolveSessionFirstPartyMcpTools(settings, session, workspaceSettings);
  const tools = withAgentTaskTools(settings, own, workspaceSettings, rootSessionId);
  if (tools.includes("task_set")) return;
  const { accountId, workspaceId, id } = session;
  await handBackAgentTasks(db, { accountId, workspaceId }, id);
}

/** A turn's tools with those of tasks, if its chat has them. If it lost them, its tasks go back. */
export async function withTaskToolsForTurn(
  chat: {
    db: Database;
    settings: Settings;
    session: Session;
    workspaceSettings: WorkspaceSettings;
  },
  tools: FirstPartyMcpToolName[],
): Promise<FirstPartyMcpToolName[]> {
  const { db, settings, session, workspaceSettings } = chat;
  const roots = await agentTaskRoots(db, session.workspaceId, workspaceSettings, [session]);
  const root = roots.get(session.id)!;
  await handBackTasksWithoutTools(db, settings, session, workspaceSettings, root);
  return withAgentTaskTools(settings, tools, workspaceSettings, root);
}
