import type {
  Permission,
  SessionAgentAccess,
  SessionMemoryScope,
  SessionScopeSubjectId,
  TurnInitiator,
  TurnInitiatorContext,
} from "@opengeni/contracts";
import { and, eq, inArray, sql } from "drizzle-orm";
import * as schema from "../schema";
import {
  type Database,
  rawRows,
  readInWorkspace,
  withSessionReadRls,
  withWorkspaceRls,
} from "../database";
import { externalLinkWorkSnapshotIsLive } from "../external-link-work";
import {
  type PrivateSubjectId,
  privateSubjectFromRow,
  privateSubjectSql,
} from "../private-subject";
import type { SlackInteraction } from "../slack/installations";
import { initiatorFromStorage } from "../turn-initiator";
import { normalizeWorkspaceMembershipPermissions } from "../workspace-membership-permissions";

/** The stored audience of a chat this request can already see, or null. */
export async function getVisibleSessionTenancyVisibility(
  db: Database,
  workspaceId: string,
  sessionId: string,
): Promise<"user_private" | "workspace_shared" | null> {
  return await withWorkspaceRls(db, workspaceId, async (scopedDb) => {
    const [row] = await scopedDb
      .select({ visibility: schema.sessions.visibility })
      .from(schema.sessions)
      .where(and(eq(schema.sessions.workspaceId, workspaceId), eq(schema.sessions.id, sessionId)))
      .limit(1);
    if (!row) return null;
    return row.visibility === "user_private" ? "user_private" : "workspace_shared";
  });
}

/**
 * A chat's audience and, for an Only me chat, its owner; null when the
 * caller cannot see the chat.
 */
export async function getVisibleSessionAudience(
  db: Database,
  workspaceId: string,
  sessionId: string,
): Promise<{
  visibility: "user_private" | "workspace_shared";
  ownerSubjectId: string | null;
} | null> {
  return await withWorkspaceRls(db, workspaceId, async (scopedDb) => {
    const [row] = await scopedDb
      .select({
        visibility: schema.sessions.visibility,
        ownerSubjectId: schema.sessions.ownerSubjectId,
      })
      .from(schema.sessions)
      .where(and(eq(schema.sessions.workspaceId, workspaceId), eq(schema.sessions.id, sessionId)))
      .limit(1);
    if (!row) return null;
    return row.visibility === "user_private"
      ? { visibility: "user_private", ownerSubjectId: row.ownerSubjectId ?? null }
      : { visibility: "workspace_shared", ownerSubjectId: null };
  });
}

/**
 * The frozen agent-access facts of one session (migration 0427). Together
 * with `rootSessionId` these are everything the core seam needs to decide
 * whether one live agent attempt may reach another session.
 */
export type SessionAccessProjection = {
  sessionId: string;
  rootSessionId: string;
  agentAccess: SessionAgentAccess;
  scopeSubjectId: SessionScopeSubjectId | null;
  memoryScope: SessionMemoryScope;
};

export type SessionAuthorityProjection = SessionAccessProjection & {
  authorityEpoch: number;
  visibility: "user_private" | "workspace_shared";
  ownerSubjectId: string | null;
  siteId: string | null;
  siteAccessRootId: string | null;
  siteViewerPrincipal: string | null;
  siteOwnerSubjectId: string | null;
};

type SessionAccessRow = Pick<
  typeof schema.sessions.$inferSelect,
  "agentAccess" | "scopeSubjectId" | "memoryScope"
>;

export function sessionAgentAccessFromRow(
  row: Pick<SessionAccessRow, "agentAccess">,
): SessionAgentAccess {
  return row.agentAccess === "session" || row.agentAccess === "user"
    ? row.agentAccess
    : "workspace";
}

export function sessionEndUserFromRow(
  row: Pick<SessionAccessRow, "scopeSubjectId">,
): SessionScopeSubjectId | null {
  return typeof row.scopeSubjectId === "string" &&
    /^(?:user:|external_user:)/u.test(row.scopeSubjectId)
    ? row.scopeSubjectId
    : null;
}

export function sessionMemoryScopeFromRow(
  row: Pick<SessionAccessRow, "memoryScope">,
): SessionMemoryScope {
  // Legacy task-local Memory is no longer active. Never widen it to workspace.
  if (row.memoryScope === "session") return "off";
  return row.memoryScope === "user" || row.memoryScope === "off" ? row.memoryScope : "workspace";
}

