import type { Session, SessionListLatestTurn } from "@opengeni/contracts";
import { Param, type SQL, sql } from "drizzle-orm";
import * as schema from "../schema";
import { type Database, rawRows } from "../database";
import { anyOf } from "../sql-arrays";
import { childFailedTurnDedupeKeySql, childRequiresActionDedupeKeySql } from "./child-outbox";
import { sessionAwaitsConnectionSql, sessionInputWaitDecidingTurnSql } from "./input-wait-state";
import type { SessionRow } from "./row-types";

type SessionTreeStats = NonNullable<Session["treeStats"]>;

type SessionTreeStatsRow = {
  rootId: string;
  directChildren: number | string;
  totalDescendants: number | string;
  runningDescendants: number | string;
  queuedDescendants: number | string;
  waitingDescendants: number | string;
  attentionDescendants: number | string;
  pausedDescendants: number | string;
  pausedWorkDescendants: number | string;
  failedDescendants: number | string;
  unreadFailedDescendants: number | string;
  unreadDescendants: number | string;
  activelyWorkingDescendants: number | string;
  attentionSince: Date | string | null;
  truncated: boolean;
};

const SESSION_TREE_STATS_MAX_DESCENDANTS = 1_000;

const SESSION_TREE_STATS_MAX_DEPTH = 32;

const SESSION_TREE_STATS_MAX_ROOTS = 600;

export const SESSION_LIST_MAX_PINNED = 100;

export const EMPTY_SESSION_TREE_STATS: SessionTreeStats = {
  directChildren: 0,
  totalDescendants: 0,
  runningDescendants: 0,
  queuedDescendants: 0,
  waitingDescendants: 0,
  attentionDescendants: 0,
  pausedDescendants: 0,
  pausedWorkDescendants: 0,
  failedDescendants: 0,
  unreadFailedDescendants: 0,
  unreadDescendants: 0,
  activelyWorkingDescendants: 0,
  attentionSince: null,
  truncated: false,
};

/**
 * Whether a failed session's failure already belongs to an agent rather than a
 * person. The check is bound to the failure episode itself: the newest terminal
 * outbox row the child wrote for its parent (committed in the same transaction
 * as the failure) must be a failure, and the parent's copy of that exact notice
 * (same dedupe key) must have been claimed into a parent turn (`delivered`).
 * The parent agent then owns the follow-up (retry, restart or replace), so the
 * rail does not ask a person to review it.
 *
 * Everything else stays unhandled, so a failure nobody took on keeps its red
 * marker: a root session; a notice not yet delivered, still pending (parent
 * paused or not yet run), dropped because the parent was cancelled or archived,
 * or settled without the parent seeing it (`superseded`, `cancelled`,
 * `failed`); and a child that finished another turn after that notice (for
 * example one retired without a new notice), whose newer failure is not the
 * one the parent saw. Viewer-independent by design.
 */
export function sessionFailureHandledByParentSql(
  workspaceId: string,
  sessionId: SQL,
  parentSessionId: SQL,
): SQL {
  return sql`(${parentSessionId} is not null and coalesce((
    select episode.classification = 'failure'
      and exists (
        select 1
        from ${schema.sessionSystemUpdates} notice
        where notice.workspace_id = ${workspaceId}
          and notice.session_id = ${parentSessionId}
          and notice.dedupe_key = episode.dedupe_key
          and notice.state = 'delivered'
      )
      and not exists (
        select 1
        from ${schema.sessionTurns} later
        where later.workspace_id = ${workspaceId}
          and later.session_id = ${sessionId}
          and later.finished_at is not null
          and later.finished_at > episode.created_at
          -- The failed turn's own notice is keyed by that turn; any other
          -- turn is newer work.
          and episode.dedupe_key <> ${childFailedTurnDedupeKeySql(sessionId, sql`later.id`)}
      )
    from ${schema.sessionSystemUpdateOutbox} episode
    where episode.workspace_id = ${workspaceId}
      and episode.source_session_id = ${sessionId}
      and episode.target_session_id = ${parentSessionId}
      and episode.kind = 'child_terminal_result'
    order by episode.created_at desc, episode.id desc
    limit 1
  ), false))`;
}

