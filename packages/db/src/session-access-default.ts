import { and, eq, sql } from "drizzle-orm";
import { rawRows, withRlsContext, type Database } from "./database";
import * as schema from "./schema";
import {
  canActInWorkspace,
  readAllowance,
  SessionAdminAccessNotAllowedError,
  SessionAdminAccessNotWorkspaceMemberError,
} from "./session-admin-access";

/**
 * A person's own choice for one workspace (migration 2283): sessions they
 * start there get full access in it from the start. It never reaches a session
 * someone else started, and the session's own access is what counts after that:
 * changing the choice changes no session that exists.
 */
export type SessionAccessDefault = {
  /** The organization allows full access for sessions. */
  allowed: boolean;
  workspaceAccess: boolean;
};

type Whose = { accountId: string; workspaceId: string; subjectId: string };

async function readChoice(scopedDb: Database, whose: Whose): Promise<SessionAccessDefault> {
  const allowed = (await readAllowance(scopedDb, whose.accountId)).sessionAdminAccessAllowed;
  if (!allowed) return { allowed, workspaceAccess: false };
  const table = schema.sessionWorkspaceAccessDefaults;
  const [row] = await scopedDb
    .select({ subjectId: table.subjectId })
    .from(table)
    .where(and(eq(table.workspaceId, whose.workspaceId), eq(table.subjectId, whose.subjectId)))
    .limit(1);
  return { allowed, workspaceAccess: row !== undefined };
}

export async function getSessionAccessDefault(
  db: Database,
  whose: Whose,
): Promise<SessionAccessDefault> {
  return await withRlsContext(db, { accountId: whose.accountId, workspaceId: null }, (scopedDb) =>
    readChoice(scopedDb, whose),
  );
}

/**
 * Save the choice. Turning it on takes what giving one session the access
 * takes: an organization that allows it and a person who belongs to the
 * workspace now. Turning it off always works.
 */
export async function setSessionAccessDefault(
  db: Database,
  input: Whose & { workspaceAccess: boolean },
): Promise<SessionAccessDefault> {
  const table = schema.sessionWorkspaceAccessDefaults;
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: null },
    async (scopedDb) => {
      if (input.workspaceAccess) {
        // Locked, so turning the setting off either waits for this or refuses it.
        const allowance = await readAllowance(scopedDb, input.accountId, true);
        if (!allowance.sessionAdminAccessAllowed) throw new SessionAdminAccessNotAllowedError();
        if (!(await canActInWorkspace(scopedDb, input)))
          throw new SessionAdminAccessNotWorkspaceMemberError();
        await scopedDb
          .insert(table)
          .values({
            workspaceId: input.workspaceId,
            subjectId: input.subjectId,
            accountId: input.accountId,
          })
          .onConflictDoNothing();
      } else {
        await scopedDb
          .delete(table)
          .where(
            and(eq(table.workspaceId, input.workspaceId), eq(table.subjectId, input.subjectId)),
          );
      }
      return await readChoice(scopedDb, input);
    },
  );
}

/**
 * Give a session its starter's choice, inside the transaction that creates it
 * (or right after a fork). Only a top-level session `subjectId` started
 * themselves; the caller has checked that this request may give access as that
 * person. Returns whether the session got it.
 */
export async function applySessionAccessDefault(
  tx: Database,
  input: Whose & { sessionId: string },
): Promise<boolean> {
  const rows = await rawRows<{ sessionId: string }>(
    tx,
    sql`
      insert into session_workspace_access
        (session_id, account_id, workspace_id, granted_by_subject_id)
      select started.id, started.account_id, started.workspace_id, chosen.subject_id
      from sessions started
      join session_workspace_access_defaults chosen
        on chosen.workspace_id = started.workspace_id
        and chosen.account_id = started.account_id
        and chosen.subject_id = started.created_by_subject_id
      join organization_agent_admin_access allowance
        on allowance.account_id = started.account_id
        and allowance.session_admin_access_allowed
      where started.id = ${input.sessionId}::uuid
        and started.workspace_id = ${input.workspaceId}::uuid
        and started.account_id = ${input.accountId}::uuid
        and started.parent_session_id is null
        and started.created_by_kind = 'subject'
        and started.created_by_subject_id = ${input.subjectId}
      on conflict (session_id) do nothing
      returning session_id as "sessionId"`,
  );
  return rows.length > 0;
}