const sessionAuthorityColumns = {
  sessionId: schema.sessions.id,
  rootSessionId: schema.sessions.rootSessionId,
  visibility: schema.sessions.visibility,
  authorityEpoch: schema.sessions.authorityEpoch,
  ownerSubjectId: schema.sessions.ownerSubjectId,
  siteId: schema.sessions.siteId,
  siteAccessRootId: schema.sessions.siteAccessRootId,
  siteViewerPrincipal: schema.sessions.siteViewerPrincipal,
  siteOwnerSubjectId: schema.sessions.siteOwnerSubjectId,
  agentAccess: schema.sessions.agentAccess,
  scopeSubjectId: schema.sessions.scopeSubjectId,
  memoryScope: schema.sessions.memoryScope,
};

function sessionAuthorityFromRow(
  row: Pick<
    typeof schema.sessions.$inferSelect,
    Exclude<keyof typeof sessionAuthorityColumns, "sessionId">
  > & {
    sessionId: string;
  },
): SessionAuthorityProjection {
  return {
    sessionId: row.sessionId,
    authorityEpoch: row.authorityEpoch,
    rootSessionId: row.rootSessionId,
    visibility: row.visibility as SessionAuthorityProjection["visibility"],
    ownerSubjectId: row.ownerSubjectId ?? null,
    siteId: row.siteId ?? null,
    siteAccessRootId: row.siteAccessRootId ?? null,
    siteViewerPrincipal: row.siteViewerPrincipal ?? null,
    siteOwnerSubjectId: row.siteOwnerSubjectId ?? null,
    agentAccess: sessionAgentAccessFromRow(row),
    scopeSubjectId: sessionEndUserFromRow(row),
    memoryScope: sessionMemoryScopeFromRow(row),
  };
}

export async function getSessionAuthorityProjection(
  db: Database,
  workspaceId: string,
  sessionId: string,
): Promise<SessionAuthorityProjection | null> {
  return (
    (await getSessionAuthorityProjections(db, workspaceId, [sessionId])).values().next().value ??
    null
  );
}

/**
 * One chat's authority at turn start, and in the same statement whose private
 * things the turn may read ({@link privateSubjectSql}): the person it works
 * for, or null when it works for nobody or they have left the workspace.
 */
export async function getTurnAuthorityProjection(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    sessionId: string;
    initiatingHumanSubjectId: string | null;
  },
): Promise<{
  authority: SessionAuthorityProjection;
  privateSubject: PrivateSubjectId | null;
} | null> {
  return await readInWorkspace(db, input.workspaceId, async (scopedDb) => {
    const [row] = await scopedDb
      .select({
        ...sessionAuthorityColumns,
        privateSubject: sql<string | null>`${privateSubjectSql({
          accountId: input.accountId,
          workspaceId: input.workspaceId,
          subjectId: sql`${input.initiatingHumanSubjectId}::text`,
        })}`,
      })
      .from(schema.sessions)
      .where(
        and(
          eq(schema.sessions.workspaceId, input.workspaceId),
          eq(schema.sessions.id, input.sessionId),
        ),
      )
      .limit(1);
    return row
      ? {
          authority: sessionAuthorityFromRow(row),
          privateSubject: privateSubjectFromRow(row.privateSubject),
        }
      : null;
  });
}

/** One live RLS read for a response window; absent and hidden rows stay absent. */
export async function getSessionAuthorityProjections(
  db: Database,
  workspaceId: string,
  sessionIds: readonly string[],
): Promise<Map<string, SessionAuthorityProjection>> {
  if (sessionIds.length === 0) return new Map();
  return await readInWorkspace(db, workspaceId, async (scopedDb) => {
    const rows = await scopedDb
      .select(sessionAuthorityColumns)
      .from(schema.sessions)
      .where(
        and(
          eq(schema.sessions.workspaceId, workspaceId),
          inArray(schema.sessions.id, [...new Set(sessionIds)]),
        ),
      );
    return new Map(rows.map((row) => [row.sessionId, sessionAuthorityFromRow(row)]));
  });
}

/** Workspace-RLS read of one session's frozen agent-access and memory scope. */
export async function getSessionAccessProjection(
  db: Database,
  workspaceId: string,
  sessionId: string,
): Promise<SessionAccessProjection | null> {
  const authority = await getSessionAuthorityProjection(db, workspaceId, sessionId);
  if (!authority) return null;
  return {
    sessionId: authority.sessionId,
    rootSessionId: authority.rootSessionId,
    agentAccess: authority.agentAccess,
    scopeSubjectId: authority.scopeSubjectId,
    memoryScope: authority.memoryScope,
  };
}

