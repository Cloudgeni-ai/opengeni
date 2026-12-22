import type { OrgAgent, OrgAgentManagedBy, WorkspaceOrgAgent } from "@opengeni/contracts";
import { sql } from "drizzle-orm";
import { type Database, rawRows, withAccountRls } from "../database";
import type { OrgAgentActor } from "./errors";
import { bumpAgent, loadAgent, lockKey, lockLiveAgent, selectAgentRow } from "./rows";
import { audit, withOrgAgentsScope } from "./scope";

/**
 * Archives an agent: new chats can no longer name it, and it leaves every
 * list. Its versions and chats are kept; a code deploy of a code agent's key
 * restores it.
 */
export async function archiveOrgAgent(
  db: Database,
  input: { accountId: string; agentId: string; actor: OrgAgentActor; expectedVersion: number },
): Promise<OrgAgent> {
  return await withOrgAgentsScope(db, { accountId: input.accountId }, async (tx) => {
    const row = await lockLiveAgent(tx, input.accountId, input.agentId, input.expectedVersion);
    await bumpAgent(tx, input.accountId, input.agentId, sql`archived_at = now()`);
    await audit(tx, {
      accountId: input.accountId,
      actor: input.actor,
      action: "agent.archived",
      detail: { agentId: input.agentId, key: row.agent_key },
    });
    const updated = await selectAgentRow(tx, input.accountId, { id: input.agentId });
    return await loadAgent(tx, input.accountId, updated!);
  });
}

// ---------------------------------------------------------------------------
// Reach and the Console test workspace

/**
 * Whether chats in `workspaceId` may use the organization agent: the
 * workspace is one the organization manages (Console test workspace
 * included), or the agent was made available there. Runs in the caller's
 * transaction (account context, or that workspace's context). It does not
 * check that the agent exists, is published or is not archived.
 */
export async function orgAgentReachableInWorkspace(
  tx: Database,
  input: { accountId: string; agentId: string; workspaceId: string },
): Promise<boolean> {
  const [row] = await rawRows<{ reachable: boolean }>(
    tx,
    sql`select (
        exists (select 1 from organization_managed_workspaces m
          where m.account_id = ${input.accountId}::uuid and m.workspace_id = ${input.workspaceId}::uuid)
        or exists (select 1 from agent_workspace_access x
          where x.account_id = ${input.accountId}::uuid and x.agent_id = ${input.agentId}::uuid
            and x.workspace_id = ${input.workspaceId}::uuid)
      ) as reachable`,
  );
  return row?.reachable === true;
}

/** Whether `workspaceId` is the organization's Console test workspace (drafts run only there). */
export async function isOrgAgentTestWorkspace(
  tx: Database,
  input: { accountId: string; workspaceId: string },
): Promise<boolean> {
  const [row] = await rawRows<{ found: number }>(
    tx,
    sql`select 1 as found from organization_managed_workspaces
      where account_id = ${input.accountId}::uuid and workspace_id = ${input.workspaceId}::uuid
        and source = 'console_test'`,
  );
  return !!row;
}

export async function findOrgAgentTestWorkspace(
  db: Database,
  accountId: string,
): Promise<string | null> {
  const [row] = await withAccountRls(db, accountId, (tx) =>
    rawRows<{ workspace_id: string }>(
      tx,
      sql`select workspace_id::text as workspace_id from organization_managed_workspaces
        where account_id = ${accountId}::uuid and source = 'console_test'
        order by created_at limit 1`,
    ),
  );
  return row?.workspace_id ?? null;
}

/**
 * The organization's Console test workspace, created (with `create`, in this
 * transaction) and marked `console_test` when it does not exist yet.
 */
export async function ensureOrgAgentTestWorkspace(
  db: Database,
  input: {
    accountId: string;
    actor: OrgAgentActor;
    create: (tx: Database) => Promise<{ id: string }>;
  },
): Promise<{ workspaceId: string; created: boolean }> {
  return await withAccountRls(db, input.accountId, async (tx) => {
    await lockKey(tx, `org-agent-test-workspace:${input.accountId}`);
    const [existing] = await rawRows<{ workspace_id: string }>(
      tx,
      sql`select workspace_id::text as workspace_id from organization_managed_workspaces
        where account_id = ${input.accountId}::uuid and source = 'console_test'
        order by created_at limit 1`,
    );
    if (existing) return { workspaceId: existing.workspace_id, created: false };
    const workspace = await input.create(tx);
    await tx.execute(sql`select set_config('opengeni.account_id', ${input.accountId}, true),
      set_config('opengeni.workspace_id', '', true)`);
    await tx.execute(sql`insert into organization_managed_workspaces
        (account_id, workspace_id, source, marked_by_subject_id)
      values (${input.accountId}::uuid, ${workspace.id}::uuid, 'console_test',
        ${input.actor.subjectId.slice(0, 512)})`);
    await audit(tx, {
      accountId: input.accountId,
      actor: input.actor,
      action: "workspace.kind_changed",
      workspaceId: workspace.id,
      detail: { from: "team", to: "managed", source: "console_test" },
    });
    return { workspaceId: workspace.id, created: true };
  });
}

/** Published, live organization agents chats in this workspace can name. */
export async function listOrgAgentsForWorkspace(
  db: Database,
  input: { accountId: string; workspaceId: string },
): Promise<WorkspaceOrgAgent[]> {
  const rows = await withOrgAgentsScope(db, input, (tx) =>
    rawRows<{
      id: string;
      agent_key: string;
      name: string;
      description: string;
      managed_by: OrgAgentManagedBy;
      published_revision: number;
    }>(
      tx,
      sql`select a.id::text as id, a.agent_key, r.name, r.description, a.managed_by,
          a.published_revision
        from agents a
        join agent_revisions r on r.account_id = a.account_id and r.agent_id = a.id
          and r.workspace_id is null and r.revision = a.published_revision
        where a.account_id = ${input.accountId}::uuid and a.scope = 'organization'
          and a.archived_at is null and a.published_revision is not null
          and (
            exists (select 1 from organization_managed_workspaces m
              where m.account_id = a.account_id and m.workspace_id = ${input.workspaceId}::uuid)
            or exists (select 1 from agent_workspace_access x
              where x.account_id = a.account_id and x.agent_id = a.id
                and x.workspace_id = ${input.workspaceId}::uuid)
          )
        order by lower(r.name), a.agent_key`,
    ),
  );
  return rows.map((row) => ({
    id: row.id,
    key: row.agent_key,
    name: row.name,
    description: row.description,
    managedBy: row.managed_by,
    publishedVersion: row.published_revision,
  }));
}
