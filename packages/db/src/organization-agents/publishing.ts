import type {
  ApplyOrgAgentResponse,
  OrgAgent,
  OrgAgentDefinitionInput,
  OrgAgentManagedBy,
  OrgAgentPublishOperation,
  OrgAgentToolCatalog as OrgAgentToolCatalogValue,
} from "@opengeni/contracts";
import { sql } from "drizzle-orm";
import { type Database, rawRows } from "../database";
import {
  type OperationRow,
  assertConfigSize,
  assertDefinitionReferences,
  insertAgent,
  insertRevision,
  parseDefinition,
  revisionWithHash,
} from "./definitions";
import { type OrgAgentActor, OrgAgentError, notFound, versionConflict } from "./errors";
import {
  type AgentRow,
  bumpAgent,
  loadAgent,
  lockKey,
  lockLiveAgent,
  selectAgentRow,
  selectRevision,
} from "./rows";
import { audit, isoOrNull, orgAgentConfigHash, withOrgAgentsScope } from "./scope";
import { isoFromColumn, finiteNumberOrZero } from "../column-values";

const OPERATION_COLUMNS = sql.raw(`id::text as id, agent_id::text as agent_id, from_revision,
  to_revision, move_running_chats, status, moved_count, failed_count, failure_reason,
  created_by_subject_id, created_at, finished_at`);

function mapOperation(row: OperationRow): OrgAgentPublishOperation {
  return {
    id: row.id,
    agentId: row.agent_id,
    fromVersion: row.from_revision,
    toVersion: row.to_revision,
    moveRunningChats: row.move_running_chats,
    status: row.status,
    movedCount: finiteNumberOrZero(row.moved_count),
    failedCount: finiteNumberOrZero(row.failed_count),
    failureReason: row.failure_reason,
    createdBySubjectId: row.created_by_subject_id,
    createdAt: isoFromColumn(row.created_at),
    finishedAt: isoOrNull(row.finished_at),
  };
}

async function publishLocked(
  tx: Database,
  input: {
    accountId: string;
    row: AgentRow;
    actor: OrgAgentActor;
    version: number;
    moveRunningChats: boolean;
  },
): Promise<OrgAgentPublishOperation> {
  if (!(await selectRevision(tx, input.accountId, input.row.id, input.version))) {
    throw new OrgAgentError(
      404,
      "agent_version_not_found",
      `Version ${input.version} does not exist.`,
    );
  }
  await bumpAgent(tx, input.accountId, input.row.id, sql`published_revision = ${input.version}`);
  // An earlier move that never started (the API stopped before starting it)
  // will not run now: this publish decides the version. Publishes of one
  // agent are serialized by its row lock.
  await tx.execute(sql`update agent_publish_operations
    set status = 'failed', failure_reason = 'superseded', finished_at = now()
    where account_id = ${input.accountId}::uuid and agent_id = ${input.row.id}::uuid
      and status = 'pending'`);
  const [operation] = await rawRows<OperationRow>(
    tx,
    sql`insert into agent_publish_operations (account_id, agent_id, from_revision, to_revision,
        move_running_chats, status, created_by_subject_id, finished_at)
      values (${input.accountId}::uuid, ${input.row.id}::uuid, ${input.row.published_revision},
        ${input.version}, ${input.moveRunningChats},
        ${input.moveRunningChats ? "pending" : "succeeded"}, ${input.actor.subjectId.slice(0, 1024)},
        ${input.moveRunningChats ? null : sql`now()`})
      returning ${OPERATION_COLUMNS}`,
  );
  await audit(tx, {
    accountId: input.accountId,
    actor: input.actor,
    action: "agent.published",
    detail: {
      agentId: input.row.id,
      key: input.row.agent_key,
      fromVersion: input.row.published_revision,
      toVersion: input.version,
      rollback:
        input.row.published_revision !== null && input.version < input.row.published_revision,
      moveRunningChats: input.moveRunningChats,
      operationId: operation!.id,
    },
  });
  return mapOperation(operation!);
}

/**
 * Publishes a version (an older one is a rollback). Without
 * `moveRunningChats` the operation succeeds at once; with it the operation is
 * `pending` until the move workflow runs it.
 */