/** The caller session and live turn behind one agent attempt's authority. */
export type SessionAuthorizationCallerFacts = {
  session: {
    accountId: string;
    rootSessionId: string;
    parentSessionId: string | null;
    agentAccess: SessionAgentAccess;
    scopeSubjectId: SessionScopeSubjectId | null;
  } | null;
  /**
   * The turn this exact attempt is live on: a claimed or running attempt that
   * is its turn's active attempt, on the session's active turn, with no
   * pending interruption and (for a linked external turn) live link
   * authority. The same fence as `getLiveSessionAttemptTurn`.
   */
  turn: {
    id: string;
    executionGeneration: number;
    initiator: TurnInitiator;
    initiatorContext: TurnInitiatorContext;
    initiatingHumanSubjectId: string | null;
    /**
     * The person this turn works for, with what their membership of the
     * workspace lets them do now: nothing once they have left it. Null when the
     * turn works for no person, or for one who never had a membership here
     * (their own Personal workspace, or a person only a host's token names).
     */
    person: { subjectId: string; permissions: Permission[]; left: boolean } | null;
    /**
     * Whose private things this request may read: the person the turn works
     * for, or null when it works for nobody or they have left the workspace.
     */
    privateSubject: PrivateSubjectId | null;
  } | null;
};

export type SessionAuthorizationFacts = {
  /** Null when the target does not exist or the caller's RLS context hides it. */
  target:
    | (SessionAuthorityProjection & {
        accountId: string;
        /** The Slack interaction that owns the target's root, when one does. */
        slackAccess: { owningSubjectId: string; visibility: SlackInteraction["visibility"] } | null;
      })
    | null;
  /** Present only when a caller attempt was named. */
  caller: SessionAuthorizationCallerFacts | null;
};

/**
 * The person a turn works for, with what they may do here now. Somebody who has
 * left by the rule of `privateSubjectSql` (removed from the workspace, or
 * suspended or offboarded by the organization) holds nothing, whatever a
 * membership row still says. Null for someone without a row who hasn't left: an
 * external person in their own Personal workspace, and a person only a host's
 * signed token names, whose access that host decides.
 */
function turnPerson(
  row: {
    turn_initiating_human_subject_id: string | null;
    turn_initiator_kind: string | null;
    turn_initiator_subject_id: string | null;
    person_subject_id: string | null;
    person_permissions: unknown;
  },
  privateSubject: PrivateSubjectId | null,
): NonNullable<SessionAuthorizationCallerFacts["turn"]>["person"] {
  const subjectId =
    row.turn_initiating_human_subject_id ??
    (row.turn_initiator_kind === "subject" ? row.turn_initiator_subject_id : null);
  if (!subjectId || !/^(user|external_user):/.test(subjectId)) return null;
  if (privateSubject === null) return { subjectId, permissions: [], left: true };
  return row.person_subject_id
    ? {
        subjectId,
        permissions: normalizeWorkspaceMembershipPermissions(row.person_permissions),
        left: false,
      }
    : null;
}

/**
 * Everything session authorization reads, in one scoped statement: the target
 * session's authority projection and Slack ownership, and (for an agent
 * attempt) the caller session and its live attempt turn. Authorization used to
 * make five sequential scoped reads (plus the full caller-session projection);
 * this is one round trip inside one RLS scope, so every fact is read under the
 * same visibility and the same snapshot. A linked external turn additionally
 * proves its link is still live, in the same scope.
 */
export async function getSessionAuthorizationFacts(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    sessionId: string;
    caller?: { sessionId: string; attemptId: string } | undefined;
  },
): Promise<SessionAuthorizationFacts> {
  const results = await getSessionAuthorizationFactsBatch(db, {
    ...input,
    sessionIds: [input.sessionId],
  });
  return results.get(input.sessionId)!;
}

