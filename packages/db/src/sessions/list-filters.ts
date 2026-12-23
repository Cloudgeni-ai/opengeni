import {
  SESSION_AUTHORIZATION_LIST_SCOPE_MAX_IDS,
  type Session,
  type SessionAgentAccessViewer,
  type SessionAuthorizationListScope,
} from "@opengeni/contracts";
import {
  type AnyColumn,
  Param,
  type SQL,
  and,
  asc,
  desc,
  eq,
  gte,
  ilike,
  inArray,
  isNull,
  lt,
  or,
  sql,
} from "drizzle-orm";
import * as schema from "../schema";
import type { Database } from "../database";
import { sessionActivityAtSql } from "../session-activity-sql";
import { siteSessionAccessFilter } from "../site-session-access";
import { anyOf } from "../sql-arrays";
import { sessionAwaitsConnectionSql } from "./input-wait-state";
import { SessionListCursorError } from "./list-cursors";
import {
  SESSION_LIST_MAX_SESSION_IDS,
  SESSION_LIST_SCHEDULED_RUN_COUNT_LIMIT,
} from "./list-options";
import type { ListSessionsForSubjectOptions } from "./personal-state";
import { sessionArchivedSql } from "./session-rows";
import { sessionQuestionsWithAgentSql } from "./tree-stats";

export function withRequiresActionSince<
  T extends Pick<Session, "id" | "status" | "requiresActionSince">,
>(session: T, since: ReadonlyMap<string, string>): T {
  return {
    ...session,
    requiresActionSince:
      session.status === "requires_action" ? (since.get(session.id) ?? null) : null,
  };
}

export function sessionRelatedListScope(scope: SessionAuthorizationListScope | undefined): SQL {
  if (!scope) return sql`true`;
  // Used only for parentless roots: target-only grants never admit relatives.
  return sessionAuthorizationRootScopeFilter(scope, false);
}

/**
 * Exact target grants never imply visibility of relatives. A chat an
 * admission block holds reads as Stuck with its own Retry, not as a question
 * for the person (the client's awaitsPerson).
 */
function sessionNeedsYouSql(scope: SessionAuthorizationListScope | undefined): SQL {
  return sql`(
    ${schema.sessions.status} = 'failed'
    or (
      ${schema.sessions.status} = 'requires_action'
      and ${schema.sessions.admissionBlock} is null
      and not ${sessionQuestionsWithAgentSql(sql`${schema.sessions.workspaceId}`, sql`${schema.sessions.id}`)}
    )
    or ${sessionAwaitsConnectionSql(schema.sessions.status, schema.sessions.awaitingConnectionSince)}
    or (
      ${schema.sessions.parentSessionId} is null
      and ${sessionRelatedListScope(scope)}
      and exists (
        with recursive attention_tree(id, status, awaiting_connection_since, admission_blocked) as (
          select child.id, child.status, child.awaiting_connection_since,
            child.admission_block is not null
          from ${schema.sessions} child
          where child.workspace_id = ${schema.sessions.workspaceId}
            and child.parent_session_id = ${schema.sessions.id}
          union
          select child.id, child.status, child.awaiting_connection_since,
            child.admission_block is not null
          from attention_tree parent
          join ${schema.sessions} child on child.parent_session_id = parent.id
          where child.workspace_id = ${schema.sessions.workspaceId}
        )
        select 1 from attention_tree
        where (status = 'requires_action' and not admission_blocked
            and not ${sessionQuestionsWithAgentSql(sql`${schema.sessions.workspaceId}`, sql`attention_tree.id`)})
          or ${sessionAwaitsConnectionSql(sql`status`, sql`awaiting_connection_since`)}
      )
    )
  )`;
}

/**
 * A workstream is the subject's when any session in its tree was created by
 * them or received a prompt they sent directly. Agent-relayed and service
 * turns do not count, even when they carry the human's causal authority.
 * Applies to every row through its root, so a root page and its children
 * agree. Keep the existential turn probe keyed by session: pulling it into a
 * workspace-wide hashed subplan reads a person's entire prompt history, and
 * repeats turn RLS checks, even when the page contains only a few roots.
 * OFFSET 0 preserves the correlated index probes without changing predicates.
 */