/** Failed sessions among `rows` whose failure their parent agent consumed. */
export async function sessionIdsWithHandledFailure(
  db: Database,
  workspaceId: string,
  rows: readonly Pick<SessionRow, "id" | "status" | "parentSessionId">[],
): Promise<Set<string>> {
  const failedChildIds = [
    ...new Set(
      rows.filter((row) => row.status === "failed" && row.parentSessionId).map((row) => row.id),
    ),
  ];
  if (failedChildIds.length === 0) return new Set();
  const handled = await rawRows<{ id: string }>(
    db,
    sql`
      select child.id
      from ${schema.sessions} child
      where child.workspace_id = ${workspaceId}
        and ${anyOf(sql`child.id`, failedChildIds, "uuid")}
        and child.status = 'failed'
        and ${sessionFailureHandledByParentSql(
          workspaceId,
          sql`child.id`,
          sql`child.parent_session_id`,
        )}
    `,
  );
  return new Set(handled.map((row) => row.id));
}

/**
 * Whether a session waits only on questions still with the agent that
 * started it (`held_for_agent`, see migration 1553): their notice is on its
 * way, queued, or in a turn that has not ended, and that agent can act.
 * Person-facing attention leaves such a session out.
 */
export function sessionQuestionsWithAgentSql(workspaceId: string | SQL, sessionId: SQL): SQL {
  return sql`(exists (
      select 1 from ${schema.sessionHumanInputRequests} asked
      where asked.workspace_id = ${workspaceId}
        and asked.session_id = ${sessionId}
        and asked.status = 'pending'
    )
    and not exists (
      select 1 from ${schema.sessionHumanInputRequests} asked
      where asked.workspace_id = ${workspaceId}
        and asked.session_id = ${sessionId}
        and asked.status = 'pending'
        and not (asked.held_for_agent and exists (
          select 1
          from ${schema.sessionSystemUpdateOutbox} notice
          join ${schema.sessions} agent
            on agent.workspace_id = notice.workspace_id
           and agent.id = notice.target_session_id
          left join ${schema.sessionSystemUpdates} received
            on received.workspace_id = notice.workspace_id
           and received.session_id = notice.target_session_id
           and received.dedupe_key = notice.dedupe_key
          where notice.workspace_id = ${workspaceId}
            and notice.dedupe_key = ${childRequiresActionDedupeKeySql(
              sql`asked.session_id`,
              sql`asked.turn_id`,
              sql`asked.turn_generation`,
            )}
            and agent.status not in ('failed', 'cancelled', 'waiting_capacity')
            and (
              received.state = 'pending'
              or (received.id is null and notice.status = 'pending')
              or (received.state = 'delivered' and exists (
                select 1 from ${schema.sessionTurns} answering
                where answering.workspace_id = ${workspaceId}
                  and answering.session_id = notice.target_session_id
                  and answering.id = received.delivered_turn_id
                  and answering.finished_at is null
              ))
            )
        ))
    ))`;
}

/** `requires_action` sessions among `rows` whose questions are with their agent. */
export async function sessionIdsWithQuestionsWithAgent(
  db: Database,
  workspaceId: string,
  rows: readonly Pick<SessionRow, "id" | "status" | "parentSessionId">[],
): Promise<Set<string>> {
  const waitingChildIds = [
    ...new Set(
      rows
        .filter((row) => row.status === "requires_action" && row.parentSessionId)
        .map((row) => row.id),
    ),
  ];
  if (waitingChildIds.length === 0) return new Set();
  const withAgent = await rawRows<{ id: string }>(
    db,
    sql`
      select child.id
      from ${schema.sessions} child
      where child.workspace_id = ${workspaceId}
        and ${anyOf(sql`child.id`, waitingChildIds, "uuid")}
        and child.status = 'requires_action'
        and ${sessionQuestionsWithAgentSql(workspaceId, sql`child.id`)}
    `,
  );
  return new Set(withAgent.map((row) => row.id));
}

/**
 * Remove control metadata derived from sessions other than the exact target.
 * Effective state and the opaque OCC etag remain usable without exposing
 * ancestor ids/titles/actors/reasons or descendant settlement facts.
 */
