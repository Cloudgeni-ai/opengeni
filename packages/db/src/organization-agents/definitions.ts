import {
  ORG_AGENTS_PER_ORGANIZATION_MAX,
  ORG_AGENT_CONFIG_MAX_BYTES,
  type OrgAgent,
  OrgAgentDefinition,
  type OrgAgentDefinitionInput,
  type OrgAgentManagedBy,
  type OrgAgentPublishOperation,
  type OrgAgentSummary,
  type OrgAgentToolCatalog as OrgAgentToolCatalogValue,
  type OrgAgentVersion,
  type OrgAgentVersionSource,
} from "@opengeni/contracts";
import { sql } from "drizzle-orm";
import { type Database, rawRows } from "../database";
import { orgAgentRunsOnProblem, resolveOrgAgentRunsOn } from "../organization-agent-compute";
import { nestedPostgresSqlState } from "../persistence-errors";
import { type OrgAgentActor, OrgAgentError } from "./errors";
import {
  AGENT_COLUMNS,
  type AgentRow,
  REVISION_COLUMNS,
  type RevisionRow,
  bumpAgent,
  loadAgent,
  lockKey,
  lockLiveAgent,
  mapSummary,
  mapVersion,
  pgArray,
  selectAgentRow,
  selectRevision,
} from "./rows";
import { audit, orgAgentConfigHash, withOrgAgentsScope } from "./scope";
import { finiteNumberOrZero } from "../column-values";

export async function listOrgAgents(
  db: Database,
  accountId: string,
  options: { includeArchived?: boolean } = {},
): Promise<OrgAgentSummary[]> {
  const rows = await withOrgAgentsScope(db, { accountId }, (tx) =>
    rawRows<AgentRow>(
      tx,
      sql`select ${AGENT_COLUMNS} from agents a
        where a.account_id = ${accountId}::uuid and a.scope = 'organization'
          ${options.includeArchived ? sql`` : sql`and a.archived_at is null`}
        order by lower(a.name), a.agent_key`,
    ),
  );
  return rows.map(mapSummary);
}

export async function getOrgAgent(
  db: Database,
  accountId: string,
  ref: { id: string } | { key: string },
  options: { includeArchived?: boolean } = {},
): Promise<OrgAgent | null> {
  return await withOrgAgentsScope(db, { accountId }, async (tx) => {
    const row = await selectAgentRow(tx, accountId, ref);
    if (!row || (row.archived_at !== null && !options.includeArchived)) return null;
    return await loadAgent(tx, accountId, row);
  });
}

export async function listOrgAgentVersions(
  db: Database,
  accountId: string,
  agentId: string,
): Promise<OrgAgentVersion[] | null> {
  return await withOrgAgentsScope(db, { accountId }, async (tx) => {
    const agent = await selectAgentRow(tx, accountId, { id: agentId });
    if (!agent) return null;
    const rows = await rawRows<RevisionRow>(
      tx,
      sql`select ${REVISION_COLUMNS} from agent_revisions r
        where r.account_id = ${accountId}::uuid and r.agent_id = ${agentId}::uuid
          and r.workspace_id is null
        order by r.revision desc`,
    );
    return rows.map(mapVersion);
  });
}

/** One version, or null when the agent or version does not exist. */
export async function getOrgAgentVersion(
  db: Database,
  accountId: string,
  agentId: string,
  version: number,
): Promise<OrgAgentVersion | null> {
  return await withOrgAgentsScope(db, { accountId }, async (tx) => {
    const agent = await selectAgentRow(tx, accountId, { id: agentId });
    if (!agent) return null;
    return await selectRevision(tx, accountId, agentId, version);
  });
}

// ---------------------------------------------------------------------------
// Validation shared by writes

/**
 * Refuses what a version cannot reference: unknown tool server keys, and a
 * Runs on machine or sandbox environment that is not this organization's
 * (Personal and workspace machines included).
 */
export async function assertDefinitionReferences(
  tx: Database,
  accountId: string,
  definition: OrgAgentDefinition,
): Promise<void> {
  await assertToolServersExist(tx, accountId, definition);
  const problem = await orgAgentRunsOnProblem(tx, accountId, definition.config.runsOn);
  if (problem) throw new OrgAgentError(422, problem.code, problem.message);
}

