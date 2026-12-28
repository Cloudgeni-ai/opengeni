import { sql } from "drizzle-orm";
import * as schema from "../schema";
import type { Database } from "../database";
import { SESSION_ANCESTRY_LIMIT } from "./types";

export async function interruptDescendantAttempts(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    sessionId: string;
    operationId: string;
    kind: "session_pause" | "steer" | "maintenance" | "authority_change";
    controlRevision: number;
  },
): Promise<number> {
  const rows = await db.execute<{ count: number | string }>(sql`
    with recursive live_attempts as (
      select attempt.id, attempt.account_id, attempt.workspace_id, attempt.session_id
      from ${schema.sessionTurnAttempts} attempt
      where attempt.workspace_id = ${input.workspaceId}
        and attempt.state in ('claimed', 'running')
    ), attempt_ancestry(attempt_id, account_id, workspace_id, session_id, ancestor_id, depth, path) as (
      select
        attempt.id,
        attempt.account_id,
        attempt.workspace_id,
        attempt.session_id,
        attempt.session_id,
        0::integer,
        array[attempt.session_id]::uuid[]
      from live_attempts attempt
      union all
      select
        ancestry.attempt_id,
        ancestry.account_id,
        ancestry.workspace_id,
        ancestry.session_id,
        current.parent_session_id,
        ancestry.depth + 1,
        ancestry.path || current.parent_session_id
      from attempt_ancestry ancestry
      join ${schema.sessions} current
        on current.workspace_id = ${input.workspaceId} and current.id = ancestry.ancestor_id
      where current.parent_session_id is not null
        and not current.parent_session_id = any(ancestry.path)
        and ancestry.depth < ${SESSION_ANCESTRY_LIMIT}
    ), inserted as (
      insert into ${schema.sessionAttemptInterruptions} (
        account_id, workspace_id, session_id, operation_id, attempt_id,
        kind, control_revision
      )
      select ancestry.account_id, ancestry.workspace_id, ancestry.session_id,
             ${input.operationId}::uuid, ancestry.attempt_id, ${input.kind}, ${input.controlRevision}
      from attempt_ancestry ancestry
      where ancestry.ancestor_id = ${input.sessionId}
      on conflict (operation_id, attempt_id) do nothing
      returning id
    )
    select count(*)::integer as count from inserted
  `);
  return Number(rows[0]?.count ?? 0);
}

export async function interruptWorkspaceAttempts(
  db: Database,
  input: {
    workspaceId: string;
    operationId: string;
    controlRevision: number;
  },
): Promise<number> {
  const rows = await db.execute<{ count: number | string }>(sql`
    with inserted as (
      insert into ${schema.sessionAttemptInterruptions} (
        account_id, workspace_id, session_id, operation_id, attempt_id,
        kind, control_revision
      )
      select attempt.account_id, attempt.workspace_id, attempt.session_id,
             ${input.operationId}::uuid, attempt.id, 'workspace_pause',
             ${input.controlRevision}
      from ${schema.sessionTurnAttempts} attempt
      where attempt.workspace_id = ${input.workspaceId}
        and attempt.state in ('claimed', 'running')
      on conflict (operation_id, attempt_id) do nothing
      returning id
    )
    select count(*)::integer as count from inserted
  `);
  return Number(rows[0]?.count ?? 0);
}
