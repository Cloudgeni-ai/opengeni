import {
  type AccessGrant,
  type ResourceRef,
  type ScheduledTask,
  automationBringsRepositoryAsync,
} from "@opengeni/contracts";
import { type Database, getAgent, getSession } from "@opengeni/db";
import { isDeepStrictEqual } from "node:util";
import {
  type AgentRepositoryChat,
  agentRepositoriesChatOpens,
  agentRepositoriesStillShared,
  eventTriggersUseGitHub,
} from "../ready-made-setup-readiness";

/**
 * `automationBringsRepository` on the server. Runs that continue a chat (an
 * existing chat, or its own reusable chat once made, `chatId`) have only what
 * that chat holds; others follow the new-chat rule, each trigger's source kind
 * read from the workspace.
 */
export async function triggerBringsRepository(
  db: Database,
  workspaceId: string,
  task: Parameters<typeof automationBringsRepositoryAsync>[0],
  chatId: string | null,
): Promise<boolean> {
  if (chatId) return targetChatHasRepository(db, workspaceId, chatId);
  // An existing chat that's gone has nothing.
  if (task.runMode === "existing_session") return false;
  return automationBringsRepositoryAsync(task, async (trigger) =>
    (await eventTriggersUseGitHub(db, workspaceId, [trigger])) ? "github" : null,
  );
}

/**
 * Whether an automation's runs, as saved, have a repository to work in: one
 * they bring (`triggerBringsRepository`), or one of its agent's that the
 * workspace's GitHub App still shares and, when they continue a chat, that
 * the chat gets (`agentRepositoriesChatOpens`).
 */
export async function automationRunsHaveRepository(
  db: Database,
  grant: AccessGrant,
  task: ScheduledTask,
): Promise<boolean> {
  const chatId = automationChatId(task);
  if (await triggerBringsRepository(db, task.workspaceId, task, chatId)) return true;
  const agentId = task.agentConfig.agentId;
  if (!agentId) return false;
  const agent = await getAgent(
    db,
    { accountId: grant.accountId, workspaceId: task.workspaceId },
    agentId,
  );
  const shared = await agentRepositoriesStillShared(
    db,
    task.workspaceId,
    agent?.repositories ?? [],
  );
  if (shared.length === 0) return false;
  const chat = await runChat(db, task.workspaceId, chatId, task.agentConfig.resources);
  return chat ? agentRepositoriesChatOpens(shared, chat).length > 0 : true;
}

/** The chat an automation's runs post into: an existing chat, or its own reusable one once made. */
export function automationChatId(
  task: Pick<ScheduledTask, "runMode" | "targetSessionId" | "reusableSessionId">,
): string | null {
  if (task.runMode === "existing_session") return task.targetSessionId ?? null;
  if (task.runMode === "reusable_session") return task.reusableSessionId ?? null;
  return null;
}

/**
 * The chat an automation's runs continue, as they find it, or, when they make
 * one, the resources it starts with (the automation's own, before the
 * agent's repositories are added).
 */
export async function runChat(
  db: Database,
  workspaceId: string,
  chatId: string | null | undefined,
  resources: readonly ResourceRef[] | null | undefined,
): Promise<AgentRepositoryChat | null> {
  if (chatId) return await targetChat(db, workspaceId, chatId);
  return { resources: resources ?? [], newChat: true };
}

/** The chat an automation posts into, as its runs find it. */
async function targetChat(
  db: Database,
  workspaceId: string,
  targetSessionId: string | null | undefined,
): Promise<AgentRepositoryChat | null> {
  if (!targetSessionId) return null;
  return await getSession(db, workspaceId, targetSessionId);
}

/** Whether the chat an automation posts into has a repository open. */
async function targetChatHasRepository(
  db: Database,
  workspaceId: string,
  targetSessionId: string | null | undefined,
): Promise<boolean> {
  if (!targetSessionId) return false;
  const target = await getSession(db, workspaceId, targetSessionId);
  return (target?.resources ?? []).some((resource) => resource.kind === "repository");
}

type RepositorySourceTrigger = {
  sourceId: string;
  conditions?: readonly { field: string; op: string; value?: unknown }[] | undefined;
};

/**
 * Whether an edit changes where an automation's runs get a repository when
 * its agent has none: its run mode, schedule, event triggers' sources or
 * repository filters, its own
 * resources (repositories, and files that can take a repository's folder), or
 * the chat it posts into.
 */
export function automationRepositorySourceChanges(
  existing: Pick<
    ScheduledTask,
    "runMode" | "schedule" | "agentConfig" | "targetSessionId" | "events"
  >,
  next: {
    runMode: ScheduledTask["runMode"];
    schedule?: ScheduledTask["schedule"] | undefined;
    /**
     * The edit's event triggers, when it sends them; only their sources and
     * repository filters matter.
     */
    events?: { triggers?: readonly RepositorySourceTrigger[] } | null | undefined;
    agentConfig?: ScheduledTask["agentConfig"] | undefined;
    targetSessionId: string | null | undefined;
  },
): boolean {
  // Any resource: a file can take the folder an agent repository needs.
  const resources = (config: ScheduledTask["agentConfig"]) => config.resources ?? [];
  // Each trigger's source with its repository filter: which repository an
  // event's run opens, and so whether its folder is free.
  const sources = (events: { triggers?: readonly RepositorySourceTrigger[] } | null | undefined) =>
    [
      ...new Set(
        (events?.triggers ?? []).map((trigger) =>
          JSON.stringify([
            trigger.sourceId,
            (trigger.conditions ?? [])
              .filter((condition) => condition.field === "data.repository.full_name")
              .map((condition) => [condition.op, condition.value ?? null])
              .sort((a, b) => (JSON.stringify(a) < JSON.stringify(b) ? -1 : 1)),
          ]),
        ),
      ),
    ].sort();
  return (
    next.runMode !== existing.runMode ||
    (next.schedule !== undefined && !isDeepStrictEqual(next.schedule, existing.schedule)) ||
    (next.events !== undefined &&
      !isDeepStrictEqual(sources(next.events), sources(existing.events))) ||
    (next.agentConfig !== undefined &&
      !isDeepStrictEqual(resources(next.agentConfig), resources(existing.agentConfig))) ||
    (next.runMode === "existing_session" &&
      (next.targetSessionId ?? null) !== (existing.targetSessionId ?? null))
  );
}