/** Refuses tool server keys this organization does not have (422, `details.missing`). */
async function assertToolServersExist(
  tx: Database,
  accountId: string,
  definition: OrgAgentDefinition,
): Promise<void> {
  const keys = [...new Set(definition.config.toolServers.map((server) => server.server))];
  if (keys.length === 0) return;
  const rows = await rawRows<{ server_key: string }>(
    tx,
    sql`select server_key from organization_tool_servers
      where account_id = ${accountId}::uuid and server_key = any(${pgArray(keys)}::text[])`,
  );
  const known = new Set(rows.map((row) => row.server_key));
  const missing = keys.filter((key) => !known.has(key));
  if (missing.length > 0) {
    throw new OrgAgentError(
      422,
      "tool_server_not_found",
      `This organization has no tool server ${missing.map((key) => `'${key}'`).join(", ")}.`,
      { missing },
    );
  }
}

export function assertConfigSize(definition: OrgAgentDefinition): void {
  if (Buffer.byteLength(JSON.stringify(definition.config)) > ORG_AGENT_CONFIG_MAX_BYTES) {
    throw new OrgAgentError(
      422,
      "agent_config_too_large",
      `An agent version's settings can be at most ${ORG_AGENT_CONFIG_MAX_BYTES} bytes.`,
    );
  }
}

/** The organization's shared workspaces among `workspaceIds`; refuses any other id. */
async function assertOrganizationWorkspaces(
  tx: Database,
  accountId: string,
  workspaceIds: readonly string[],
): Promise<string[]> {
  const ids = [...new Set(workspaceIds.map((id) => id.toLowerCase()))];
  if (ids.length === 0) return [];
  const rows = await rawRows<{ id: string }>(
    tx,
    sql`select w.id::text as id from workspaces w
      where w.account_id = ${accountId}::uuid and w.id = any(${pgArray(ids)}::uuid[])
        and w.id in (select workspace_id from list_organization_workspace_ids(${accountId}::uuid))`,
  );
  const known = new Set(rows.map((row) => row.id));
  const missing = ids.filter((id) => !known.has(id));
  if (missing.length > 0) {
    throw new OrgAgentError(
      422,
      "workspace_not_found",
      "An agent can be made available only in this organization's shared workspaces.",
      { missing },
    );
  }
  return ids;
}

export function parseDefinition(input: OrgAgentDefinitionInput): OrgAgentDefinition {
  return OrgAgentDefinition.parse(input);
}

export async function insertRevision(
  tx: Database,
  input: {
    accountId: string;
    agentId: string;
    revision: number;
    definition: OrgAgentDefinition;
    configHash: string;
    toolCatalog: OrgAgentToolCatalogValue | null;
    source: OrgAgentVersionSource;
    createdBySubjectId: string;
  },
): Promise<void> {
  // The machine or environment `runsOn` names now, saved by id with the version
  // (callers checked it already; an unresolved name stays null).
  const resolved = await resolveOrgAgentRunsOn(tx, input.accountId, input.definition.config.runsOn);
  const runsOnTarget = "target" in resolved ? resolved.target : null;
  await tx.execute(sql`insert into agent_revisions (agent_id, account_id, workspace_id, revision,
      name, description, instructions, created_by_subject_id, config, tool_catalog, source, config_hash,
      runs_on_target)
    values (${input.agentId}::uuid, ${input.accountId}::uuid, null, ${input.revision},
      ${input.definition.name}, ${input.definition.description}, ${input.definition.instructions},
      ${input.createdBySubjectId.slice(0, 1024)}, ${JSON.stringify(input.definition.config)}::jsonb,
      ${input.toolCatalog === null ? null : JSON.stringify(input.toolCatalog)}::jsonb,
      ${input.source}, ${input.configHash},
      ${runsOnTarget === null ? null : JSON.stringify(runsOnTarget)}::jsonb)`);
}

export async function revisionWithHash(
  tx: Database,
  accountId: string,
  agentId: string,
  configHash: string,
): Promise<number | null> {
  const [row] = await rawRows<{ revision: number }>(
    tx,
    sql`select revision from agent_revisions
      where account_id = ${accountId}::uuid and agent_id = ${agentId}::uuid
        and workspace_id is null and config_hash = ${configHash}`,
  );
  return row?.revision ?? null;
}

// ---------------------------------------------------------------------------
// Create, update, drafts

type CreateInput = {
  accountId: string;
  actor: OrgAgentActor;
  key: string;
  definition: OrgAgentDefinitionInput;
  workspaceIds?: readonly string[];
  toolCatalog?: OrgAgentToolCatalogValue | null;
};

