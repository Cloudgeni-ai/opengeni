import {
  resolveSessionFirstPartyMcpTools,
  type Settings,
  withAgentTaskTools,
} from "@opengeni/config";
import type { Session, WorkspaceSettings } from "@opengeni/contracts";
import { type Database, handBackAgentTasks } from "@opengeni/db";

/**
 * Hands back the tasks of a chat that may not have their tools any more, such as one that
 * left the list of its workspace (docs/design/agent-tasks.md). That goes by what the chat is
 * set up with, so tools that are missing only from this turn cost it nothing.
 */
export async function handBackTasksWithoutTools(
  db: Database,
  settings: Settings,
  session: Session,
  workspaceSettings: WorkspaceSettings,
  rootSessionId: string,
): Promise<void> {
  if (workspaceSettings.agentTasksEnabled !== true) return;
  const own = resolveSessionFirstPartyMcpTools(settings, session, workspaceSettings);
  const tools = withAgentTaskTools(settings, own, workspaceSettings, rootSessionId);
  if (tools.includes("task_set")) return;
  const { accountId, workspaceId, id } = session;
  await handBackAgentTasks(db, { accountId, workspaceId }, id);
}