export function projectEffectiveControlForRelatedAccess(
  control: Session["effectiveControl"],
  sessionId: string,
  access: "target" | "root",
): Session["effectiveControl"] {
  if (access === "root") return control;
  const hasHiddenAncestorBlocker = control.blockers.some(
    (blocker) => blocker.kind === "session" && blocker.sessionId !== sessionId,
  );
  const hiddenAncestorBlocker = hasHiddenAncestorBlocker
    ? {
        kind: "session" as const,
        displayName: "An ancestor session",
        actor: null,
        reason: null,
        changedAt: null,
        revision: 0,
      }
    : null;
  let includedHiddenAncestor = false;
  const blockers = control.blockers.flatMap((blocker) => {
    if (blocker.kind !== "session" || blocker.sessionId === sessionId) return [blocker];
    if (!hiddenAncestorBlocker || includedHiddenAncestor) return [];
    includedHiddenAncestor = true;
    return [hiddenAncestorBlocker];
  });
  const primary = control.primaryBlocker;
  const primaryBlocker =
    primary?.kind === "session" && primary.sessionId !== sessionId
      ? hiddenAncestorBlocker
      : primary;
  return {
    ...control,
    primaryBlocker,
    blockers,
    additionalBlockerCount: Math.max(0, blockers.length - 1),
    resumeOptions:
      control.state === "paused"
        ? [
            {
              scope: "selected",
              targetId: sessionId,
              selectedStateAfter: "active",
              impactCopy: "Resume this session without changing other workstreams.",
            },
          ]
        : [],
    override: control.override?.rootSessionId === sessionId ? control.override : null,
    settlement: null,
  };
}

/**
 * Remove metadata derived from sessions other than the exact authorized
 * target, including parent identity, policy provenance, and descendant counts.
 */
export function projectSessionForRelatedAccess(
  session: Session,
  access: "target" | "root",
): Session {
  if (access === "root") return session;
  // Effective policy can be assembled either before or after this projection.
  // Hide both provenance carriers so later policy assembly cannot restore an
  // unauthorized ancestor id. Policy mode/selection/counts remain exact; this
  // changes only the read projection, never persisted policy or enforcement.
  const projectPolicyLineage = <T extends { inheritedFromSessionId: string | null }>(
    policy: T,
  ): T =>
    policy.inheritedFromSessionId !== null && policy.inheritedFromSessionId !== session.id
      ? { ...policy, inheritedFromSessionId: null }
      : policy;
  return {
    ...session,
    parentSessionId: null,
    toolPolicy: projectPolicyLineage(session.toolPolicy),
    ...(session.effectiveToolPolicy === undefined
      ? {}
      : { effectiveToolPolicy: projectPolicyLineage(session.effectiveToolPolicy) }),
    treeStats: EMPTY_SESSION_TREE_STATS,
    effectiveControl: projectEffectiveControlForRelatedAccess(
      session.effectiveControl,
      session.id,
      access,
    ),
  };
}

/**
 * Return bounded descendant aggregates for the bounded set of rows being
 * painted in the session rail. Each selected root receives an independent
 * fixed node/depth budget. `truncated=true` makes every count an explicit lower
 * bound when a deep, wide, overlapping, or cyclic graph reaches that budget.
 */
