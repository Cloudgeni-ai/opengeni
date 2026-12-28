import { type SQL, and, eq, sql } from "drizzle-orm";
import * as schema from "../schema";
import { sessionAwaitsConnectionSql, sessionInputWaitDecidingTurnSql } from "./input-wait-state";
import {
  archivedSiteConversationFilters,
  sessionFilters,
  sessionRelatedListScope,
} from "./list-filters";
import type { ListSessionsForSubjectOptions } from "./personal-state";
import { sessionArchivedSql } from "./session-rows";
import { sessionFailureHandledByParentSql, sessionQuestionsWithAgentSql } from "./tree-stats";

/** The top-level chats whose trees a list's totals count. */
export function listedRootFilters(
  workspaceId: string,
  options: ListSessionsForSubjectOptions,
  openingSearch?: SQL,
): SQL {
  const archiveStatus = options.archiveStatus ?? (options.archivedOnly ? "archived" : "active");
  // A grouped rail counts Site conversations in its project totals and gets
  // their Site rows here; its ordinary rows still omit them.
  const siteConversations = options.siteConversations ? "include" : undefined;
  return and(
    eq(schema.sessions.workspaceId, workspaceId),
    ...sessionFilters(
      {
        ...options,
        ...(siteConversations ? { siteConversations } : {}),
        parentSessionId: null,
        needsYouOnly: false,
        archiveStatus: "all",
      },
      openingSearch,
    ),
    ...(archiveStatus === "all"
      ? []
      : [
          archiveStatus === "archived"
            ? sessionArchivedSql(sql`${schema.sessions}`)
            : sql`not (${sessionArchivedSql(sql`${schema.sessions}`)})`,
        ]),
    // A Site this person archived from their sidebar hides its conversations
    // with its row, as an archived chat hides its tree.
    ...(archiveStatus === "active" && siteConversations
      ? archivedSiteConversationFilters({ ...options, siteConversations })
      : []),
  )!;
}

/**
 * The CTEs `personal_state`, `roots`, `visible_children` and `nodes`: the
 * listed trees with each chat's effective pause and this person's state.
 *
 * `personal_state` is inlined so each lateral lookup can use the session key.
 * A materialized workspace range has no index: generic estimates can choose to
 * rescan the whole range once per root or descendant.
 */
export function listedNodeCtes(
  workspaceId: string,
  options: Pick<ListSessionsForSubjectOptions, "subjectId" | "authorizationScope">,
  rootFilters: SQL,
  pinnedTrees: "with-pinned" | "without-pinned" = "without-pinned",
): SQL {
  // With pinned trees, `pinned_path` is about sub-chats alone, and each chat
  // tells when it was created.
  const withPinned = pinnedTrees === "with-pinned";
  return sql`personal_state as not materialized (
      select workspace_id, subject_id, session_id, pinned, archived,
        acknowledged_sequence, manually_unread_through, actively_working
      from ${schema.sessionPins}
      where workspace_id = ${workspaceId} and subject_id = ${options.subjectId}
    ), roots as materialized (
      select ${schema.sessions.id} as id, ${schema.sessions.channelId} as channel_id,
        ${schema.sessions.accountId} as account_id,
        ${schema.sessions.status} as status,
        ${schema.sessions.directControlState} as direct_control_state,
        ${schema.sessions.directPauseRevision} as direct_pause_revision,
        ${schema.sessions.subtreeRunOverrideRevision} as subtree_run_override_revision,
        ${schema.sessions.activeTurnId} as active_turn_id,
        ${schema.sessions.inputWaitUntil} as input_wait_until,
        ${schema.sessions.inputWaitTurnId} as input_wait_turn_id,
        ${schema.sessions.awaitingConnectionSince} as awaiting_connection_since,
        ${schema.sessions.admissionBlock} is not null as admission_blocked,
        ${schema.sessions.siteId} as site_id,
        ${schema.sessions.scheduledTaskId} as scheduled_task_id,
        ${schema.sessions.siteAccessRootId} is not null as site_conversation,
        ${schema.sessions.createdAt} as created_at,
        ${schema.sessions.metadata}->'_opengeniSiteOrigin'->>'title' as origin_title,
        ${sessionRelatedListScope(options.authorizationScope)} as related,
        ${sessionArchivedSql(sql`${schema.sessions}`)} as archived,
        coalesce(root_personal.pinned, false) as pinned,
        coalesce(case when root_personal.manually_unread_through is not null then -1
          else root_personal.acknowledged_sequence end, 0) as acknowledged_sequence,
        coalesce(root_personal.actively_working, false) as actively_working
      from ${schema.sessions}
      left join lateral (
        select * from personal_state where session_id = ${schema.sessions.id} offset 0
      ) root_personal on true
      where ${rootFilters}
    ), visible_children as materialized (
      -- Immutable root lineage excludes trees that cannot enter this recursion.
      -- Retain each child's RLS check and materialize once, so depth cannot
      -- multiply base-table or personal-state scans. Archived and pinned trees
      -- are in no project's summary, and hold most sub-chats of a long-used
      -- workspace: what a pinned tree still tells is read by asking_path.
      select child.id, child.parent_session_id, child.account_id, child.status, child.active_turn_id,
        child.input_wait_until, child.input_wait_turn_id, child.awaiting_connection_since,
        child.admission_block is not null as admission_blocked,
        child.subtree_run_override_revision,
        child.direct_control_state, child.direct_pause_revision,
        coalesce(personal.pinned, false) as pinned,
        coalesce(case when personal.manually_unread_through is not null then -1
          else personal.acknowledged_sequence end, 0) as acknowledged_sequence,
        coalesce(personal.actively_working, false) as actively_working
        ${withPinned ? sql`, child.created_at` : sql``}
      from ${schema.sessions} child
      left join lateral (
        select * from personal_state where session_id = child.id offset 0
      ) personal on true
      where child.workspace_id = ${workspaceId} and child.parent_session_id is not null
        and exists (select 1 from roots root where root.related
          and not root.archived ${withPinned ? sql`` : sql`and not root.pinned`} and root.id = child.root_session_id)
    ), nodes(root_id, channel_id, id, parent_session_id, account_id, status, active_turn_id,
        input_wait_until, input_wait_turn_id, awaiting_connection_since, admission_blocked,
        pause_revision, pinned_path, related, acknowledged_sequence, actively_working
        ${withPinned ? sql`, created_at` : sql``}) as (
      select root.id, root.channel_id, root.id, null::uuid, root.account_id, root.status,
        root.active_turn_id, root.input_wait_until, root.input_wait_turn_id,
        root.awaiting_connection_since, root.admission_blocked,
        greatest(
          case when control.workspace_state = 'paused' and
            (root.subtree_run_override_revision is null or
             root.subtree_run_override_revision <= control.workspace_pause_revision)
            then control.workspace_pause_revision end,
          case when root.direct_control_state = 'paused' then root.direct_pause_revision end
        ),
        ${withPinned ? sql`false` : sql`root.pinned`}, root.related,
        root.acknowledged_sequence, root.actively_working
        ${withPinned ? sql`, root.created_at` : sql``}
      from roots root join ${schema.workspaceInferenceControls} control
        on control.workspace_id = ${workspaceId}
      union all
      select parent.root_id, parent.channel_id, child.id, child.parent_session_id,
        child.account_id, child.status,
        child.active_turn_id, child.input_wait_until, child.input_wait_turn_id,
        child.awaiting_connection_since, child.admission_blocked,
        greatest(
          case when child.subtree_run_override_revision is null or
              child.subtree_run_override_revision <= parent.pause_revision
            then parent.pause_revision end,
          case when child.direct_control_state = 'paused' then child.direct_pause_revision end
        ),
        parent.pinned_path or child.pinned, parent.related,
        child.acknowledged_sequence, child.actively_working
        ${withPinned ? sql`, child.created_at` : sql``}
      from nodes parent join visible_children child
        on child.parent_session_id = parent.id
      where parent.related
    )`;
}