export function sessionMineSql(subjectId: string): SQL {
  return sql`(
    exists (
      select 1 from ${schema.sessions} mine_created
      where mine_created.workspace_id = ${schema.sessions.workspaceId}
        and mine_created.root_session_id = ${schema.sessions.rootSessionId}
        and mine_created.created_by_kind = 'subject'
        and mine_created.created_by_subject_id = ${subjectId}
    )
    or exists (
      select 1 from ${schema.sessions} mine_tree
      where mine_tree.workspace_id = ${schema.sessions.workspaceId}
        and mine_tree.root_session_id = ${schema.sessions.rootSessionId}
        and exists (
          select 1 from ${schema.sessionTurns} mine_turn
          where mine_turn.workspace_id = mine_tree.workspace_id
            and mine_turn.session_id = mine_tree.id
            and ${sessionTurnHumanPromptSql(sql`mine_turn`)}
            and mine_turn.initiator_subject_id = ${subjectId}
          offset 0
        )
      offset 0
    )
  )`;
}

/** Exact partial-index predicate for a prompt a person sent directly. */
function sessionTurnHumanPromptSql(turn: SQL): SQL {
  return sql`${turn}.initiator_kind = 'subject'
        and ${turn}.source in ('user', 'api')
        and ${turn}.surface is distinct from 'agent'`;
}