export async function sessionTreeStatsForSessions(
  db: Database,
  workspaceId: string,
  rootIds: string[],
  subjectId?: string,
): Promise<Map<string, SessionTreeStats>> {
  const uniqueRootIds = [...new Set(rootIds)];
  if (uniqueRootIds.length === 0) return new Map();
  if (uniqueRootIds.length > SESSION_TREE_STATS_MAX_ROOTS) {
    throw new RangeError(
      `Session tree stats projection exceeds ${SESSION_TREE_STATS_MAX_ROOTS} roots`,
    );
  }
  // Most chats have no sub-chats, and a root without a child (no session
  // names it as parent) has empty stats: every count below reads only
  // descendants. The stats statement costs about 100 ms to plan without row
  // security and several times that with it, against well under a
  // millisecond to run, and the plan cache keeps re-planning it for a single
  // root. One child probe per root through sessions_parent_idx (planned in
  // well under a millisecond) leaves it only for roots that have children.
  // A root on a legacy parent cycle has a child (the cycle's edge back to it)
  // and keeps the full statement, which reports it as truncated. Callers read
  // a missing root as empty.
  const parentRows = await rawRows<{ id: string }>(
    db,
    sql`
      select listed.id
      from unnest(${new Param(uniqueRootIds)}::uuid[]) as listed(id)
      -- LIMIT keeps this one probe per root: as a semi-join it read every
      -- sub-chat of a workspace much larger than the average one.
      cross join lateral (
        select from ${schema.sessions} child
        where child.workspace_id = ${workspaceId}
          and child.parent_session_id = listed.id
        limit 1
      ) child
    `,
  );
  if (parentRows.length === 0) return new Map();
  const parentRootIds = parentRows.map((row) => row.id);
  const rows = await rawRows<SessionTreeStatsRow>(
    db,
    sql`
      select
        root.id as "rootId",
        stats."directChildren",
        stats."totalDescendants",
        stats."runningDescendants",
        stats."queuedDescendants",
        stats."waitingDescendants",
        stats."attentionDescendants",
        stats."pausedDescendants",
        stats."pausedWorkDescendants",
        stats."failedDescendants",
        stats."unreadFailedDescendants",
        stats."unreadDescendants",
        stats."activelyWorkingDescendants",
        stats."attentionSince",
        stats.truncated
      from ${schema.sessions} root
      join ${schema.sessionEventCursors} root_cursor
        on root_cursor.account_id = root.account_id
       and root_cursor.workspace_id = root.workspace_id
       and root_cursor.session_id = root.id
      join ${schema.workspaceInferenceControls} workspace_control
        on workspace_control.workspace_id = root.workspace_id
      cross join lateral (
        -- A sub-chat root inherits its ancestors' pauses. An ancestor's pause
        -- reaches it unless a subtree resume newer than that pause sits below
        -- the ancestor; the workspace pause unless one sits anywhere above.
        with recursive ancestors(id, parent_session_id, override_revision, pause_revision, below, depth) as (
          select
            parent.id,
            parent.parent_session_id,
            parent.subtree_run_override_revision,
            case when parent.direct_control_state = 'paused' then parent.direct_pause_revision end,
            coalesce(root.subtree_run_override_revision, 0),
            1
          from ${schema.sessions} parent
          where parent.workspace_id = ${workspaceId}
            and parent.id = root.parent_session_id
            and parent.id <> root.id

          union all

          select
            parent.id,
            parent.parent_session_id,
            parent.subtree_run_override_revision,
            case when parent.direct_control_state = 'paused' then parent.direct_pause_revision end,
            greatest(ancestors.below, coalesce(ancestors.override_revision, 0)),
            ancestors.depth + 1
          from ancestors
          join ${schema.sessions} parent
            on parent.workspace_id = ${workspaceId}
           and parent.id = ancestors.parent_session_id
          where ancestors.depth < ${SESSION_TREE_STATS_MAX_DEPTH}
            and parent.id <> root.id
        )
        select
          max(pause_revision) filter (where pause_revision >= below) as pause_revision,
          coalesce(max(coalesce(override_revision, 0)), 0) as override_revision
        from ancestors
      ) root_lineage
      cross join lateral (
        -- Every node has exactly one parent, so a walk down child links can
        -- only revisit its own start node (when that start sits on a legacy
        -- parent cycle). Excluding the start therefore keeps the walk acyclic
        -- without carrying a path, and the depth bound caps the work.
        with recursive descendants(
          id,
          parent_session_id,
          status,
          active_turn_id,
          input_wait_until,
          input_wait_turn_id,
          awaiting_connection_since,
          admission_blocked,
          last_sequence,
          effective_pause_revision,
          depth
        ) as (
          select
            root.id,
            root.parent_session_id,
            root.status,
            root.active_turn_id,
            root.input_wait_until,
            root.input_wait_turn_id,
            root.awaiting_connection_since,
            root.admission_block is not null,
            root_cursor.last_meaningful_sequence,
            greatest(
              case
                when workspace_control.workspace_state = 'paused'
                  and workspace_control.workspace_pause_revision is not null
                  and greatest(
                    coalesce(root.subtree_run_override_revision, 0),
                    root_lineage.override_revision
                  ) <= workspace_control.workspace_pause_revision
                  then workspace_control.workspace_pause_revision
                else null
              end,
              root_lineage.pause_revision,
              case
                when root.direct_control_state = 'paused' then root.direct_pause_revision
                else null
              end
            ),
            0

          union all

          select
            child.id,
            child.parent_session_id,
            child.status,
            child.active_turn_id,
            child.input_wait_until,
            child.input_wait_turn_id,
            child.awaiting_connection_since,
            child.admission_block is not null,
            child_cursor.last_meaningful_sequence,
            greatest(
              case
                -- A subtree resume defeats every inherited pause older than it.
                -- Preserve only the strongest still-undefeated blocker, then
                -- apply the child's own pause (which its own override cannot defeat).
                when descendants.effective_pause_revision is not null
                  and (
                    child.subtree_run_override_revision is null
                    or child.subtree_run_override_revision <= descendants.effective_pause_revision
                  )
                  then descendants.effective_pause_revision
                else null
              end,
              case
                when child.direct_control_state = 'paused' then child.direct_pause_revision
                else null
              end
            ),
            descendants.depth + 1
          from descendants
          join ${schema.sessions} child
            on child.workspace_id = ${workspaceId}
           and child.parent_session_id = descendants.id
          join ${schema.sessionEventCursors} child_cursor
            on child_cursor.account_id = child.account_id
           and child_cursor.workspace_id = child.workspace_id
           and child_cursor.session_id = child.id
          where descendants.depth < ${SESSION_TREE_STATS_MAX_DEPTH}
            and child.id <> root.id
        ), bounded as materialized (
          -- PostgreSQL evaluates the recursive producer only as far as this
          -- unsorted LIMIT is consumed. One extra descendant is lookahead.
          select id, parent_session_id, status, active_turn_id, input_wait_until,
            input_wait_turn_id, awaiting_connection_since, admission_blocked, last_sequence,
            effective_pause_revision, depth
          from descendants
          limit ${SESSION_TREE_STATS_MAX_DESCENDANTS + 2}
        ), numbered as (
          select
            bounded.*,
            row_number() over () as ordinal
          from bounded
        ), counted as (
          -- The subject's personal state is read once per counted descendant.
          select
            numbered.*,
            personal.session_id is not null and personal.actively_working as actively_working,
            ${subjectId ?? null}::text is not null and numbered.last_sequence > coalesce(
              case
                when personal.manually_unread_through is not null then -1
                else personal.acknowledged_sequence
              end,
              0
            ) as unread,
            -- Probed only for unread failed descendants, the only ones a
            -- handled verdict changes; see sessionFailureHandledByParentSql.
            case when numbered.status = 'failed' and ${subjectId ?? null}::text is not null
              and numbered.last_sequence > coalesce(
                case
                  when personal.manually_unread_through is not null then -1
                  else personal.acknowledged_sequence
                end,
                0
              ) then ${sessionFailureHandledByParentSql(
                workspaceId,
                sql`numbered.id`,
                sql`numbered.parent_session_id`,
              )} else false end as failure_handled,
            -- An admission block reads as Stuck with its own Retry, not as a
            -- question for the person (the client's awaitsPerson).
            case when numbered.status = 'requires_action' and not numbered.admission_blocked then not ${sessionQuestionsWithAgentSql(
              workspaceId,
              sql`numbered.id`,
            )} else false end as awaits_person
          from numbered
          -- By the full key: a plan for the average person would match by
          -- person alone and reread all of a busy person's rows each time.
          left join lateral (
            select state.session_id, state.actively_working, state.manually_unread_through,
              state.acknowledged_sequence
            from ${schema.sessionPins} state
            where ${subjectId ?? null}::text is not null
              and state.workspace_id = ${workspaceId}
              and state.subject_id = ${subjectId ?? null}
              and state.session_id = numbered.id
            offset 0
          ) personal on true
          where numbered.ordinal <= ${SESSION_TREE_STATS_MAX_DESCENDANTS + 1}
            and numbered.depth > 0
        )
        select
          count(*) filter (where depth = 1)::int as "directChildren",
          count(*)::int as "totalDescendants",
          count(*) filter (
            where effective_pause_revision is null
              and status in ('running', 'recovering')
          )::int as "runningDescendants",
          count(*) filter (
            where effective_pause_revision is null
              and status in ('queued', 'waiting_capacity')
          )::int as "queuedDescendants",
          count(*) filter (
            where status = 'idle' and effective_pause_revision is null
              and active_turn_id is null
              and input_wait_until is not null
              and input_wait_turn_id = (
                select finished.id from ${schema.sessionTurns} finished
                where finished.workspace_id = ${workspaceId} and finished.session_id = counted.id
                  and finished.finished_at is not null
                  and ${sessionInputWaitDecidingTurnSql(
                    {
                      id: sql`finished.id`,
                      source: sql`finished.source`,
                      workspaceId: sql`finished.workspace_id`,
                      sessionId: sql`finished.session_id`,
                      finishedAt: sql`finished.finished_at`,
                      metadata: sql`finished.metadata`,
                    },
                    sql`counted.input_wait_turn_id`,
                  )}
                order by finished.finished_at desc, finished.position desc, finished.created_at desc limit 1
              )
          )::int as "waitingDescendants",
          count(*) filter (
            where awaits_person
              or ${sessionAwaitsConnectionSql(sql`status`, sql`awaiting_connection_since`)}
          )::int as "attentionDescendants",
          count(*) filter (where effective_pause_revision is not null)::int as "pausedDescendants",
          -- A prompt an admission block holds under Pause is paused work, as
          -- sessionActivity() reads it.
          count(*) filter (
            where effective_pause_revision is not null
              and status not in ('cancelled', 'failed')
              and (status <> 'requires_action' or admission_blocked)
              and (
                active_turn_id is not null
                or status in ('running', 'recovering', 'queued', 'waiting_capacity', 'requires_action')
              )
          )::int as "pausedWorkDescendants",
          count(*) filter (where status = 'failed')::int as "failedDescendants",
          -- A failure its parent agent already consumed is that agent's to handle,
          -- including anything the failed session logs after it (for example a
          -- late workspace capture): neither asks the person through an ancestor.
          count(*) filter (
            where status = 'failed' and unread and not failure_handled
          )::int as "unreadFailedDescendants",
          count(*) filter (where unread and not failure_handled)::int as "unreadDescendants",
          count(*) filter (where actively_working)::int as "activelyWorkingDescendants",
          -- Oldest still-open requires_action turn, or connection card wait,
          -- among the counted attention descendants. The correlated lookup
          -- runs only for rows passing the FILTER and walks
          -- session_turns_workspace_queue_idx (workspace_id, session_id, status, position).
          least(
            min((
              select min(waiting_turn.updated_at)
              from ${schema.sessionTurns} waiting_turn
              where waiting_turn.workspace_id = ${workspaceId}
                and waiting_turn.session_id = counted.id
                and waiting_turn.status = 'requires_action'
            )) filter (where awaits_person),
            min(awaiting_connection_since) filter (
              where ${sessionAwaitsConnectionSql(sql`status`, sql`awaiting_connection_since`)}
            )
          ) as "attentionSince",
          (
            -- The lookahead row proves more descendants than the budget.
            exists (
              select 1 from numbered
              where numbered.ordinal > ${SESSION_TREE_STATS_MAX_DESCENDANTS + 1}
            )
            -- A start node on a legacy parent cycle has an edge back to it
            -- from one of its descendants, which the walk refuses to follow.
            or (
              root.parent_session_id is not null
              and exists (
                select 1 from numbered
                where numbered.ordinal <= ${SESSION_TREE_STATS_MAX_DESCENDANTS + 1}
                  and numbered.id = root.parent_session_id
              )
            )
            or exists (
              select 1
              from numbered
              join ${schema.sessions} deeper
                on deeper.workspace_id = ${workspaceId}
               and deeper.parent_session_id = numbered.id
              where numbered.ordinal <= ${SESSION_TREE_STATS_MAX_DESCENDANTS + 1}
                and numbered.depth = ${SESSION_TREE_STATS_MAX_DEPTH}
            )
          ) as truncated
        from counted
      ) stats
      where root.workspace_id = ${workspaceId}
        and ${anyOf(sql`root.id`, parentRootIds, "uuid")}
    `,
  );
  return new Map(
    rows.map((row) => [
      row.rootId,
      {
        directChildren: Number(row.directChildren),
        totalDescendants: Number(row.totalDescendants),
        runningDescendants: Number(row.runningDescendants),
        queuedDescendants: Number(row.queuedDescendants),
        waitingDescendants: Number(row.waitingDescendants),
        attentionDescendants: Number(row.attentionDescendants),
        pausedDescendants: Number(row.pausedDescendants),
        pausedWorkDescendants: Number(row.pausedWorkDescendants),
        failedDescendants: Number(row.failedDescendants),
        unreadFailedDescendants: Number(row.unreadFailedDescendants),
        unreadDescendants: Number(row.unreadDescendants),
        activelyWorkingDescendants: Number(row.activelyWorkingDescendants),
        attentionSince: row.attentionSince ? new Date(row.attentionSince).toISOString() : null,
        truncated: row.truncated,
      },
    ]),
  );
}

