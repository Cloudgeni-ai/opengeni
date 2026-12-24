import type { SessionListEntry } from "@opengeni/contracts";
import { type SQL, Param, and, eq, isNull, sql } from "drizzle-orm";
import * as schema from "../schema";
import { type Database, withWorkspaceSubjectRls } from "../database";
import { encodeActivityXid } from "../session-activity-xid";
import { listSessionEntriesForSubject, requireSessionListReadAuthorityInScope } from "./list";
import { encodeSessionListCursor, sessionListFilterIdentity } from "./list-cursors";
import {
  assertSessionAuthorizationScopeSize,
  scheduledRunFoldActivityFirstSource,
  sessionFilters,
  withoutPinnedSessions,
} from "./list-filters";
import {
  SESSION_LIST_SCHEDULED_RUN_COUNT_LIMIT,
  SESSION_PROJECT_PREVIEW_MAX_CHATS,
  SESSION_PROJECT_PREVIEW_MAX_PROJECTS,
} from "./list-options";
import type { ListSessionsForSubjectOptions } from "./personal-state";

export type SessionProjectPreview = {
  channelId: string;
  /** Newest first, as the project's own folded list returns them. */
  sessions: SessionListEntry[];
  /** Continues the project's own list (`channelId`, activity order) after the last chat. */
  nextCursor: string | null;
};

export type SessionProjectPreviews = {
  /** False: this database or caller has no preview read; list each project instead. */
  available: boolean;
  projects: SessionProjectPreview[];
};

export type SessionProjectPreviewOptions = Pick<
  ListSessionsForSubjectOptions,
  "subjectId" | "authorizationScope" | "personalWorkspaceOwnerException"
> & {
  channelIds: readonly string[];
  /** Chats per project. */
  limit: number;
};

type PreviewRow = {
  channel_id: string;
  id: string;
  task_id: string | null;
  sort_xid: string;
  sort_at: string;
  /** Read with the row for a caller limited to named chats. */
  runs?: number;
};

/**
 * The newest chats of several projects in one read: for each project, the
 * first rows its own list returns with `parentSessionId: null`,
 * `scheduledRuns: "group"` and `includePinned: false`.
 *
 * The first step only picks ids, from `session_event_cursors_project_list_idx`:
 * each project's chats in activity order, so its cost follows the chats shown
 * and the project's automations, not the project's size. The second step is
 * the ordinary list restricted to those ids, so every access rule and every
 * field of a row comes from the code each other list uses.
 */
export async function listSessionProjectPreviewsForSubject(
  db: Database,
  workspaceId: string,
  options: SessionProjectPreviewOptions,
): Promise<SessionProjectPreviews> {
  const { channelIds: requested, limit, ...authority } = options;
  const channelIds = [...new Set(requested)];
  if (channelIds.length > SESSION_PROJECT_PREVIEW_MAX_PROJECTS)
    throw new RangeError(
      `Project previews accept at most ${SESSION_PROJECT_PREVIEW_MAX_PROJECTS} projects`,
    );
  if (!Number.isInteger(limit) || limit < 1 || limit > SESSION_PROJECT_PREVIEW_MAX_CHATS)
    throw new RangeError(
      `Project previews return 1 to ${SESSION_PROJECT_PREVIEW_MAX_CHATS} chats per project`,
    );
  const input = { workspaceId, channelIds, limit, authority: withLowerCaseScope(authority) };
  let read = await readPreviews(db, input);
  // A chat moved or archived between the two steps leaves a gap, and the
  // cursor would step over the run that now stands for its automation.
  if (read && !read.complete) read = await readPreviews(db, input);
  return read ? { available: true, projects: read.projects } : { available: false, projects: [] };
}