export async function publishOrgAgent(
  db: Database,
  input: {
    accountId: string;
    agentId: string;
    actor: OrgAgentActor;
    version: number;
    moveRunningChats: boolean;
    expectedVersion: number;
  },
): Promise<{ agent: OrgAgent; operation: OrgAgentPublishOperation }> {
  return await withOrgAgentsScope(db, { accountId: input.accountId }, async (tx) => {
    const row = await lockLiveAgent(tx, input.accountId, input.agentId, input.expectedVersion);
    if (row.managed_by === "code") {
      throw new OrgAgentError(
        409,
        "agent_managed_by_code",
        "This agent is managed by code. Publish it with a deploy, or switch it to Console.",
      );
    }
    const operation = await publishLocked(tx, { ...input, row });
    const updated = await selectAgentRow(tx, input.accountId, { id: input.agentId });
    return { agent: await loadAgent(tx, input.accountId, updated!), operation };
  });
}

export async function listOrgAgentPublishOperations(
  db: Database,
  accountId: string,
  agentId: string,
  limit = 50,
): Promise<OrgAgentPublishOperation[] | null> {
  return await withOrgAgentsScope(db, { accountId }, async (tx) => {
    if (!(await selectAgentRow(tx, accountId, { id: agentId }))) return null;
    const rows = await rawRows<OperationRow>(
      tx,
      sql`select ${OPERATION_COLUMNS} from agent_publish_operations
        where account_id = ${accountId}::uuid and agent_id = ${agentId}::uuid
        order by created_at desc, id desc limit ${Math.max(1, Math.min(limit, 200))}`,
    );
    return rows.map(mapOperation);
  });
}

export type OrgAgentPublishMoveFailure = "move_unavailable" | "move_start_failed";

/**
 * A `moveRunningChats` operation whose move could not start: marked `failed`
 * with the reason, unless the move already began. Returns the operation as it
 * is now (null when it is gone). The version stays published.
 */
export async function failPendingOrgAgentPublishOperation(
  db: Database,
  input: { accountId: string; operationId: string; reason: OrgAgentPublishMoveFailure },
): Promise<OrgAgentPublishOperation | null> {
  return await withOrgAgentsScope(db, { accountId: input.accountId }, async (tx) => {
    await tx.execute(sql`update agent_publish_operations
      set status = 'failed', failure_reason = ${input.reason}, finished_at = now()
      where account_id = ${input.accountId}::uuid and id = ${input.operationId}::uuid
        and status = 'pending'`);
    const [row] = await rawRows<OperationRow>(
      tx,
      sql`select ${OPERATION_COLUMNS} from agent_publish_operations
        where account_id = ${input.accountId}::uuid and id = ${input.operationId}::uuid`,
    );
    return row ? mapOperation(row) : null;
  });
}

// ---------------------------------------------------------------------------
// Code deploys (apply by key)

/**
 * The code deploy: creates a code-managed agent for an unknown key, saves a
 * version unless one with the same config hash exists (that version is
 * reused), and publishes it when asked. `dryRun` reports the same outcome
 * without writing. A Console-managed agent is refused (409
 * `agent_managed_in_console`). Applying to an archived code agent restores it.
 */