export async function insertAgent(
  tx: Database,
  input: CreateInput & { managedBy: OrgAgentManagedBy; source: OrgAgentVersionSource },
): Promise<{ row: AgentRow; configHash: string }> {
  const definition = parseDefinition(input.definition);
  assertConfigSize(definition);
  // The per-key lock first (re-entrant for apply, which already holds it),
  // then the organization lock: the order apply and inline saves use, so a
  // Console create, a deploy and an inline save of one key serialize.
  await lockKey(tx, `org-agent-key:${input.accountId}:${input.key}`);
  await lockKey(tx, `org-agents:${input.accountId}`);
  if (await selectAgentRow(tx, input.accountId, { key: input.key })) {
    throw new OrgAgentError(
      409,
      "agent_key_taken",
      `An agent with key '${input.key}' already exists.`,
    );
  }
  const [count] = await rawRows<{ count: number }>(
    tx,
    sql`select count(*)::int as count from agents
      where account_id = ${input.accountId}::uuid and scope = 'organization'`,
  );
  if (finiteNumberOrZero(count?.count) >= ORG_AGENTS_PER_ORGANIZATION_MAX) {
    throw new OrgAgentError(
      429,
      "organization_agent_limit_reached",
      `An organization keeps at most ${ORG_AGENTS_PER_ORGANIZATION_MAX} agents.`,
    );
  }
  await assertDefinitionReferences(tx, input.accountId, definition);
  const workspaceIds = await assertOrganizationWorkspaces(
    tx,
    input.accountId,
    input.workspaceIds ?? [],
  );
  const configHash = orgAgentConfigHash(definition);
  let row: AgentRow | undefined;
  try {
    [row] = await rawRows<AgentRow>(
      tx,
      sql`insert into agents as a (account_id, workspace_id, scope, agent_key, visibility,
          owner_subject_id, name, name_key, description, origin, current_revision, managed_by,
          created_by_subject_id)
        values (${input.accountId}::uuid, null, 'organization', ${input.key}, 'workspace', null,
          ${definition.name}, lower(btrim(${definition.name})), ${definition.description}, 'app', 1,
          ${input.managedBy}, ${input.actor.subjectId.slice(0, 1024)})
        returning ${AGENT_COLUMNS}`,
    );
  } catch (error) {
    if (nestedPostgresSqlState(error) === "23505") {
      throw new OrgAgentError(
        409,
        "agent_key_taken",
        `An agent with key '${input.key}' already exists.`,
      );
    }
    throw error;
  }
  if (!row) throw new Error("Organization agent insert returned no row");
  await insertRevision(tx, {
    accountId: input.accountId,
    agentId: row.id,
    revision: 1,
    definition,
    configHash,
    toolCatalog: input.toolCatalog ?? null,
    source: input.source,
    createdBySubjectId: input.actor.subjectId,
  });
  for (const workspaceId of workspaceIds) {
    await tx.execute(sql`insert into agent_workspace_access
        (agent_id, account_id, workspace_id, enabled_by_subject_id)
      values (${row.id}::uuid, ${input.accountId}::uuid, ${workspaceId}::uuid,
        ${input.actor.subjectId.slice(0, 1024)})`);
  }
  return { row, configHash };
}

/** Creates a Console agent with an unpublished version 1. */
export async function createOrgAgent(db: Database, input: CreateInput): Promise<OrgAgent> {
  return await withOrgAgentsScope(db, { accountId: input.accountId }, async (tx) => {
    const { row, configHash } = await insertAgent(tx, {
      ...input,
      managedBy: "console",
      source: "console",
    });
    await audit(tx, {
      accountId: input.accountId,
      actor: input.actor,
      action: "agent.created",
      detail: { agentId: row.id, key: row.agent_key, name: row.name, version: 1, configHash },
    });
    return await loadAgent(tx, input.accountId, row);
  });
}