async function readPreviews(
  db: Database,
  {
    workspaceId,
    channelIds,
    limit,
    authority,
  }: {
    workspaceId: string;
    channelIds: readonly string[];
    limit: number;
    authority: Omit<SessionProjectPreviewOptions, "channelIds" | "limit">;
  },
): Promise<{ complete: boolean; projects: SessionProjectPreview[] } | null> {
  const picked = await withWorkspaceSubjectRls(
    db,
    workspaceId,
    authority.subjectId,
    async (tx) => {
      await requireSessionListReadAuthorityInScope(tx, workspaceId, authority);
      // An agent also sees app chats of its own tree, which the index leaves out.
      if (authority.authorizationScope?.agentAccessViewer) return null;
      if (!(await projectListIndexReady(tx))) return null;
      if (channelIds.length === 0) return { rows: [], runs: new Map() };
      const scope = authority.authorizationScope;
      const scoped = scope?.kind === "scoped";
      if (scoped) assertSessionAuthorizationScopeSize(scope);
      const matching = and(
        eq(schema.sessions.workspaceId, workspaceId),
        ...sessionFilters({
          ...authority,
          // The scoped read starts from the scope's own ids. Repeating them as a
          // filter makes every probe carry the whole list.
          ...(scoped ? { authorizationScope: undefined } : {}),
          parentSessionId: null,
        }),
        withoutPinnedSessions(workspaceId, authority.subjectId),
      )!;
      const input = { workspaceId, channelIds, matching, rowsPerProject: limit + 1 };
      if (scoped) {
        // A chat without a parent is in scope only by its own id.
        const allowedIds = [...new Set([...scope.rootSessionIds, ...scope.sessionIds])];
        const rows = await tx.execute<PreviewRow>(scopedPreviewRows({ ...input, allowedIds }));
        return { rows: [...rows], runs: runCounts(rows) };
      }
      const rows = await tx.execute<PreviewRow>(previewRows(input));
      const shown = [...previewsByProject(rows, limit).values()].flatMap((page) => page.rows);
      return {
        rows: [...rows],
        runs: await previewRunCounts(tx, { workspaceId, matching, rows: shown }),
      };
    },
    { isolationLevel: "read committed", planFamily: "session-list" },
  );
  if (!picked) return null;
  const pages = previewsByProject(picked.rows, limit);
  const sessionIds = [...pages.values()].flatMap((page) => page.rows.map((row) => row.id));
  const entries = new Map<string, SessionListEntry>();
  if (sessionIds.length > 0) {
    const page = await listSessionEntriesForSubject(db, workspaceId, {
      ...authority,
      ...scopeOf(authority, sessionIds),
      parentSessionId: null,
      includePinned: false,
      sessionIds,
      limit: sessionIds.length,
    });
    for (const entry of page.sessions) entries.set(entry.id, entry);
  }
  return {
    complete: [...pages].every(([channelId, page]) =>
      page.rows.every((row) => entries.get(row.id)?.channelId === channelId),
    ),
    projects: channelIds.map((channelId) => {
      const page = pages.get(channelId);
      const last = page?.rows.at(-1);
      return {
        channelId,
        sessions: (page?.rows ?? []).flatMap((row) => {
          const entry = entries.get(row.id);
          // Moved, archived or hidden since the ids were read.
          if (entry?.channelId !== channelId) return [];
          const runs = row.task_id ? picked.runs.get(runKey(channelId, row.task_id)) : undefined;
          return [
            {
              ...entry,
              scheduledTaskId: row.task_id,
              ...(runs ? { scheduledRuns: runs } : {}),
            },
          ];
        }),
        nextCursor:
          page?.hasMore && last
            ? encodeSessionListCursor({
                kind: "keyset",
                sortBy: "updatedAt",
                snapshotRevision: encodeActivityXid("0"),
                sortXid: last.sort_xid,
                sortAt: last.sort_at,
                id: last.id,
                parentSessionFilter: "null",
                search: null,
                archiveMode: "active",
                filter: sessionListFilterIdentity({ channelId }),
              })
            : null,
      };
    }),
  };
}

/** A host may send its scope's ids in upper case. Here they are also compared as text. */
function withLowerCaseScope<T extends Pick<SessionProjectPreviewOptions, "authorizationScope">>(
  authority: T,
): T {
  const scope = authority.authorizationScope;
  if (scope?.kind !== "scoped") return authority;
  return {
    ...authority,
    authorizationScope: {
      ...scope,
      rootSessionIds: scope.rootSessionIds.map((id) => id.toLowerCase()),
      sessionIds: scope.sessionIds.map((id) => id.toLowerCase()),
    },
  };
}

/**
 * A caller's scope cut down to these root chats, which decides the same for
 * each of them. With the full scope next to their ids the planner expects a
 * page of the workspace to hold them and walks all its chats.
 */
function scopeOf(
  { authorizationScope: scope }: Pick<SessionProjectPreviewOptions, "authorizationScope">,
  sessionIds: readonly string[],
): Pick<SessionProjectPreviewOptions, "authorizationScope"> {
  if (scope?.kind !== "scoped") return {};
  const wanted = new Set(sessionIds);
  return {
    authorizationScope: {
      ...scope,
      rootSessionIds: scope.rootSessionIds.filter((id) => wanted.has(id)),
      sessionIds: scope.sessionIds.filter((id) => wanted.has(id)),
    },
  };
}

