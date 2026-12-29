import {
  DEFAULT_FIRST_PARTY_MCP_PERMISSIONS,
  type Permission,
  type ScheduledTaskRunSteerOutcome,
} from "@opengeni/contracts";
import { and, eq, isNull, sql } from "drizzle-orm";
import { type Database, rawRows, setSubjectRlsContext, withRlsContext } from "../database";
import { sessionMachineOwnerSubject } from "../machine-owner-wait";
import { organizationApiKeyAllowsWorkspace } from "../organization-api-key-access";
import { managedPersonalWorkspacePermissions } from "../personal-workspace-permissions";
import { rawMembershipOutsidePersonalWorkspace } from "../personal-workspace-membership";
import * as schema from "../schema";
import {
  rlsSubjectIdOrEmpty,
  subjectHasLiveWorkspaceAuthorityInScope,
} from "../workspace-authority";
import { normalizeWorkspaceMembershipPermissions } from "../workspace-membership-permissions";

const mayControl = (permissions: readonly Permission[]) =>
  permissions.includes("sessions:control") || permissions.includes("workspace:admin");

type PersonScope = { accountId: string; workspaceId: string; subjectId: string };

/** Reads as this person, and puts the caller's own subject back afterwards. */
async function asPerson<T>(
  db: Database,
  input: PersonScope,
  read: (tx: Database) => Promise<T>,
): Promise<T> {
  // A nested transaction, so a failed read leaves the caller's scope as it was.
  return await withRlsContext(db, input, async (tx) => {
    const priorSubjectId = await rlsSubjectIdOrEmpty(tx);
    const [prior] = await rawRows<{ value: string | null }>(
      tx,
      sql`select current_setting('opengeni.organization_tenancy_lifecycle', true) as value`,
    );
    await setSubjectRlsContext(tx, input.subjectId);
    const result = await read(tx);
    await tx.execute(
      sql`select set_config('opengeni.subject_id', ${priorSubjectId}, true),
        set_config('opengeni.organization_tenancy_lifecycle', ${prior?.value ?? ""}, true)`,
    );
    return result;
  });
}

/** What a person may do in the workspace right now, or null when they have no access. */
async function livePersonPermissions(
  db: Database,
  input: PersonScope,
): Promise<Permission[] | null> {
  return await asPerson(db, input, async (tx) => {
    if (!(await subjectHasLiveWorkspaceAuthorityInScope(tx, input))) return null;
    const [membership] = await rawRows<{ permissions: unknown }>(
      tx,
      sql`select permissions from workspace_memberships
        where workspace_id = ${input.workspaceId} and subject_id = ${input.subjectId}
          and ${rawMembershipOutsidePersonalWorkspace("workspace_memberships")} limit 1`,
    );
    if (!membership) return [...managedPersonalWorkspacePermissions];
    const stored = membership.permissions;
    return normalizeWorkspaceMembershipPermissions(
      typeof stored === "string" ? JSON.parse(stored) : stored,
    );
  });
}

/**
 * Whether the chat works on the personal machine of someone other than the
 * automation's owner. Only the machine's owner can start work there, so the run
 * would be refused after it ended a turn. Asked as the automation's owner,
 * since the runtime isn't granted `sessionMachineOwnerSubject` yet
 * (`machine-owner-wait.ts`). An automation nobody owns has no one to ask as.
 */
async function chatIsOnAnotherPersonsMachine(
  tx: Database,
  input: { accountId: string; workspaceId: string; sessionId: string },
  ownerSubjectId: string | null,
): Promise<boolean> {
  if (ownerSubjectId === null || ownerSubjectId.startsWith("api_key:"))
    return (await sessionMachineOwnerSubject(tx, input)) !== null;
  const [machine] = await asPerson(
    tx,
    { ...input, subjectId: ownerSubjectId },
    async (scoped) =>
      await rawRows<{ is_owner: boolean | null }>(
        scoped,
        sql`select (get_session_machine_access(${input.accountId}::uuid,
          ${input.workspaceId}::uuid, ${input.sessionId}::uuid) ->> 'isOwner')::boolean as is_owner`,
      ),
  );
  return machine?.is_owner === false;
}

/** What a live API key may do in the workspace, or null when it no longer works there. */
async function liveApiKeyPermissions(
  caller: Database,
  input: { accountId: string; workspaceId: string; keyId: string },
): Promise<Permission[] | null> {
  // Saving comes without a tenant scope, and row security then hides the key.
  return await withRlsContext(caller, input, (db) => apiKeyPermissionsInScope(db, input));
}

async function apiKeyPermissionsInScope(
  db: Database,
  input: { accountId: string; workspaceId: string; keyId: string },
): Promise<Permission[] | null> {
  const [key] = await db
    .select()
    .from(schema.apiKeys)
    .where(
      and(
        eq(schema.apiKeys.accountId, input.accountId),
        sql`${schema.apiKeys.id}::text = ${input.keyId}`,
        isNull(schema.apiKeys.revokedAt),
        sql`(${schema.apiKeys.expiresAt} is null or ${schema.apiKeys.expiresAt} > clock_timestamp())`,
      ),
    )
    .limit(1);
  if (!key) return null;
  const here =
    key.workspaceId === null
      ? key.credentialKind === "organization" &&
        (await organizationApiKeyAllowsWorkspace(db, key, input.workspaceId))
      : key.workspaceId === input.workspaceId;
  if (!here) return null;
  const permissions = key.permissions as Permission[];
  return key.permissionMode === "legacy"
    ? permissions
    : permissions.filter((permission) => permission !== "workspace:admin");
}

/** Who an automation's runs act as. */
export type ScheduledTaskSteerIdentity = {
  ownerSubjectId: string | null;
  createdBySubjectId: string | null;
  /** The frozen limit of an automation an agent or the workspace runs; null without one. */
  creatorPermissions: readonly Permission[] | null;
};