/** Sets where the agent is available besides the organization's managed workspaces. */
export async function updateOrgAgent(
  db: Database,
  input: {
    accountId: string;
    agentId: string;
    actor: OrgAgentActor;
    expectedVersion: number;
    workspaceIds?: readonly string[];
    /**
     * Workspaces the caller cannot see (an organization key limited to some
     * workspaces): their access rows are kept as they are, and `workspaceIds`
     * replaces only the rest. Omitted, `workspaceIds` replaces the whole list.
     */
    keepWorkspace?: (workspaceId: string) => boolean;
  },
): Promise<OrgAgent> {
  return await withOrgAgentsScope(db, { accountId: input.accountId }, async (tx) => {
    await lockLiveAgent(tx, input.accountId, input.agentId, input.expectedVersion);
    const detail: Record<string, unknown> = { agentId: input.agentId };
    if (input.workspaceIds !== undefined) {
      const next = await assertOrganizationWorkspaces(tx, input.accountId, input.workspaceIds);
      const current = (
        await rawRows<{ workspace_id: string }>(
          tx,
          sql`select workspace_id::text as workspace_id from agent_workspace_access
            where account_id = ${input.accountId}::uuid and agent_id = ${input.agentId}::uuid`,
        )
      ).map((row) => row.workspace_id);
      const removed = current.filter(
        (id) => !next.includes(id) && !(input.keepWorkspace?.(id) ?? false),
      );
      const added = next.filter((id) => !current.includes(id));
      if (removed.length > 0) {
        await tx.execute(sql`delete from agent_workspace_access
          where account_id = ${input.accountId}::uuid and agent_id = ${input.agentId}::uuid
            and workspace_id = any(${pgArray(removed)}::uuid[])`);
      }
      for (const workspaceId of added) {
        await tx.execute(sql`insert into agent_workspace_access
            (agent_id, account_id, workspace_id, enabled_by_subject_id)
          values (${input.agentId}::uuid, ${input.accountId}::uuid, ${workspaceId}::uuid,
            ${input.actor.subjectId.slice(0, 1024)})
          on conflict do nothing`);
      }
      detail.workspacesAdded = added;
      detail.workspacesRemoved = removed;
    }
    await bumpAgent(tx, input.accountId, input.agentId, null);
    await audit(tx, {
      accountId: input.accountId,
      actor: input.actor,
      action: "agent.updated",
      detail,
    });
    const row = await selectAgentRow(tx, input.accountId, { id: input.agentId });
    return await loadAgent(tx, input.accountId, row!);
  });
}

/**
 * Saves a new version of a Console agent (the newest, unpublished until a
 * publish). A definition whose config hash equals an existing version saves
 * nothing and returns that version (`created: false`).
 */
export async function saveOrgAgentDraft(
  db: Database,
  input: {
    accountId: string;
    agentId: string;
    actor: OrgAgentActor;
    expectedVersion: number;
    definition: OrgAgentDefinitionInput;
    toolCatalog?: OrgAgentToolCatalogValue | null;
  },
): Promise<{ agent: OrgAgent; version: OrgAgentVersion; created: boolean }> {
  const definition = parseDefinition(input.definition);
  assertConfigSize(definition);
  const configHash = orgAgentConfigHash(definition);
  return await withOrgAgentsScope(db, { accountId: input.accountId }, async (tx) => {
    const row = await lockLiveAgent(tx, input.accountId, input.agentId, input.expectedVersion);
    if (row.managed_by === "code") {
      throw new OrgAgentError(
        409,
        "agent_managed_by_code",
        "This agent is managed by code. Deploy a change, or switch it to Console.",
      );
    }
    const existing = await revisionWithHash(tx, input.accountId, input.agentId, configHash);
    if (existing !== null) {
      return {
        agent: await loadAgent(tx, input.accountId, row),
        version: (await selectRevision(tx, input.accountId, input.agentId, existing))!,
        created: false,
      };
    }
    await assertDefinitionReferences(tx, input.accountId, definition);
    const revision = row.current_revision + 1;
    await insertRevision(tx, {
      accountId: input.accountId,
      agentId: input.agentId,
      revision,
      definition,
      configHash,
      toolCatalog: input.toolCatalog ?? null,
      source: "console",
      createdBySubjectId: input.actor.subjectId,
    });
    await bumpAgent(
      tx,
      input.accountId,
      input.agentId,
      sql`current_revision = ${revision}, name = ${definition.name},
        name_key = lower(btrim(${definition.name})), description = ${definition.description}`,
    );
    await audit(tx, {
      accountId: input.accountId,
      actor: input.actor,
      action: "agent.version_saved",
      detail: { agentId: input.agentId, key: row.agent_key, version: revision, configHash },
    });
    const updated = await selectAgentRow(tx, input.accountId, { id: input.agentId });
    return {
      agent: await loadAgent(tx, input.accountId, updated!),
      version: (await selectRevision(tx, input.accountId, input.agentId, revision))!,
      created: true,
    };
  });
}

// ---------------------------------------------------------------------------
// Publish

export type OperationRow = {
  id: string;
  agent_id: string;
  from_revision: number | null;
  to_revision: number;
  move_running_chats: boolean;
  status: OrgAgentPublishOperation["status"];
  moved_count: number;
  failed_count: number;
  failure_reason: string | null;
  created_by_subject_id: string | null;
  created_at: Date | string;
  finished_at: Date | string | null;
};