export async function applyOrgAgent(
  db: Database,
  input: {
    accountId: string;
    key: string;
    actor: OrgAgentActor;
    definition: OrgAgentDefinitionInput;
    publish: boolean;
    moveRunningChats: boolean;
    dryRun: boolean;
    expectedVersion?: number | undefined;
    toolCatalog?: OrgAgentToolCatalogValue | null;
  },
): Promise<ApplyOrgAgentResponse> {
  const definition = parseDefinition(input.definition);
  assertConfigSize(definition);
  const configHash = orgAgentConfigHash(definition);
  return await withOrgAgentsScope(db, { accountId: input.accountId }, async (tx) => {
    await lockKey(tx, `org-agent-key:${input.accountId}:${input.key}`);
    const existing = await selectAgentRow(
      tx,
      input.accountId,
      { key: input.key },
      { forUpdate: true },
    );
    if (!existing) {
      await assertDefinitionReferences(tx, input.accountId, definition);
      if (input.expectedVersion !== undefined) throw notFound();
      if (input.dryRun) {
        return {
          outcome: "created",
          dryRun: true,
          configHash,
          version: 1,
          published: input.publish,
          agent: null,
          operation: null,
        };
      }
      const { row } = await insertAgent(tx, {
        accountId: input.accountId,
        actor: input.actor,
        key: input.key,
        definition,
        toolCatalog: input.toolCatalog ?? null,
        managedBy: "code",
        source: "deploy",
      });
      const operation = input.publish
        ? await publishLocked(tx, {
            accountId: input.accountId,
            row,
            actor: input.actor,
            version: 1,
            moveRunningChats: input.moveRunningChats,
          })
        : null;
      await audit(tx, {
        accountId: input.accountId,
        actor: input.actor,
        action: "agent.deployed",
        detail: { agentId: row.id, key: input.key, outcome: "created", version: 1, configHash },
      });
      const created = await selectAgentRow(tx, input.accountId, { id: row.id });
      return {
        outcome: "created",
        dryRun: false,
        configHash,
        version: 1,
        published: operation !== null,
        agent: await loadAgent(tx, input.accountId, created!),
        operation,
      };
    }
    if (existing.managed_by === "console") {
      throw new OrgAgentError(
        409,
        "agent_managed_in_console",
        `Agent '${input.key}' is edited in Console. An owner can switch it to code first.`,
      );
    }
    if (input.expectedVersion !== undefined && input.expectedVersion !== existing.version) {
      throw versionConflict(existing.version);
    }
    const reused = await revisionWithHash(tx, input.accountId, existing.id, configHash);
    if (reused === null) await assertDefinitionReferences(tx, input.accountId, definition);
    const version = reused ?? existing.current_revision + 1;
    const outcome: ApplyOrgAgentResponse["outcome"] = reused === null ? "updated" : "unchanged";
    const needsPublish = input.publish && existing.published_revision !== version;
    if (input.dryRun) {
      return {
        outcome,
        dryRun: true,
        configHash,
        version,
        published: input.publish || existing.published_revision === version,
        agent: await loadAgent(tx, input.accountId, existing),
        operation: null,
      };
    }
    if (reused === null) {
      await insertRevision(tx, {
        accountId: input.accountId,
        agentId: existing.id,
        revision: version,
        definition,
        configHash,
        toolCatalog: input.toolCatalog ?? null,
        source: "deploy",
        createdBySubjectId: input.actor.subjectId,
      });
      await bumpAgent(
        tx,
        input.accountId,
        existing.id,
        sql`current_revision = ${version}, name = ${definition.name},
          name_key = lower(btrim(${definition.name})), description = ${definition.description},
          archived_at = null`,
      );
    } else if (existing.archived_at !== null) {
      await bumpAgent(tx, input.accountId, existing.id, sql`archived_at = null`);
    }
    let operation: OrgAgentPublishOperation | null = null;
    if (needsPublish) {
      const locked = await selectAgentRow(tx, input.accountId, { id: existing.id });
      operation = await publishLocked(tx, {
        accountId: input.accountId,
        row: locked!,
        actor: input.actor,
        version,
        moveRunningChats: input.moveRunningChats,
      });
    }
    if (reused === null || operation !== null || existing.archived_at !== null) {
      await audit(tx, {
        accountId: input.accountId,
        actor: input.actor,
        action: "agent.deployed",
        detail: { agentId: existing.id, key: input.key, outcome, version, configHash },
      });
    }
    const updated = await selectAgentRow(tx, input.accountId, { id: existing.id });
    return {
      outcome,
      dryRun: false,
      configHash,
      version,
      published: updated!.published_revision === version,
      agent: await loadAgent(tx, input.accountId, updated!),
      operation,
    };
  });
}

// ---------------------------------------------------------------------------
// Management, archive

/** Moves an agent between Console and code management. Callers check ownership. */
export async function setOrgAgentManagement(
  db: Database,
  input: {
    accountId: string;
    agentId: string;
    actor: OrgAgentActor;
    managedBy: OrgAgentManagedBy;
    expectedVersion: number;
  },
): Promise<OrgAgent> {
  return await withOrgAgentsScope(db, { accountId: input.accountId }, async (tx) => {
    const row = await lockLiveAgent(tx, input.accountId, input.agentId, input.expectedVersion);
    if (row.managed_by !== input.managedBy) {
      await bumpAgent(tx, input.accountId, input.agentId, sql`managed_by = ${input.managedBy}`);
      await audit(tx, {
        accountId: input.accountId,
        actor: input.actor,
        action: "agent.management_changed",
        detail: {
          agentId: input.agentId,
          key: row.agent_key,
          from: row.managed_by,
          to: input.managedBy,
        },
      });
    }
    const updated = await selectAgentRow(tx, input.accountId, { id: input.agentId });
    return await loadAgent(tx, input.accountId, updated!);
  });
}