/**
 * Whether the identity an automation's runs act as may steer this chat right
 * now, as a `session_steer` by it would need: permission to control chats, and
 * a chat it can see. Checked when the option is saved and again for each run.
 */
export async function scheduledTaskMaySteerSession(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    identity: ScheduledTaskSteerIdentity;
    /** The chat, or null while a reusable chat doesn't exist yet. */
    session: { visibility: string; ownerSubjectId: string | null } | null;
  },
): Promise<boolean> {
  const { ownerSubjectId, createdBySubjectId, creatorPermissions } = input.identity;
  if (
    input.session?.visibility === "user_private" &&
    (ownerSubjectId === null || input.session.ownerSubjectId !== ownerSubjectId)
  )
    return false;
  if (creatorPermissions !== null && !mayControl(creatorPermissions)) return false;
  const scope = { accountId: input.accountId, workspaceId: input.workspaceId };
  const subjectId =
    ownerSubjectId ?? (createdBySubjectId?.startsWith("api_key:") ? createdBySubjectId : null);
  if (subjectId !== null && !subjectId.startsWith("api_key:")) {
    const permissions = await livePersonPermissions(db, { ...scope, subjectId });
    return permissions !== null && mayControl(permissions);
  }
  if (subjectId !== null) {
    const keyId = subjectId.slice("api_key:".length);
    const permissions = await liveApiKeyPermissions(db, { ...scope, keyId });
    return permissions !== null && mayControl(permissions);
  }
  // Nobody owns it: it runs as the workspace, within its frozen limit.
  return creatorPermissions !== null || mayControl(DEFAULT_FIRST_PARTY_MCP_PERMISSIONS);
}

/** Whether every event this run carries is one that happened in this very chat. */
async function runOnlyCarriesOwnEvents(
  tx: Database,
  input: { workspaceId: string; runId: string; sessionId: string },
): Promise<boolean> {
  const [row] = await rawRows<{ own: boolean | null }>(
    tx,
    sql`select bool_and(coalesce(source.kind = 'workspace'
          and event.data ->> 'sessionId' = ${input.sessionId}, false)) as own
      from scheduled_task_runs run
      join scheduled_task_event_occurrences occurrence
        on occurrence.workspace_id = run.workspace_id and occurrence.task_id = run.task_id
        and run.producer_key = 'scheduled-task-event:' || occurrence.id::text
      cross join lateral unnest(occurrence.event_ids) carried(event_id)
      left join inbound_events event
        on event.workspace_id = run.workspace_id and event.id = carried.event_id
      left join event_sources source
        on source.workspace_id = run.workspace_id and source.id = event.source_id
      where run.workspace_id = ${input.workspaceId} and run.id = ${input.runId}::uuid
        and run.trigger_type = 'event'`,
  );
  return row?.own === true;
}

/**
 * Decides, in the transaction that delivers a run into its chat, whether the
 * run interrupts the chat (`steersAnyTurn`) or waits like `steer`, and records
 * it on the run. Decided once: a retried dispatch reads the first answer. Null
 * when the automation doesn't interrupt its chat. The caller holds the chat's
 * lock and has settled the run as dispatched.
 */
export async function decideScheduledTaskRunSteerOutcomeInTransaction(
  tx: Database,
  input: { accountId: string; workspaceId: string; runId: string; sessionId: string },
): Promise<ScheduledTaskRunSteerOutcome | null> {
  const runs = schema.scheduledTaskRuns;
  const tasks = schema.scheduledTasks;
  const [row] = await tx
    .select({
      outcome: runs.steerOutcome,
      steersAnyTurn: tasks.steersAnyTurn,
      overlapPolicy: tasks.overlapPolicy,
      ownerSubjectId: tasks.ownerSubjectId,
      createdBySubjectId: tasks.createdBySubjectId,
      creatorPermissions: tasks.creatorFirstPartyMcpPermissions,
      visibility: schema.sessions.visibility,
      sessionOwnerSubjectId: schema.sessions.ownerSubjectId,
    })
    .from(runs)
    .innerJoin(tasks, and(eq(tasks.workspaceId, runs.workspaceId), eq(tasks.id, runs.taskId)))
    .innerJoin(
      schema.sessions,
      and(
        eq(schema.sessions.workspaceId, runs.workspaceId),
        eq(schema.sessions.id, input.sessionId),
      ),
    )
    .where(and(eq(runs.workspaceId, input.workspaceId), eq(runs.id, input.runId)))
    .limit(1);
  if (!row) return null;
  if (row.outcome !== null) return row.outcome as ScheduledTaskRunSteerOutcome;
  if (!row.steersAnyTurn || row.overlapPolicy !== "steer") return null;
  const decide = async (): Promise<ScheduledTaskRunSteerOutcome> => {
    const allowed = await scheduledTaskMaySteerSession(tx, {
      accountId: input.accountId,
      workspaceId: input.workspaceId,
      identity: row,
      session: { visibility: row.visibility, ownerSubjectId: row.sessionOwnerSubjectId },
    });
    if (!allowed) return "waits_no_access";
    if (await chatIsOnAnotherPersonsMachine(tx, input, row.ownerSubjectId))
      return "waits_personal_machine";
    return (await runOnlyCarriesOwnEvents(tx, input)) ? "waits_own_event" : "interrupts";
  };
  const outcome = await decide();
  await tx
    .update(runs)
    .set({ steerOutcome: outcome })
    .where(
      and(
        eq(runs.workspaceId, input.workspaceId),
        eq(runs.id, input.runId),
        isNull(runs.steerOutcome),
      ),
    );
  return outcome;
}