/**
 * When each given `requires_action` session's own open turn entered that
 * state: the oldest still-open `requires_action` turn per session. Only the
 * ids whose current status is `requires_action` should be passed; the lookup
 * walks `session_turns_workspace_queue_idx` per session and returns no row
 * for sessions with no such turn.
 */
export async function sessionRequiresActionSinceForSessions(
  db: Database,
  workspaceId: string,
  sessionIds: readonly string[],
): Promise<Map<string, string>> {
  const uniqueIds = [...new Set(sessionIds)];
  if (uniqueIds.length === 0) return new Map();
  const rows = await rawRows<{ sessionId: string; since: Date | string }>(
    db,
    sql`
      select
        ${schema.sessionTurns.sessionId} as "sessionId",
        min(${schema.sessionTurns.updatedAt}) as "since"
      from ${schema.sessionTurns}
      where ${schema.sessionTurns.workspaceId} = ${workspaceId}
        and ${anyOf(schema.sessionTurns.sessionId, uniqueIds)}
        and ${schema.sessionTurns.status} = 'requires_action'
      group by ${schema.sessionTurns.sessionId}
    `,
  );
  return new Map(rows.map((row) => [row.sessionId, new Date(row.since).toISOString()]));
}

/**
 * Each listed session's newest turn in execution order: the last queued turn,
 * else the turn currently executing, else the most recently finished turn.
 * Three bounded backward probes of existing partial indexes per session
 * (prompt queue, one current inference, finished order), so a long session
 * costs the same as a new one. Sessions without turns are absent.
 */