export function compareCodePoints(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Leaves out the chats this person pinned. They are few, so they are read once
 * and compared by id: a probe per row would make the planner price every run a
 * folded page might read.
 */
export function withoutPinnedSessions(workspaceId: string, subjectId: string): SQL {
  return sql`not ${schema.sessions.id} = any(array(
                select fold_pin.session_id from ${schema.sessionPins} fold_pin
                where fold_pin.workspace_id = ${workspaceId}::uuid
                  and fold_pin.subject_id = ${subjectId}
                  and fold_pin.pinned))`;
}

/**
 * Bound on Site rows per read. Pinned rows are kept first, then by the later of
 * the newest publish and conversation activity, so Sites nobody touched for a
 * long time fall past it; the Artifacts page lists every Site.
 */
export const SITE_CONVERSATION_GROUP_LIMIT = 200;

/**
 * A Site this person archived from their sidebar hides its conversations from
 * every view of their sidebar (grouped, flat and search), as an archived chat
 * hides its tree. Only the console's opt-in listing of Site conversations is
 * affected; a Site's own conversation list and agent callers are not.
 */
export function archivedSiteConversationFilters(
  options: Pick<
    ListSessionsForSubjectOptions,
    "authorizationScope" | "subjectId" | "originSiteId" | "siteAccessId" | "siteConversations"
  >,
): SQL[] {
  if (
    !options.siteConversations ||
    options.originSiteId ||
    options.siteAccessId ||
    options.authorizationScope?.agentAccessViewer
  )
    return [];
  return [
    sql`not (${schema.sessions.siteAccessRootId} is not null and exists (
      select 1 from ${schema.siteSidebarStates} hidden
      where hidden.workspace_id = ${schema.sessions.workspaceId}
        and hidden.subject_id = ${options.subjectId}
        and hidden.site_id = ${schema.sessions.siteId} and hidden.archived_at is not null))`,
  ];
}

export function sessionFilters(
  options: Pick<
    ListSessionsForSubjectOptions,
    | "authorizationScope"
    | "parentSessionId"
    | "search"
    | "subjectId"
    | "archivedOnly"
    | "archiveStatus"
    | "channelId"
    | "originSiteId"
    | "siteAccessId"
    | "siteConversations"
    | "createdBy"
    | "updatedFrom"
    | "updatedBefore"
    | "createdFrom"
    | "createdBefore"
    | "scopeSubjectId"
    | "needsYouOnly"
    | "contentArchivedOnly"
    | "mineOnly"
    | "sessionIds"
    | "scheduledTaskId"
  >,
  openingSearch?: SQL,
): SQL[] {
  const filters: SQL[] = [
    sql`not exists (
      select 1
      from ${schema.slackInteractions} private_slack_interaction
      where private_slack_interaction.workspace_id = ${schema.sessions.workspaceId}
        and private_slack_interaction.session_reservation_id = ${schema.sessions.rootSessionId}
        and private_slack_interaction.visibility = 'private'
        and private_slack_interaction.owning_subject_id <> ${options.subjectId}
    )`,
  ];
  if (options.needsYouOnly) filters.push(sessionNeedsYouSql(options.authorizationScope));
  if (options.contentArchivedOnly) {
    filters.push(sql`${schema.sessions.contentArchiveState} = 'archived'`);
  }
  if (options.mineOnly) filters.push(sessionMineSql(options.subjectId));
  if (options.siteAccessId) {
    filters.push(siteSessionAccessFilter(options.siteAccessId, options.subjectId));
  } else if (options.originSiteId) {
    filters.push(
      eq(schema.sessions.siteId, options.originSiteId),
      sql`${schema.sessions.siteAccessRootId} is not null`,
    );
  } else if (
    options.siteConversations !== "include" ||
    options.authorizationScope?.agentAccessViewer
  ) {
    // App-internal execution is not ordinary workspace conversation discovery.
    // This is presentation scope only: native ownership and Site RLS still apply.
    // The console rail opts in explicitly (`include` or `group`); agent
    // callers keep their own-root bound so the option never widens discovery.
    const ownRoot = options.authorizationScope?.agentAccessViewer?.callerRootSessionId;
    filters.push(
      ownRoot
        ? sql`(${schema.sessions.siteAccessRootId} is null OR ${schema.sessions.rootSessionId} = ${ownRoot}::uuid)`
        : sql`${schema.sessions.siteAccessRootId} is null`,
    );
  }
  // A chat is archived for everyone, and its sub-chats with it. A chat without
  // a parent is its own root, so a list of root chats reads each row's own
  // state. Any other list looks the root of a sub-chat up by key, as a scalar:
  // as EXISTS, a plan for the average workspace reread all of a large one's
  // archived chats for each.
  const archivedSelf = sessionArchivedSql(sql`${schema.sessions}`);
  const archivedRoot =
    options.parentSessionId === null
      ? archivedSelf
      : sql`case when ${schema.sessions.rootSessionId} = ${schema.sessions.id} then ${archivedSelf}
          else coalesce((
            select ${sessionArchivedSql(sql`archive_root`)}
            from ${schema.sessions} archive_root
            where archive_root.workspace_id = ${schema.sessions.workspaceId}
              and archive_root.id = ${schema.sessions.rootSessionId}
          ), false) end`;
  const archiveStatus = options.archiveStatus ?? (options.archivedOnly ? "archived" : "active");
  if (archiveStatus !== "all") {
    filters.push(archiveStatus === "archived" ? archivedRoot : sql`not (${archivedRoot})`);
  }
  if (archiveStatus === "active") filters.push(...archivedSiteConversationFilters(options));
  if (options.authorizationScope) {
    filters.push(
      options.parentSessionId === null
        ? sessionAuthorizationRootScopeFilter(options.authorizationScope)
        : sessionAuthorizationScopeFilter(options.authorizationScope),
    );
  }
  if (Object.prototype.hasOwnProperty.call(options, "parentSessionId")) {
    const parentSessionId = options.parentSessionId;
    if (parentSessionId === null) {
      filters.push(isNull(schema.sessions.parentSessionId));
    } else if (parentSessionId !== undefined) {
      filters.push(eq(schema.sessions.parentSessionId, parentSessionId));
    }
  }
  // Every word must appear in the title or the first message, in any order, so
  // "deploy fix" finds "Fix the deploy script". Words are literal,
  // case-insensitive substrings rather than user-authored SQL globbing.
  if (openingSearch) filters.push(openingSearch);
  for (const word of sessionSearchWords(options.search)) {
    const pattern = sessionSearchPattern(word);
    filters.push(
      or(ilike(schema.sessions.title, pattern), ilike(schema.sessions.initialMessage, pattern))!,
    );
  }
  if (options.channelId !== undefined) {
    filters.push(
      options.channelId === null
        ? isNull(schema.sessions.channelId)
        : eq(schema.sessions.channelId, options.channelId!),
    );
  }
  if (options.createdBy) {
    filters.push(
      // Without a kind, keep both kinds explicit so the creator index's
      // leading kind column still bounds the scan.
      options.createdBy.kind
        ? eq(schema.sessions.createdByKind, options.createdBy.kind)
        : inArray(schema.sessions.createdByKind, ["subject", "service"]),
      eq(schema.sessions.createdBySubjectId, options.createdBy.subjectId),
    );
  }
  if (options.updatedFrom) {
    filters.push(
      sql`${sessionActivityAtSql(schema.sessions.id)} >= ${options.updatedFrom.toISOString()}::timestamptz`,
    );
  }
  if (options.updatedBefore) {
    filters.push(
      sql`${sessionActivityAtSql(schema.sessions.id)} < ${options.updatedBefore.toISOString()}::timestamptz`,
    );
  }
  if (options.createdFrom) filters.push(gte(schema.sessions.createdAt, options.createdFrom));
  if (options.createdBefore) filters.push(lt(schema.sessions.createdAt, options.createdBefore));
  if (options.scopeSubjectId) {
    filters.push(eq(schema.sessions.scopeSubjectId, options.scopeSubjectId));
  }
  if (options.sessionIds) {
    if (options.sessionIds.length > SESSION_LIST_MAX_SESSION_IDS)
      throw new SessionListCursorError(
        `sessionIds accepts at most ${SESSION_LIST_MAX_SESSION_IDS} ids`,
      );
    // An empty selection matches nothing, never everything.
    filters.push(anyOf(schema.sessions.id, [...new Set(options.sessionIds)]));
  }
  if (options.scheduledTaskId !== undefined) {
    filters.push(sql`${sessionScheduledTaskIdSql} = ${options.scheduledTaskId}::text`);
  }
  return filters;
}

/**
 * The automation a session is a run of: metadata.scheduledTaskId, kept in a
 * plain column by a trigger (migration 1924) so that comparing it is a
 * leakproof index condition under row-level security
 * (`sessions_scheduled_task_created_idx`, migration 1928). The session's event
 * cursor row carries a copy, next to its activity
 * (`session_event_cursors_scheduled_task_activity_idx`, migration 1929).
 */
const sessionScheduledTaskIdSql = schema.sessions.scheduledTaskId;

/**
 * One sort key of an ordinary page, written against the unaliased `sessions`
 * (and, in activity order, the unaliased `session_event_cursors`).
 */
export type SessionListSortKey = { value: SQL | AnyColumn; direction: "asc" | "desc" };

/**
 * Where a fold subquery reads sessions. In activity order the keys live on the
 * event cursor row (1878), so each subquery joins it under its own unaliased
 * name and the keys and filters bind to the subquery's own rows. Ordinary
 * chats and each automation's runs are classified by the cursor's copy of the
 * automation, so a walk in activity order skips runs on the narrow cursor row.
 */
function scheduledRunFoldSource(activity: boolean) {
  if (!activity) {
    return {
      from: sql`${schema.sessions}`,
      workspaceId: schema.sessions.workspaceId,
      taskId: sessionScheduledTaskIdSql,
    };
  }
  return {
    from: sql`${schema.sessionEventCursors} inner join ${schema.sessions}
      on ${schema.sessions.workspaceId} = ${schema.sessionEventCursors.workspaceId}
      and ${schema.sessions.id} = ${schema.sessionEventCursors.sessionId}`,
    workspaceId: schema.sessionEventCursors.workspaceId,
    taskId: schema.sessionEventCursors.scheduledTaskId,
  };
}

/**
 * Sessions in event cursor activity order: the cursor index drives, and each
 * cursor row looks its session up by primary key (`limit 1` keeps the lookup
 * lateral). The lateral row takes the name `sessions`, so filters written
 * against the unaliased table bind to it. Both tables keep row-level security.
 */
export function scheduledRunFoldActivityFirstSource(): SQL {
  return sql`${schema.sessionEventCursors} cross join lateral (
      select ${schema.sessions}.* from ${schema.sessions}
      where ${schema.sessions.workspaceId} = ${schema.sessionEventCursors.workspaceId}
        and ${schema.sessions.id} = ${schema.sessionEventCursors.sessionId}
      limit 1
    ) as ${schema.sessions}`;
}

/**
 * The ids of one folded page, in the page's order: ordinary chats merged with
 * one row per automation, its first matching run in the page's own order. Each
 * automation is one row at a position only its own runs' sort keys decide, so
 * a keyset cursor pages by rows: activity in an older run never moves the row
 * in a creation or name sort. `matching` must be the page's complete row
 * predicate (filters and pin exclusion, never the cursor): a run is hidden
 * only behind another run the caller would see in this same list.
 *
 * Ordinary chats come from the page's own index (the event cursor's activity
 * index in activity order); the last of a full page bounds the runs, since a
 * run beyond that chat cannot make the page. Without a selective filter, a
 * skip scan visits each automation once and walks its runs in the page's
 * order (`session_event_cursors_scheduled_task_activity_idx` /
 * `sessions_scheduled_task_created_idx`; name order sorts one automation's
 * runs) to the first matching run or the bound, so hidden runs are never read.
 * A selective filter takes heads from the runs it matches instead
 * ({@link scheduledRunMatchingHeads}), about what an unfolded page reads.
 * Every comparison on those indexes is a plain column comparison, which
 * row-level security allows as an index condition. The predicates reuse
 * filters written against the unaliased `sessions`; each subquery binds them
 * to its own rows by shadowing that name, and never refers to the outer row.
 * The caller's statement reads the returned ids in the same snapshot, so it
 * need not repeat the filters.
 */
export function scheduledRunFoldPage(input: {
  workspaceId: string;
  matching: SQL;
  /**
   * The predicate narrows rows beyond the list's shape (a person, a date,
   * search, ids): heads come from the matching runs, so the cost follows the
   * matches rather than every run of every automation.
   */
  selective: boolean;
  /** The keys are the event cursor's activity (activity order). */
  activity: boolean;
  /**
   * Walk ordinary chats down the event cursor's activity index, looking each
   * session up by key, as an unfiltered unfolded page does (and also under an
   * activity window, which `walkBound` checks on the cursor row). A join lets
   * the planner drive from sessions and sort the whole workspace instead.
   */
  activityFirst: boolean;
  /**
   * Plain column bounds `matching` already implies (a date window): the walks
   * apply them on their own, so an index skips rows they exclude before any
   * row-level check.
   */
  walkBound?: SQL | undefined;
  keys: readonly SessionListSortKey[];
  /** The keyset boundary, written against the unaliased `sessions`. */
  cursor: SQL | undefined;
  limit: number;
}): SQL {
  const source = scheduledRunFoldSource(input.activity);
  const order = input.keys.map((key) =>
    key.direction === "asc" ? asc(key.value) : desc(key.value),
  );
  const columns = sql.join(
    input.keys.map((key, index) => sql`${key.value} as ${sql.raw(`fold_key_${index}`)}`),
    sql`, `,
  );
  const keyNames = (alias: string) =>
    sql.raw(input.keys.map((_, index) => `${alias}.fold_key_${index}`).join(", "));
  const keyOrder = (alias: string) =>
    sql.raw(
      input.keys.map((key, index) => `${alias}.fold_key_${index} ${key.direction}`).join(", "),
    );
  // Every key of one sort runs the same way, so one row comparison orders them.
  const notAfter = input.keys[0]!.direction === "asc" ? sql.raw("<=") : sql.raw(">=");
  const cursor = input.cursor ?? sql`true`;
  // The last ordinary chat a full page could show; no bound on a short page.
  const withinPage = sql`coalesce((${sql.join(
    input.keys.map((key) => sql`${key.value}`),
    sql`, `,
  )}) ${notAfter} (select ${keyNames("fold_bound")} from fold_bound), true)`;
  // `= any(array(...))`: each id list is computed once and read by primary
  // key, never joined against an ordered scan of the whole workspace.
  return sql`${schema.sessions.id} = any(array(
    with fold_ordinary as materialized (
      select ${schema.sessions.id} as id, ${columns}
      from ${input.activity && input.activityFirst ? scheduledRunFoldActivityFirstSource() : source.from}
      where ${source.workspaceId} = ${input.workspaceId}::uuid
        and ${source.taskId} is null
        and ${input.walkBound ?? sql`true`}
        and ${input.matching}
        and ${cursor}
      order by ${sql.join(order, sql`, `)}
      limit ${input.limit}
    ), fold_bound as materialized (
      select ${keyNames("fold_ordinary")}
      from fold_ordinary
      order by ${keyOrder("fold_ordinary")}
      offset ${input.limit - 1}
      limit 1
    )
    select fold_page.id from (
      select fold_ordinary.id, ${keyNames("fold_ordinary")} from fold_ordinary
      union all
      (select ${schema.sessions.id} as id, ${columns}
        from ${source.from}
        where ${source.workspaceId} = ${input.workspaceId}::uuid
          and ${schema.sessions.id} = any(array(${
            input.selective
              ? scheduledRunMatchingHeads({ ...input, source, order, withinPage })
              : scheduledRunFoldHeads({ ...input, source, order, withinPage })
          }))
          and ${cursor}
        order by ${sql.join(order, sql`, `)}
        limit ${input.limit})
    ) fold_page
    order by ${keyOrder("fold_page")}
    limit ${input.limit}
  ))`;
}

/**
 * The same heads as {@link scheduledRunFoldHeads}, found from the matching
 * runs themselves: each automation's first matching run in `order`, kept when
 * `withinPage` admits it (runs are in page order, so an automation whose first
 * matching run lies beyond the page has none within it).
 * The `sessions` run check repeats the source's (the cursor copies it) so a
 * project page can find its runs on `sessions_channel_scheduled_task_idx`
 * instead of reading every chat in the project.
 */
function scheduledRunMatchingHeads(input: {
  workspaceId: string;
  source: ReturnType<typeof scheduledRunFoldSource>;
  matching: SQL;
  order: readonly SQL[];
  withinPage: SQL;
}): SQL {
  return sql`
    select distinct on (${input.source.taskId}) ${schema.sessions.id}
    from ${input.source.from}
    where ${input.source.workspaceId} = ${input.workspaceId}::uuid
      and ${input.source.taskId} is not null
      and ${sessionScheduledTaskIdSql} is not null
      and ${input.matching}
      and ${input.withinPage}
    order by ${input.source.taskId}, ${sql.join([...input.order], sql`, `)}`;
}

/**
 * Each automation's first run matching `matching` in `order` that `withinPage`
 * admits. A walk stops at the first run that matches or lies beyond the page,
 * and keeps it only when it is within the page (so it matched).
 */
function scheduledRunFoldHeads(input: {
  workspaceId: string;
  source: ReturnType<typeof scheduledRunFoldSource>;
  matching: SQL;
  walkBound?: SQL | undefined;
  order: readonly SQL[];
  withinPage: SQL;
}): SQL {
  return sql`
    with recursive fold_task(task_id) as (
      (select fold_first.scheduled_task_id
        from ${schema.sessions} fold_first
        where fold_first.workspace_id = ${input.workspaceId}::uuid
          and fold_first.scheduled_task_id is not null
        order by fold_first.scheduled_task_id
        limit 1)
      union all
      select (
        select fold_next.scheduled_task_id
        from ${schema.sessions} fold_next
        where fold_next.workspace_id = ${input.workspaceId}::uuid
          and fold_next.scheduled_task_id > fold_task.task_id
        order by fold_next.scheduled_task_id
        limit 1)
      from fold_task
      where fold_task.task_id is not null
    )
    select fold_head.id
    from fold_task
    cross join lateral (
      select ${schema.sessions.id} as id, ${input.withinPage} as within_page
      from ${input.source.from}
      where ${input.source.workspaceId} = ${input.workspaceId}::uuid
        and ${input.source.taskId} = fold_task.task_id
        and ${input.walkBound ?? sql`true`}
        and (not ${input.withinPage} or ${input.matching})
      order by ${sql.join([...input.order], sql`, `)}
      limit 1
    ) fold_head
    where fold_task.task_id is not null and fold_head.within_page`;
}

/**
 * Runs each folded automation row stands for, under the same row predicate as
 * its page, counted up to {@link SESSION_LIST_SCHEDULED_RUN_COUNT_LIMIT}.
 */
export async function scheduledRunCounts(
  tx: Database,
  input: {
    workspaceId: string;
    matching: SQL;
    taskIds: readonly string[];
    /**
     * The page's activity window as plain `session_event_cursors` conditions.
     * With one, runs are counted from the cursor's runs index (1929), which
     * checks it in the index, instead of looking up each run's activity.
     */
    activityWindow?: SQL | undefined;
  },
): Promise<Map<string, { count: number; truncated?: true }>> {
  const counts = new Map<string, { count: number; truncated?: true }>();
  if (input.taskIds.length === 0) return counts;
  const taskRuns = input.activityWindow
    ? sql`select 1
        from ${scheduledRunFoldActivityFirstSource()}
        where ${schema.sessionEventCursors.workspaceId} = ${input.workspaceId}::uuid
          and ${schema.sessionEventCursors.scheduledTaskId} = fold_task.task_id
          and ${input.activityWindow}
          and ${input.matching}`
    : sql`select 1
        from ${schema.sessions}
        where ${sessionScheduledTaskIdSql} = fold_task.task_id
          and ${input.matching}`;
  const rows = await tx.execute<{ task_id: string; runs: number }>(sql`
    select fold_task.task_id, (
      select count(*)::integer from (
        ${taskRuns}
        limit ${SESSION_LIST_SCHEDULED_RUN_COUNT_LIMIT + 1}
      ) counted
    ) as runs
    from unnest(${new Param([...new Set(input.taskIds)])}::text[]) as fold_task(task_id)`);
  for (const row of rows) {
    const runs = Number(row.runs);
    counts.set(
      row.task_id,
      runs > SESSION_LIST_SCHEDULED_RUN_COUNT_LIMIT
        ? { count: SESSION_LIST_SCHEDULED_RUN_COUNT_LIMIT, truncated: true }
        : // The row itself matched; a concurrent change cannot make it fewer.
          { count: Math.max(1, runs) },
    );
  }
  return counts;
}

/**
 * The agent-access predicate for one calling attempt (migration 0427). It
 * mirrors outgoing reach in the core seam: own tree, same canonical user, or
 * workspace. Target task scope never hides the conversation. This predicate
 * remains intersected with host scope and ordinary private-session visibility.
 */
export function sessionAgentAccessViewerFilter(viewer: SessionAgentAccessViewer): SQL {
  const ownTree = eq(schema.sessions.rootSessionId, viewer.callerRootSessionId);
  const sameUser = viewer.scopeSubjectId
    ? and(eq(schema.sessions.scopeSubjectId, viewer.scopeSubjectId))!
    : sql`false`;
  switch (viewer.agentAccess) {
    case "session":
      return ownTree;
    case "user":
      return or(ownTree, sameUser)!;
    case "workspace":
      return sql`true`;
  }
}

/**
 * Convert the embedding host's complete list scope into a workspace-bound SQL
 * predicate. Root scopes include every descendant through the durable parent
 * graph; exact ids never imply access to related sessions. `UNION` (rather than
 * `UNION ALL`) makes legacy cycles terminate without a caller-sized path array.
 */
export function sessionAuthorizationScopeFilter(scope: SessionAuthorizationListScope): SQL {
  const hostScope = sessionAuthorizationHostScopeFilter(scope);
  return scope.agentAccessViewer
    ? and(hostScope, sessionAgentAccessViewerFilter(scope.agentAccessViewer))!
    : hostScope;
}

/** A parentless root cannot be another granted root's descendant. */
function sessionAuthorizationRootScopeFilter(
  scope: SessionAuthorizationListScope,
  includeExact = true,
): SQL {
  let hostScope: SQL = sql`true`;
  if (scope.kind === "scoped") {
    if (
      scope.rootSessionIds.length > SESSION_AUTHORIZATION_LIST_SCOPE_MAX_IDS ||
      scope.sessionIds.length > SESSION_AUTHORIZATION_LIST_SCOPE_MAX_IDS
    ) {
      throw new RangeError(
        `Session authorization scope exceeds ${SESSION_AUTHORIZATION_LIST_SCOPE_MAX_IDS} ids per field`,
      );
    }
    const ids = [...new Set([...scope.rootSessionIds, ...(includeExact ? scope.sessionIds : [])])];
    hostScope = ids.length > 0 ? inArray(schema.sessions.id, ids) : sql`false`;
  }
  return scope.agentAccessViewer
    ? and(hostScope, sessionAgentAccessViewerFilter(scope.agentAccessViewer))!
    : hostScope;
}

function sessionAuthorizationHostScopeFilter(scope: SessionAuthorizationListScope): SQL {
  if (scope.kind === "all") return sql`true`;
  if (
    scope.rootSessionIds.length > SESSION_AUTHORIZATION_LIST_SCOPE_MAX_IDS ||
    scope.sessionIds.length > SESSION_AUTHORIZATION_LIST_SCOPE_MAX_IDS
  ) {
    throw new RangeError(
      `Session authorization scope exceeds ${SESSION_AUTHORIZATION_LIST_SCOPE_MAX_IDS} ids per field`,
    );
  }
  const rootIds = [...new Set(scope.rootSessionIds)];
  const sessionIds = [...new Set(scope.sessionIds)];
  if (rootIds.length === 0 && sessionIds.length === 0) return sql`false`;
  const exact = sessionIds.length > 0 ? inArray(schema.sessions.id, sessionIds) : sql`false`;
  const descendants =
    rootIds.length > 0
      ? sql`${schema.sessions.id} in (
          with recursive authorized_sessions(id) as (
            select root.id
            from ${schema.sessions} root
            where root.workspace_id = ${schema.sessions.workspaceId}
              and ${inArray(sql`root.id`, rootIds)}

            union

            select child.id
            from authorized_sessions parent
            join ${schema.sessions} child
              on child.workspace_id = ${schema.sessions.workspaceId}
             and child.parent_session_id = parent.id
          )
          select id from authorized_sessions
        )`
      : sql`false`;
  return or(exact, descendants)!;
}

export async function sessionIdsCoveredByAuthorizationRoots(
  db: Database,
  workspaceId: string,
  sessionIds: string[],
  scope: SessionAuthorizationListScope | undefined,
): Promise<Set<string>> {
  if (sessionIds.length === 0) return new Set();
  if (!scope) return new Set(sessionIds);
  if (scope.kind === "all" && !scope.agentAccessViewer) return new Set(sessionIds);
  if (scope.kind === "scoped" && scope.rootSessionIds.length === 0) return new Set();
  const rows = await db
    .select({ id: schema.sessions.id })
    .from(schema.sessions)
    .where(
      and(
        eq(schema.sessions.workspaceId, workspaceId),
        anyOf(schema.sessions.id, sessionIds),
        sessionAuthorizationScopeFilter(
          scope.kind === "all"
            ? scope
            : {
                kind: "scoped",
                rootSessionIds: scope.rootSessionIds,
                sessionIds: [],
                ...(scope.agentAccessViewer ? { agentAccessViewer: scope.agentAccessViewer } : {}),
              },
        ),
      ),
    );
  return new Set(rows.map((row) => row.id));
}

export function sessionParentFilter(parentSessionId: string | null | undefined): string {
  return parentSessionId === undefined
    ? "all"
    : parentSessionId === null
      ? "null"
      : parentSessionId;
}

/** The words of a chat title search; a long query keeps its first eight words. */
export function sessionSearchWords(search: string | undefined): string[] {
  return [...new Set((search ?? "").trim().split(/\s+/).filter(Boolean))].slice(0, 8);
}

function sessionSearchPattern(word: string): string {
  // Backslash is PostgreSQL LIKE's escape character. Escape it first so a
  // literal trailing backslash cannot consume the surrounding wildcard.
  return `%${word.replaceAll("\\", "\\\\").replaceAll("%", "\\%").replaceAll("_", "\\_")}%`;
}

export function sessionOpeningSearchCandidate(words: string[]): string | undefined {
  // Native pg_trgm needs a usable trigram to avoid a whole-index scan.
  // Prefer the word with the longest alphanumeric span; the live session
  // predicates still check every word, including short or punctuation terms.
  const candidates = words.flatMap((word) =>
    [...word.matchAll(/[A-Za-z0-9]{3,}/g)].map((run) => ({ word, length: run[0].length })),
  );
  return candidates.sort((a, b) => b.length - a.length)[0]?.word;
}

export async function sessionOpeningSearchInScope(
  tx: Database,
  workspaceId: string,
  candidate: string | undefined,
): Promise<SQL | undefined> {
  if (!candidate) return;
  const pattern = sessionSearchPattern(candidate);
  const [state] = await tx.execute<{ ready: boolean }>(sql`
    select case when exists (
      select from pg_catalog.pg_index
      where indexrelid = pg_catalog.to_regclass('session_opening_search_trgm_idx') and indisvalid
        and indrelid = pg_catalog.to_regclass('session_opening_search')
    ) then pg_catalog.set_config('opengeni.session_opening_search_pattern',
      ${pattern}, true) is not null
    else false end as ready`);
  if (!state?.ready) return;
  // Repeat the identical policy predicate with a bind parameter, so a custom
  // plan can estimate its selectivity. OFFSET 0 keeps that tenant-scoped
  // candidate scan independent of the outer session/activity join.
  return sql`${schema.sessions.id} in (
    select opening.session_id from session_opening_search opening
    where opening.workspace_id = ${workspaceId}::uuid
      and opening.document ilike ${pattern}
    offset 0
  )`;
}

export function sessionSearchFilter(search: string | undefined): string | null {
  const trimmed = search?.trim();
  return trimmed ? trimmed : null;
}