/** The index is built last, after every chat has its key, so a valid one means all is there. */
async function projectListIndexReady(tx: Database): Promise<boolean> {
  const [state] = await tx.execute<{ ready: boolean }>(sql`
    select exists (
      select from pg_catalog.pg_index
      where indexrelid = pg_catalog.to_regclass('session_event_cursors_project_list_idx')
        and indrelid = pg_catalog.to_regclass('session_event_cursors') and indisvalid
    ) as ready`);
  return state?.ready === true;
}

function previewsByProject(
  rows: readonly PreviewRow[],
  limit: number,
): Map<string, { rows: PreviewRow[]; hasMore: boolean }> {
  const pages = new Map<string, { rows: PreviewRow[]; hasMore: boolean }>();
  for (const row of rows) {
    const page = pages.get(row.channel_id) ?? { rows: [], hasMore: false };
    if (page.rows.length < limit) page.rows.push(row);
    else page.hasMore = true;
    pages.set(row.channel_id, page);
  }
  return pages;
}

const runKey = (channelId: string, taskId: string) => `${channelId}:${taskId}`;

const cursors = schema.sessionEventCursors;
const previewColumns = sql`${schema.sessions.id} as id, ${cursors.scheduledTaskId} as task_id,
  ${cursors.activityXid} as activity_xid, ${cursors.activityAt} as activity_at`;
const newestFirst = sql`${cursors.activityXid} desc, ${cursors.activityAt} desc, ${cursors.sessionId} desc`;
const outputColumns = sql.raw(`page.channel_id, page.id, page.task_id,
  page.activity_xid::text as sort_xid,
  to_char(page.activity_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as sort_at`);
const outputOrder = sql.raw(
  "page.channel_id, page.activity_xid desc, page.activity_at desc, page.id desc",
);

/**
 * The index keys whose chats the caller may see: the project's shared chats,
 * and per project the "Only me" chats of the identities row security accepts
 * for this caller. Another person's private chats have another key, so a walk
 * never steps over them. Keys only narrow the walk; row security and
 * `matching` decide on every session row.
 */
function previewKeys(channelIds: readonly string[]): SQL {
  return sql`preview_key as materialized (
    select wanted.id as channel_id, wanted.id::text || own.suffix as list_key
    from unnest(${new Param([...channelIds])}::uuid[]) as wanted(id)
    cross join (
      select '' as suffix
      union all
      select ':' || visible.actor
      from unnest((select session_private_actor_visible_keys())::text[]) as visible(actor)
    ) own
  )`;
}

function previewRows(input: {
  workspaceId: string;
  channelIds: readonly string[];
  matching: SQL;
  rowsPerProject: number;
}): SQL {
  // A small constant, so one shared plan sees the limit it has to serve.
  const rowsPerProject = sql.raw(String(input.rowsPerProject));
  const inKey = sql`${cursors.workspaceId} = ${input.workspaceId}::uuid
    and ${cursors.projectListKey} = preview_key.list_key
    and ${eq(schema.sessions.channelId, sql`preview_key.channel_id`)}
    and ${input.matching}`;
  // The next automation with a run under this key, one index probe each.
  const nextTask = (key: string, after: SQL) => sql`(
    select next_run.scheduled_task_id from ${cursors} next_run
    where next_run.workspace_id = ${input.workspaceId}::uuid
      and next_run.project_list_key = ${sql.raw(key)}.list_key
      and ${after}
    order by next_run.scheduled_task_id
    limit 1)`;
  return sql`
    with recursive ${previewKeys(input.channelIds)},
    preview_task(channel_id, list_key, task_id) as (
      select preview_key.channel_id, preview_key.list_key,
        ${nextTask("preview_key", sql`next_run.scheduled_task_id is not null`)}
      from preview_key
      union all
      select preview_task.channel_id, preview_task.list_key,
        ${nextTask("preview_task", sql`next_run.scheduled_task_id > preview_task.task_id`)}
      from preview_task
      where preview_task.task_id is not null
    ),
    candidate as materialized (
      select preview_key.channel_id, chat.*
      from preview_key
      cross join lateral (
        select ${previewColumns}
        from ${scheduledRunFoldActivityFirstSource()}
        where ${inKey} and ${isNull(cursors.scheduledTaskId)}
        -- Always null here. Naming it matches the index order, which "is null" alone does not.
        order by ${cursors.scheduledTaskId}, ${newestFirst}
        limit ${rowsPerProject}
      ) chat
      union all
      (select distinct on (preview_key.channel_id, run.task_id) preview_key.channel_id, run.*
      from preview_task as preview_key
      cross join lateral (
        select ${previewColumns}
        from ${scheduledRunFoldActivityFirstSource()}
        where ${inKey} and ${eq(cursors.scheduledTaskId, sql`preview_key.task_id`)}
        order by ${newestFirst}
        limit 1
      ) run
      where preview_key.task_id is not null
      order by preview_key.channel_id, run.task_id,
        run.activity_xid desc, run.activity_at desc, run.id desc)
    )
    select ${outputColumns}
    from (
      select candidate.*, row_number() over (partition by candidate.channel_id
        order by candidate.activity_xid desc, candidate.activity_at desc, candidate.id desc) as place
      from candidate
    ) page
    where page.place <= ${rowsPerProject}
    order by ${outputOrder}`;
}