export async function sessionLatestTurnsForSessions(
  db: Database,
  workspaceId: string,
  sessionIds: readonly string[],
): Promise<Map<string, SessionListLatestTurn>> {
  const uniqueIds = [...new Set(sessionIds)];
  if (uniqueIds.length === 0) return new Map();
  const rows = await rawRows<{
    sessionId: string;
    id: string;
    status: SessionListLatestTurn["status"];
    startedAt: Date | string | null;
    finishedAt: Date | string | null;
  }>(
    db,
    sql`
      select listed.session_id as "sessionId", latest.id, latest.status,
        latest.started_at as "startedAt", latest.finished_at as "finishedAt"
      from unnest(${`{${uniqueIds.join(",")}}`}::uuid[]) as listed(session_id)
      cross join lateral (
        select candidate.id, candidate.status, candidate.started_at, candidate.finished_at
        from (
          (select queued.id, queued.status, queued.started_at, queued.finished_at, 0 as rank
            from ${schema.sessionTurns} queued
            where queued.workspace_id = ${workspaceId}::uuid
              and queued.session_id = listed.session_id
              and queued.status = 'queued'
            order by queued.position desc
            limit 1)
          union all
          (select current_turn.id, current_turn.status, current_turn.started_at,
              current_turn.finished_at, 1 as rank
            from ${schema.sessionTurns} current_turn
            where current_turn.workspace_id = ${workspaceId}::uuid
              and current_turn.session_id = listed.session_id
              and current_turn.status in ('running', 'requires_action', 'recovering', 'waiting_capacity')
            limit 1)
          union all
          (select finished.id, finished.status, finished.started_at, finished.finished_at, 2 as rank
            from ${schema.sessionTurns} finished
            where finished.workspace_id = ${workspaceId}::uuid
              and finished.session_id = listed.session_id
              and finished.finished_at is not null
            order by finished.finished_at desc, finished.position desc, finished.created_at desc
            limit 1)
        ) candidate
        order by candidate.rank
        limit 1
      ) latest
    `,
  );
  const iso = (value: Date | string | null) =>
    value === null ? null : new Date(value).toISOString();
  return new Map(
    rows.map((row) => [
      row.sessionId,
      {
        id: row.id,
        status: row.status,
        startedAt: iso(row.startedAt),
        finishedAt: iso(row.finishedAt),
      },
    ]),
  );
}
