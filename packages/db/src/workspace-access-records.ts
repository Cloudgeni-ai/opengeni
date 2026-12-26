import {
  allAgentCapabilities,
  FirstPartyMcpToolName,
  legacyEffectiveAgentCapabilities,
  SessionToolPolicy,
  ToolRef,
} from "@opengeni/contracts";
import { accessWithin, type AccessValues } from "@opengeni/contracts/app-action-access-within";
import type {
  WorkspaceAccessCheck,
  WorkspaceAccessHolder,
  WorkspaceAccessRecord,
  WorkspaceAccessShared,
} from "@opengeni/contracts/app-action-workspace-access";
import { type SQL, sql } from "drizzle-orm";

import { type Database, rawRows, setSubjectRlsContext, withRlsContext } from "./database";
import { getAgentLearningSettings, getKnowledgeEntryReach } from "./knowledge-entries";
import { getVault } from "./vaults";

/* What a session with full access in its workspace asks the server before a
   call: whether what it changes, shows or gives stays within what is there
   already (workspaceAccessDecision). Read as the person who gave it, so what
   they can't see isn't found, and a read that fails throws: both ask. */

type Person = { accountId: string; workspaceId: string; subjectId: string };
/** The person, in the chat that calls. */
export type WorkspaceAccessCaller = Person & { sessionId: string };

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/** An editable document's id, which its table keeps as text. */
const DOCUMENT_ID = /^[0-9a-f]{32}$/;

const human = (person: Person) => ({
  accountId: person.accountId,
  workspaceId: person.workspaceId,
  actor: {
    kind: "human" as const,
    principalKind: "human_session" as const,
    subjectId: person.subjectId,
    writeScopes: [],
    settingsScopes: [],
    review: false,
  },
});

/** One row of a table the person's own database role reads directly, or null. */
async function readRow<Row extends Record<string, unknown>>(
  db: Database,
  person: Person,
  id: string,
  columns: SQL,
  from: SQL,
): Promise<Row | null> {
  return await withRlsContext(db, person, async (scopedDb) => {
    await setSubjectRlsContext(scopedDb, person.subjectId);
    const rows = await rawRows<Row>(
      scopedDb,
      sql`select ${columns} from ${from}
        and account_id = ${person.accountId}::uuid
        and id = ${UUID.test(id) ? sql`${id}::uuid` : id}`,
    );
    return rows.length === 1 ? rows[0]! : null;
  });
}

const row =
  (keptHere: (workspaceId: string) => SQL) =>
  async (db: Database, person: Person, id: string): Promise<boolean> =>
    (await readRow(db, person, id, sql`id::text as id`, keptHere(person.workspaceId))) !== null;

const KEPT_HERE: Readonly<
  Record<
    WorkspaceAccessRecord["kind"],
    (db: Database, person: Person, id: string) => Promise<boolean>
  >
> = {
  rig: row(
    (workspaceId) =>
      sql`rigs where workspace_id = ${workspaceId}::uuid and authority_scope = 'workspace'`,
  ),
  agent: row(
    (workspaceId) =>
      sql`agents where workspace_id = ${workspaceId}::uuid and organization_access is not true`,
  ),
  document: row(
    (workspaceId) =>
      sql`documents where workspace_id = ${workspaceId}::uuid and authority_kind = 'workspace'`,
  ),
  skill: row(
    (workspaceId) =>
      sql`preference_registry_preferences
        where scope_workspace_id = ${workspaceId}::uuid and scope = 'workspace'`,
  ),
  connection: row(
    (workspaceId) =>
      sql`connections where workspace_id = ${workspaceId}::uuid
        and authority_scope = 'workspace' and subject_id is null`,
  ),
  // These two are read only through their own routines.
  knowledge: async (db, person, id) => {
    const entry = await getKnowledgeEntryReach(db, human(person), id);
    return entry?.scope === "workspace" && entry.originWorkspaceId === person.workspaceId;
  },
  vault: async (db, person, id) => {
    const vault = await getVault(db, { kind: "subject", ...person }, { vaultId: id });
    return vault.ownerKind === "workspace" && vault.workspaceId === person.workspaceId;
  },
};

/** The tables of what has a visibility, with those of its rows the workspace sees. */
const VISIBLE_HERE: Readonly<Record<WorkspaceAccessShared["kind"], SQL>> = {
  chat: sql`sessions where visibility = 'workspace_shared'`,
  file: sql`files where private_owner_subject_ids is null`,
  app: sql`workspace_artifacts where visibility = 'workspace_shared'`,
  document: sql`editable_artifacts where visibility = 'workspace_shared'`,
  agent: sql`agents where visibility = 'workspace'`,
  schedule: sql`scheduled_tasks where visibility = 'workspace_shared'`,
  project: sql`channels where visibility = 'workspace_shared'`,
  event_source: sql`event_sources where visibility = 'workspace'`,
};

/** What each holder's stored row gives, by the names the comparisons read. */
const HELD: Readonly<Record<Exclude<WorkspaceAccessHolder["kind"], "own_chat">, [SQL, SQL]>> = {
  chat: [
    sql`first_party_mcp_permissions as permissions, vault_policy as vaults,
      agent_config as capabilities, resources as "personalRepositories",
      jsonb_build_object('policy', tool_policy, 'tools', tools,
        'permissions', first_party_mcp_permissions,
        'firstPartyMcpTools', first_party_mcp_tools) as "toolPolicy",
      jsonb_build_object('policy', tool_policy, 'tools', tools,
        'firstPartyMcpTools', first_party_mcp_tools,
        'workspaceFirstPartyMcpTools', (
          select settings->'sessionToolDefaults'->'firstPartyMcpTools' from workspaces
          where workspaces.id = sessions.workspace_id)) as "chatTools"`,
    sql`sessions where true`,
  ],
  schedule: [
    sql`creator_first_party_mcp_permissions as permissions, vault_policy as vaults,
      agent_config as "scheduleConfig", agent_config->'pinnedAccounts' as "pinnedAccounts"`,
    sql`scheduled_tasks where deleted_at is null`,
  ],
  agent: [
    sql`tool_permissions as "toolRules", cloud_identities as identities, repositories,
      edit_access as "editAccess"`,
    sql`agents where true`,
  ],
  workspace: [
    sql`settings->'sessionToolDefaults' as "sessionToolDefaults",
      settings->'sessionAgentDefaults' as "sessionAgentDefaults",
      settings->'slackReactionSummon' as "slackReactionSummon"`,
    sql`workspaces where true`,
  ],
};