/**
 * A caller limited to named chats sees few of a project's: read those chats
 * by key once for all projects, instead of walking past everyone else's. The
 * named ids are the caller's scope and drive the read, one probe each; row
 * security and `matching`, which holds every other rule, decide on each. All
 * the runs the caller may see are among them, so they are counted here too.
 */
function scopedPreviewRows(input: {
  workspaceId: string;
  channelIds: readonly string[];
  matching: SQL;
  rowsPerProject: number;
  allowedIds: readonly string[];
}): SQL {
  return sql`
    with visible as materialized (
      select chat.*
      from unnest(${new Param([...input.allowedIds])}::uuid[]) as allowed(id)
      cross join lateral (
        select ${schema.sessions.channelId} as channel_id, ${previewColumns}
        from ${schema.sessions} inner join ${cursors}
          on ${cursors.workspaceId} = ${schema.sessions.workspaceId}
          and ${cursors.sessionId} = ${schema.sessions.id}
        where ${eq(schema.sessions.id, sql`allowed.id`)}
          and ${schema.sessions.channelId} = any(${new Param([...input.channelIds])}::uuid[])
          and ${input.matching}
        limit 1
      ) chat
    )
    select ${outputColumns}, page.runs
    from (
      select head.*, row_number() over (partition by head.channel_id
        order by head.activity_xid desc, head.activity_at desc, head.id desc) as place
      from (
        select distinct on (visible.channel_id, coalesce(visible.task_id, visible.id::text)) visible.*,
          count(*) over (partition by visible.channel_id, visible.task_id)::integer as runs
        from visible
        order by visible.channel_id, coalesce(visible.task_id, visible.id::text),
          visible.activity_xid desc, visible.activity_at desc, visible.id desc
      ) head
    ) page
    where page.place <= ${sql.raw(String(input.rowsPerProject))}
    order by ${outputOrder}`;
}

/** Runs each automation row stands for within its project, as a folded list counts them. */
async function previewRunCounts(
  tx: Database,
  input: { workspaceId: string; matching: SQL; rows: readonly PreviewRow[] },
): Promise<RunCounts> {
  const rows = input.rows.filter((row) => row.task_id !== null);
  if (rows.length === 0) return new Map();
  const upTo = sql.raw(String(SESSION_LIST_SCHEDULED_RUN_COUNT_LIMIT + 1));
  const counted = await tx.execute<{ channel_id: string; task_id: string; runs: number }>(sql`
    with ${previewKeys([...new Set(rows.map((row) => row.channel_id))])}
    select shown.channel_id, shown.task_id, (
      select count(*)::integer from (
        select 1 from preview_key cross join lateral (
          select 1 from ${scheduledRunFoldActivityFirstSource()}
          where ${cursors.workspaceId} = ${input.workspaceId}::uuid
            and ${cursors.projectListKey} = preview_key.list_key
            and ${eq(cursors.scheduledTaskId, sql`shown.task_id`)}
            and ${eq(schema.sessions.channelId, sql`shown.channel_id`)}
            and ${input.matching}
          limit ${upTo}
        ) run
        where preview_key.channel_id = shown.channel_id
        limit ${upTo}
      ) counted
    ) as runs
    from unnest(${new Param(rows.map((row) => row.channel_id))}::uuid[],
      ${new Param(rows.map((row) => row.task_id))}::text[]) as shown(channel_id, task_id)`);
  return runCounts(counted);
}

type RunCounts = Map<string, { count: number; truncated?: true }>;

function runCounts(
  rows: Iterable<{ channel_id: string; task_id: string | null; runs?: number }>,
): RunCounts {
  const limit = SESSION_LIST_SCHEDULED_RUN_COUNT_LIMIT;
  const counts: RunCounts = new Map();
  for (const row of rows) {
    if (row.task_id === null) continue;
    const found = Number(row.runs);
    counts.set(
      runKey(row.channel_id, row.task_id),
      found > limit ? { count: limit, truncated: true } : { count: Math.max(1, found) },
    );
  }
  return counts;
}