/** Canonical authorization facts for one bounded response window, not an authority cache. */
export async function getSessionAuthorizationFactsBatch(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    sessionIds: readonly string[];
    caller?: { sessionId: string; attemptId: string } | undefined;
  },
): Promise<Map<string, SessionAuthorizationFacts>> {
  if (input.sessionIds.length === 0) return new Map();
  // Parse UUIDs before the RLS relation join. Casting a text anchor in the
  // join itself prevents keyed access under the security barrier. Ordinality
  // preserves the caller's original spelling for the result map.
  const requestedSessionIds = [...new Set(input.sessionIds)];
  const callerSessionId = input.caller?.sessionId ?? null;
  const attemptId = input.caller?.attemptId ?? null;
  return await withSessionReadRls(db, { workspaceId: input.workspaceId }, async (scopedDb) => {
    const rows = await rawRows<{
      requested_session_index: number | string;
      target_id: string | null;
      target_account_id: string | null;
      target_root_session_id: string | null;
      target_visibility: string | null;
      target_authority_epoch: number | null;
      target_owner_subject_id: string | null;
      target_site_id: string | null;
      target_site_access_root_id: string | null;
      target_site_viewer_principal: string | null;
      target_site_owner_subject_id: string | null;
      target_agent_access: string | null;
      target_scope_subject_id: string | null;
      target_memory_scope: string | null;
      slack_owning_subject_id: string | null;
      slack_visibility: SlackInteraction["visibility"] | null;
      caller_account_id: string | null;
      caller_root_session_id: string | null;
      caller_parent_session_id: string | null;
      caller_agent_access: string | null;
      caller_scope_subject_id: string | null;
      turn_id: string | null;
      turn_account_id: string | null;
      turn_execution_generation: number | null;
      turn_initiator_kind: string | null;
      turn_initiator_subject_id: string | null;
      turn_initiator_context: TurnInitiatorContext | null;
      turn_initiating_human_subject_id: string | null;
      turn_private_subject: string | null;
      turn_link_snapshot: unknown;
      person_subject_id: string | null;
      person_permissions: unknown;
    }>(
      scopedDb,
      sql`
        select
          anchor.ordinality as requested_session_index,
          target.id as target_id,
          target.account_id as target_account_id,
          target.root_session_id as target_root_session_id,
          target.visibility as target_visibility,
          target.authority_epoch as target_authority_epoch,
          target.owner_subject_id as target_owner_subject_id,
          target.site_id as target_site_id,
          target.site_access_root_id as target_site_access_root_id,
          target.site_viewer_principal as target_site_viewer_principal,
          target.site_owner_subject_id as target_site_owner_subject_id,
          target.agent_access as target_agent_access,
          target.scope_subject_id as target_scope_subject_id,
          target.memory_scope as target_memory_scope,
          slack.owning_subject_id as slack_owning_subject_id,
          slack.visibility as slack_visibility,
          caller.account_id as caller_account_id,
          caller.root_session_id as caller_root_session_id,
          caller.parent_session_id as caller_parent_session_id,
          caller.agent_access as caller_agent_access,
          caller.scope_subject_id as caller_scope_subject_id,
          turn.id as turn_id,
          turn.account_id as turn_account_id,
          turn.execution_generation as turn_execution_generation,
          turn.initiator_kind as turn_initiator_kind,
          turn.initiator_subject_id as turn_initiator_subject_id,
          turn.initiator_context as turn_initiator_context,
          turn.initiating_human_subject_id as turn_initiating_human_subject_id,
          -- The caller is the same on every row: ask about its person once.
          case when anchor.ordinality = 1 then ${privateSubjectSql({
            accountId: input.accountId,
            workspaceId: input.workspaceId,
            subjectId: sql`coalesce(turn.initiating_human_subject_id,
              case when turn.initiator_kind = 'subject' then turn.initiator_subject_id end)`,
          })} end as turn_private_subject,
          link.canonical_snapshot as turn_link_snapshot,
          person.subject_id as person_subject_id,
          person.permissions as person_permissions
        from unnest(array[${sql.join(
          requestedSessionIds.map((id) => sql`${id}`),
          sql`, `,
        )}]::uuid[]) with ordinality as anchor(session_id, ordinality)
        left join ${schema.sessions} target
          on target.workspace_id = ${input.workspaceId}
          and target.id = anchor.session_id
        left join ${schema.slackInteractions} slack
          on slack.account_id = ${input.accountId}
          and slack.workspace_id = ${input.workspaceId}
          and slack.session_reservation_id = target.root_session_id
          and target.account_id = ${input.accountId}
        left join ${schema.sessions} caller
          on ${callerSessionId}::uuid is not null
          and caller.workspace_id = ${input.workspaceId}
          and caller.id = ${callerSessionId}::uuid
        left join ${schema.sessionTurnAttempts} attempt
          on attempt.workspace_id = ${input.workspaceId}
          and attempt.session_id = caller.id
          and attempt.id = ${attemptId}::uuid
          and attempt.state in ('claimed', 'running')
          and not exists (
            select 1 from ${schema.sessionAttemptInterruptions} interruption
            where interruption.workspace_id = ${input.workspaceId}
              and interruption.attempt_id = ${attemptId}::uuid
              and interruption.state in ('pending', 'delivered', 'acknowledged')
          )
        left join ${schema.sessionTurns} turn
          on turn.workspace_id = attempt.workspace_id
          and turn.id = attempt.turn_id
          and turn.active_attempt_id = attempt.id
          and turn.id = caller.active_turn_id
          and turn.status in ('running', 'requires_action', 'recovering', 'waiting_capacity')
        left join external_link_turn_authorities link
          on link.account_id = turn.account_id
          and link.workspace_id = turn.workspace_id
          and link.turn_id = turn.id
        left join ${schema.workspaceMemberships} person
          on person.workspace_id = turn.workspace_id
          and person.subject_id = coalesce(
            turn.initiating_human_subject_id,
            case when turn.initiator_kind = 'subject' then turn.initiator_subject_id end
          )
          and (person.subject_id like 'user:%' or person.subject_id like 'external\\_user:%')
      `,
    );
    const results = new Map<string, SessionAuthorizationFacts>();
    const privateSubject = privateSubjectFromRow(
      rows.find((row) => Number(row.requested_session_index) === 1)?.turn_private_subject,
    );
    // Linked-identity checks may create savepoints on this same scoped handle.
    // Never overlap them, and keep each check live rather than caching it.
    for (const row of rows) {
      const requestedSessionId = requestedSessionIds[Number(row.requested_session_index) - 1]!;
      const target: SessionAuthorizationFacts["target"] =
        row?.target_id && row.target_account_id && row.target_root_session_id
          ? {
              sessionId: row.target_id,
              accountId: row.target_account_id,
              authorityEpoch: Number(row.target_authority_epoch),
              rootSessionId: row.target_root_session_id,
              visibility: row.target_visibility as SessionAuthorityProjection["visibility"],
              ownerSubjectId: row.target_owner_subject_id ?? null,
              siteId: row.target_site_id ?? null,
              siteAccessRootId: row.target_site_access_root_id ?? null,
              siteViewerPrincipal: row.target_site_viewer_principal ?? null,
              siteOwnerSubjectId: row.target_site_owner_subject_id ?? null,
              agentAccess: sessionAgentAccessFromRow({
                agentAccess: row.target_agent_access ?? "",
              }),
              scopeSubjectId: sessionEndUserFromRow({
                scopeSubjectId: row.target_scope_subject_id,
              }),
              memoryScope: sessionMemoryScopeFromRow({
                memoryScope: row.target_memory_scope ?? "",
              }),
              slackAccess:
                row.slack_owning_subject_id && row.slack_visibility
                  ? {
                      owningSubjectId: row.slack_owning_subject_id,
                      visibility: row.slack_visibility,
                    }
                  : null,
            }
          : null;
      if (!input.caller) {
        results.set(requestedSessionId, { target, caller: null });
        continue;
      }
      const session: SessionAuthorizationCallerFacts["session"] =
        row?.caller_account_id && row.caller_root_session_id
          ? {
              accountId: row.caller_account_id,
              rootSessionId: row.caller_root_session_id,
              parentSessionId: row.caller_parent_session_id ?? null,
              agentAccess: sessionAgentAccessFromRow({
                agentAccess: row.caller_agent_access ?? "",
              }),
              scopeSubjectId: sessionEndUserFromRow({
                scopeSubjectId: row.caller_scope_subject_id,
              }),
            }
          : null;
      let turn: SessionAuthorizationCallerFacts["turn"] = null;
      if (
        row?.turn_id &&
        row.turn_execution_generation !== null &&
        row.turn_initiator_kind !== null &&
        row.turn_initiator_subject_id !== null &&
        // A linked external turn keeps its authority only while the link is live.
        (row.turn_link_snapshot === null ||
          (await externalLinkWorkSnapshotIsLive(scopedDb, row.turn_link_snapshot)))
      ) {
        const initiatorContext = row.turn_initiator_context ?? {};
        turn = {
          id: row.turn_id,
          executionGeneration: Number(row.turn_execution_generation),
          initiator: initiatorFromStorage(
            row.turn_initiator_kind,
            row.turn_initiator_subject_id,
            initiatorContext,
          ),
          initiatorContext,
          initiatingHumanSubjectId: row.turn_initiating_human_subject_id ?? null,
          person: turnPerson(row, privateSubject),
          privateSubject,
        };
      }
      results.set(requestedSessionId, { target, caller: { session, turn } });
    }
    return results;
  });
}