async function heldAccess(
  db: Database,
  caller: WorkspaceAccessCaller,
  holder: WorkspaceAccessHolder,
): Promise<AccessValues | null> {
  const [kind, id] =
    holder.kind === "own_chat"
      ? (["chat", caller.sessionId] as const)
      : holder.kind === "workspace"
        ? ([holder.kind, caller.workspaceId] as const)
        : ([holder.kind, holder.id] as const);
  if (!UUID.test(id)) return null;
  const [columns, table] = HELD[kind];
  const here = kind === "workspace" ? sql`` : sql` and workspace_id = ${caller.workspaceId}::uuid`;
  const held = await readRow<AccessValues>(db, caller, id, columns, sql`${table}${here}`);
  return holder.kind === "own_chat" && held && held.capabilities === null
    ? { ...held, capabilities: { capabilities: unrecordedCapabilities(held.chatTools) } }
    : held;
}

/**
 * What a chat from before chats kept what they may use can do: everything
 * while it follows all the workspace's defaults, else what its tools come to.
 */
function unrecordedCapabilities(chatTools: unknown) {
  const { policy, tools, firstPartyMcpTools } = chatTools as Record<string, unknown>;
  const toolPolicy = SessionToolPolicy.parse(policy);
  if (
    toolPolicy.mode === "workspace_default" &&
    toolPolicy.firstPartyMode === "workspace_default" &&
    !toolPolicy.excludedMcpServerIds?.length
  )
    return allAgentCapabilities();
  return legacyEffectiveAgentCapabilities({
    firstPartyMcpTools:
      FirstPartyMcpToolName.array()
        .nullable()
        .parse(firstPartyMcpTools ?? null) ?? [],
    tools: ToolRef.array().parse(tools),
    toolPolicy,
    // The workspace's setting, which a new chat follows too.
    humanInputEnabled: true,
  });
}

/** Whether nothing the person set sends this kind of learning to a review, or stops it. */
async function learningIsAutomatic(
  db: Database,
  caller: WorkspaceAccessCaller,
  learning: "knowledge" | "instructions" | "skills",
): Promise<boolean> {
  const settings = await Promise.all([
    getAgentLearningSettings(db, human(caller), "workspace"),
    getAgentLearningSettings(db, human(caller), "personal"),
    getAgentLearningSettings(db, human(caller), "context", { kind: "chat", id: caller.sessionId }),
  ]);
  return settings.every(({ settings: modes }) =>
    [undefined, "inherit", "automatic"].includes(modes[learning]),
  );
}

/**
 * Whether one check of a call holds. For a session with full access in its
 * workspace, as the person who gave it: the API asks before it runs the call,
 * the worker to know whether to show them a card.
 */
export async function workspaceAccessCheckHolds(
  db: Database,
  caller: WorkspaceAccessCaller,
  check: WorkspaceAccessCheck,
): Promise<boolean> {
  switch (check.kind) {
    case "own":
      return (
        UUID.test(check.record.id) &&
        (await KEPT_HERE[check.record.kind](db, caller, check.record.id))
      );
    case "shared":
      return (
        (check.item.kind === "document" ? DOCUMENT_ID : UUID).test(check.item.id) &&
        (await readRow(
          db,
          caller,
          check.item.id,
          sql`id::text as id`,
          sql`${VISIBLE_HERE[check.item.kind]} and workspace_id = ${caller.workspaceId}::uuid`,
        )) !== null
      );
    case "within": {
      const held = await heldAccess(db, caller, check.holder);
      return held !== null && accessWithin(check.wants, held);
    }
    case "nothing_blocked": {
      const { connectionId } = check;
      return await withRlsContext(db, caller, async (scopedDb) => {
        const blocked = await rawRows<{ id: string }>(
          scopedDb,
          sql`select id::text as id from connector_action_policies
            where workspace_id = ${caller.workspaceId}::uuid and policy = 'block'
              ${connectionId === null ? sql`` : sql`and connection_id = ${connectionId}`}
            limit 1`,
        );
        return blocked.length === 0;
      });
    }
    case "automatic":
      return await learningIsAutomatic(db, caller, check.learning);
    case "goal": {
      if (!UUID.test(check.sessionId)) return false;
      return await withRlsContext(db, caller, async (scopedDb) => {
        await setSubjectRlsContext(scopedDb, caller.subjectId);
        const [goal] = await rawRows<{ policy: string }>(
          scopedDb,
          sql`select mutation_policy as policy from session_goals
            where workspace_id = ${caller.workspaceId}::uuid
              and session_id = ${check.sessionId}::uuid`,
        );
        // Without a goal nothing waits for a review; the route says it is gone.
        if (!goal) return check.mutationPolicy === undefined;
        const { mutationPolicy } = check;
        return (
          goal.policy !== "review_changes" &&
          (mutationPolicy === undefined ||
            mutationPolicy === "review_changes" ||
            mutationPolicy === goal.policy)
        );
      });
    }
  }
}