/** A chat that waits for a person: for an answer no agent holds, or a card. */
export function chatNeedsPersonSql(workspaceId: string, chat: "nodes" | "child"): SQL {
  const column = (name: string) => sql.raw(`${chat}.${name}`);
  return sql`case when ${column("status")} = 'requires_action'
      then not ${column("admission_blocked")}
        and not ${sessionQuestionsWithAgentSql(workspaceId, column("id"))}
      else ${sessionAwaitsConnectionSql(column("status"), column("awaiting_connection_since"))} end`;
}

/**
 * What a list counts about each row of `nodes`; {@link measuredChatCursorJoin}
 * supplies `cursor`. The selected names are `unread`, `failure_handled`,
 * `active_work`, `attention_since`, `needs_person` and `input_wait`.
 */
export function measuredChatColumns(workspaceId: string): SQL {
  return sql`cursor.last_meaningful_sequence > nodes.acknowledged_sequence as unread,
        -- Probed only for unread failures, the only ones it changes.
        case when nodes.status = 'failed'
          and cursor.last_meaningful_sequence > nodes.acknowledged_sequence
        then ${sessionFailureHandledByParentSql(
          workspaceId,
          sql`nodes.id`,
          sql`nodes.parent_session_id`,
        )} else false end as failure_handled,
        nodes.actively_working as active_work,
        case when nodes.status = 'requires_action' then (
          select min(turn.updated_at) from ${schema.sessionTurns} turn
          where turn.workspace_id = ${workspaceId} and turn.session_id = nodes.id
            and turn.status = 'requires_action'
        ) when ${sessionAwaitsConnectionSql(sql`nodes.status`, sql`nodes.awaiting_connection_since`)}
          then nodes.awaiting_connection_since end as attention_since,
        ${chatNeedsPersonSql(workspaceId, "nodes")} as needs_person,
        nodes.status = 'idle' and nodes.active_turn_id is null
          and nodes.input_wait_until is not null
          and nodes.input_wait_turn_id = (
            select finished.id from ${schema.sessionTurns} finished
            where finished.workspace_id = ${workspaceId} and finished.session_id = nodes.id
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
                sql`nodes.input_wait_turn_id`,
              )}
            order by finished.finished_at desc, finished.position desc, finished.created_at desc limit 1
          ) as input_wait`;
}

export function measuredChatCursorJoin(workspaceId: string): SQL {
  return sql`-- Probe only contributing nodes. A workspace-wide cursor scan evaluates
      -- its session visibility policy even for archived/pinned trees discarded
      -- by this query. Keep all RLS checks, but key them after node filtering.
      join lateral (
        select last_meaningful_sequence from ${schema.sessionEventCursors} cursor
        where cursor.workspace_id = ${workspaceId}
          and cursor.session_id = nodes.id and cursor.account_id = nodes.account_id
        offset 0
      ) cursor on true`;
}
