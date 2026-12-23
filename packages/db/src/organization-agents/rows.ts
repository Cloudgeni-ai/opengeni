import {
  type OrgAgent,
  type OrgAgentManagedBy,
  type OrgAgentSummary,
  OrgAgentToolCatalog,
  type OrgAgentVersion,
  OrgAgentVersionConfig,
  type OrgAgentVersionSource,
} from "@opengeni/contracts";
import { type SQL, sql } from "drizzle-orm";
import { type Database, rawRows } from "../database";
import { notFound, versionConflict } from "./errors";
import { isoOrNull } from "./scope";
import { isoFromColumn } from "../column-values";

/** A PostgreSQL array literal for a bound text[]/uuid[] parameter. */
export function pgArray(values: readonly string[]): string {
  return `{${values.map((value) => `"${value.replace(/["\\]/g, (char) => `\\${char}`)}"`).join(",")}}`;
}

export async function lockKey(tx: Database, key: string): Promise<void> {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${key}, 0))`);
}

// ---------------------------------------------------------------------------
// Agent rows and versions

export type AgentRow = {
  id: string;
  agent_key: string;
  name: string;
  description: string;
  managed_by: OrgAgentManagedBy;
  published_revision: number | null;
  current_revision: number;
  version: number;
  archived_at: Date | string | null;
  created_at: Date | string;
  updated_at: Date | string;
};

export const AGENT_COLUMNS =
  sql.raw(`a.id::text as id, a.agent_key, a.name, a.description, a.managed_by,
  a.published_revision, a.current_revision, a.version, a.archived_at, a.created_at, a.updated_at`);

export type RevisionRow = {
  revision: number;
  name: string;
  description: string;
  instructions: string;
  config: unknown;
  tool_catalog: unknown;
  source: OrgAgentVersionSource;
  config_hash: string;
  created_by_subject_id: string | null;
  created_at: Date | string;
  published_at: Date | string | null;
};

export const REVISION_COLUMNS =
  sql.raw(`r.revision, r.name, r.description, r.instructions, r.config,
  r.tool_catalog, r.source, r.config_hash, r.created_by_subject_id, r.created_at,
  (select max(op.created_at) from agent_publish_operations op
    where op.account_id = r.account_id and op.agent_id = r.agent_id
      and op.to_revision = r.revision) as published_at`);

export function mapSummary(row: AgentRow): OrgAgentSummary {
  return {
    id: row.id,
    key: row.agent_key,
    name: row.name,
    description: row.description,
    managedBy: row.managed_by,
    publishedVersion: row.published_revision,
    latestVersion: row.current_revision,
    rowVersion: row.version,
    archivedAt: isoOrNull(row.archived_at),
    createdAt: isoFromColumn(row.created_at),
    updatedAt: isoFromColumn(row.updated_at),
  };
}

export function mapVersion(row: RevisionRow): OrgAgentVersion {
  const config = OrgAgentVersionConfig.safeParse(row.config ?? {});
  const catalog =
    row.tool_catalog === null ? null : OrgAgentToolCatalog.safeParse(row.tool_catalog);
  return {
    version: row.revision,
    name: row.name,
    description: row.description,
    instructions: row.instructions,
    // A stored config always parsed when it was saved; a newer release's
    // fields are kept as stored rather than failing the read.
    config: config.success ? config.data : (row.config as OrgAgentVersion["config"]),
    toolCatalog: catalog === null ? null : catalog.success ? catalog.data : null,
    source: row.source,
    configHash: row.config_hash,
    createdBySubjectId: row.created_by_subject_id,
    createdAt: isoFromColumn(row.created_at),
    publishedAt: isoOrNull(row.published_at),
  };
}

export async function selectAgentRow(
  tx: Database,
  accountId: string,
  ref: { id: string } | { key: string },
  options: { forUpdate?: boolean } = {},
): Promise<AgentRow | null> {
  const [row] = await rawRows<AgentRow>(
    tx,
    sql`select ${AGENT_COLUMNS} from agents a
      where a.account_id = ${accountId}::uuid and a.scope = 'organization'
        and ${"id" in ref ? sql`a.id = ${ref.id}::uuid` : sql`a.agent_key = ${ref.key}`}
      ${options.forUpdate ? sql`for update` : sql``}`,
  );
  return row ?? null;
}

export async function selectRevision(
  tx: Database,
  accountId: string,
  agentId: string,
  revision: number,
): Promise<OrgAgentVersion | null> {
  const [row] = await rawRows<RevisionRow>(
    tx,
    sql`select ${REVISION_COLUMNS} from agent_revisions r
      where r.account_id = ${accountId}::uuid and r.agent_id = ${agentId}::uuid
        and r.workspace_id is null and r.revision = ${revision}`,
  );
  return row ? mapVersion(row) : null;
}

export async function loadAgent(tx: Database, accountId: string, row: AgentRow): Promise<OrgAgent> {
  const published =
    row.published_revision === null
      ? null
      : await selectRevision(tx, accountId, row.id, row.published_revision);
  const draft =
    row.published_revision === null || row.current_revision > row.published_revision
      ? await selectRevision(tx, accountId, row.id, row.current_revision)
      : null;
  const access = await rawRows<{ workspace_id: string }>(
    tx,
    sql`select workspace_id::text as workspace_id from agent_workspace_access
      where account_id = ${accountId}::uuid and agent_id = ${row.id}::uuid
      order by workspace_id`,
  );
  return {
    ...mapSummary(row),
    published,
    draft,
    workspaceIds: access.map((entry) => entry.workspace_id),
  };
}

/** Locks the agent row for a write; archived agents are not found. */
export async function lockLiveAgent(
  tx: Database,
  accountId: string,
  agentId: string,
  expectedVersion: number | undefined,
): Promise<AgentRow> {
  const row = await selectAgentRow(tx, accountId, { id: agentId }, { forUpdate: true });
  if (!row || row.archived_at !== null) throw notFound();
  if (expectedVersion !== undefined && expectedVersion !== row.version) {
    throw versionConflict(row.version);
  }
  return row;
}

export async function bumpAgent(
  tx: Database,
  accountId: string,
  agentId: string,
  set: SQL | null,
): Promise<void> {
  await tx.execute(sql`update agents set ${set ? sql`${set}, ` : sql``}version = version + 1, updated_at = now()
    where account_id = ${accountId}::uuid and id = ${agentId}::uuid and scope = 'organization'`);
}
