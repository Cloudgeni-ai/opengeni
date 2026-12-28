import {
  SESSION_EVENT_APP_ACTION_CALL_LEAF,
  SESSION_EVENT_APP_ACTION_ID_SPACE,
  SESSION_EVENT_BOOKKEEPING_STEP_TYPES,
  SESSION_EVENT_CONTENT_STEP_TYPES,
  SESSION_EVENT_ENVELOPE_MAX_BYTES,
  SESSION_EVENT_PRESENTED_APP_ACTION_NAMES,
  SESSION_EVENT_PRESENTED_TOOL_LEAVES,
  type SessionEvent,
  type SessionEventPayloadMode,
  type SessionEventReadDirection,
  type SessionEventSemanticClass,
  type SessionEventType,
  resolveSessionEventTypeFilters,
} from "@opengeni/contracts";
import {
  type SQL,
  and,
  asc,
  desc,
  eq,
  gt,
  inArray,
  isNull,
  lt,
  notInArray,
  or,
  sql,
} from "drizzle-orm";
import * as schema from "../schema";
import { noteWholeToolCalls, requireWholePayloads } from "./stored-payload";
import { type Database, rawRows, withWorkspaceRls } from "../database";
import { excludeUnclaimedHumanPromptEventFilter } from "../session-prompt-visibility";
import {
  POSTGRES_INT_MAX,
  SESSION_EVENT_DB_BATCH_SIZE,
  SESSION_EVENT_DB_PAGE_MAX_BYTES,
  SESSION_EVENT_INTERACTIVE_PAGE_MAX,
  type SessionEventProjectionMetadataRow,
  type SessionEventProjectionRow,
  excludeStreamedAssistantMessageEventFilter,
  isToolOutputPreviewEvent,
  sessionEventProjectionSelect,
  sessionEventTransferBytes,
} from "./event-projection";
import { mapProjectedEvent, utf8JsonBytes } from "./event-rows";

export type ListSessionEventsOptions = {
  after?: number;
  before?: number;
  limit?: number;
  direction?: SessionEventReadDirection;
  includeTypes?: readonly SessionEventType[];
  excludeTypes?: readonly SessionEventType[];
  includeClasses?: readonly SessionEventSemanticClass[];
  excludeClasses?: readonly SessionEventSemanticClass[];
  defaultExcludeTypes?: readonly SessionEventType[];
  /**
   * Agent-monitoring conversation boundary: omit a human/API `user.message`
   * whose accepted turn was never claimed (`session_turns.started_at IS NULL`),
   * whether it is still queued or reached a terminal state before any claim.
   * The row appears at its own sequence once the turn is claimed. Forensic,
   * SSE, and REST readers leave this unset so the retained event log stays
   * exact.
   */
  excludeUnclaimedHumanPrompts?: boolean;
  /**
   * Omit per-message assistant completions (they carry a provider `messageId`
   * or a `phase`). The settling `turn.completed` carries the answer, so a
   * reader of settled changes excludes them in SQL: a long run of progress
   * notes can then neither wake it nor fill its page ahead of the outcome.
   */
  excludeStreamedAssistantMessages?: boolean;
  payloadMode?: SessionEventPayloadMode;
  /**
   * Keep `agent.toolCall.created` rows of presented calls (see
   * isPresentedSessionToolCall) even when that type is excluded, so a
   * conversation-first reader still sees images, published files, Skill
   * changes and payment pages without loading every step. Excluded rows without a turn (PTY and
   * background command output) stay excluded: the sandbox dock reads them
   * itself. No effect unless `agent.toolCall.created` is excluded.
   */
  retainPresentedToolCalls?: boolean;
  /**
   * Full-mode step reads: return each `agent.toolCall.output` payload larger
   * than SESSION_EVENT_TOOL_OUTPUT_PREVIEW_MIN_BYTES as a bounded preview
   * (long strings keep their head and tail around an explicit omission
   * marker) carrying an `outputPreview` fact. Readers load one row's exact
   * payload with an ordinary full read when they need it. No effect in other
   * payload modes.
   */
  toolOutputPreview?: boolean;
  /**
   * Internal exclusive-latest selector. Eligible legacy rows with a null
   * association remain visible, while late-rejected and duplicate callbacks do
   * not compete with current truth. Durable session sequence is authoritative
   * across distinct turns; turn generation is metadata only here. Callers must
   * pair this with a single semantic class and limit 1.
   */
  authoritativeLatest?: boolean;
};

/**
 * LIKE patterns equal to isPresentedSessionToolName: each leaf alone, or after
 * `__`. One LIKE ANY evaluates the name once per row and costs a fraction of
 * the equivalent regex, which dominated long scans even on a short column.
 */
const PRESENTED_TOOL_NAME_PATTERNS = SESSION_EVENT_PRESENTED_TOOL_LEAVES.flatMap((leaf) => {
  const literal = leaf.replace(/[\\%_]/g, "\\$&");
  return [literal, `%\\_\\_${literal}`];
});

/** The same LIKE patterns for the app action call tool. */
const APP_ACTION_CALL_NAME_PATTERNS = [SESSION_EVENT_APP_ACTION_CALL_LEAF].flatMap((leaf) => {
  const literal = leaf.replace(/[\\%_]/g, "\\$&");
  return [literal, `%\\_\\_${literal}`];
});

/** Whether opening a chat may read this tool's calls whole: every presented name, and app actions. */
export const presentedToolName = (name: SQL): SQL =>
  sql`(${name} like any (array[${sql.join(
    [...PRESENTED_TOOL_NAME_PATTERNS, ...APP_ACTION_CALL_NAME_PATTERNS].map(
      (pattern) => sql`${pattern}::text`,
    ),
    sql`, `,
  )}]))`;

/**
 * The SQL pieces that classify a presented `agent.toolCall.created` row, as
 * isPresentedSessionToolCall does: its name matches `namePatterns`, or it
 * matches `appActionPatterns` and `actionIdPresented` holds.
 */
function presentedToolCallSql(): {
  namePatterns: SQL;
  appActionPatterns: SQL;
  actionIdPresented: SQL;
} {
  const patterns = sql.join(
    PRESENTED_TOOL_NAME_PATTERNS.map((pattern) => sql`${pattern}::text`),
    sql`, `,
  );
  const appActionPatterns = sql.join(
    APP_ACTION_CALL_NAME_PATTERNS.map((pattern) => sql`${pattern}::text`),
    sql`, `,
  );
  // An app action call's arguments are an object or its JSON text; only their
  // top-level "id" counts, trimmed and matched exactly as presentedAppActionId does.
  // Text is read as json (not jsonb) and skipped if it escapes a NUL, which
  // Postgres can't turn into text: no stored call can make this query fail.
  const payload = schema.sessionEvents.payload;
  const actionId = sql`btrim(case jsonb_typeof(${payload} -> 'arguments')
    when 'object' then ${payload} -> 'arguments' ->> 'id'
    when 'string' then case
      when (${payload} ->> 'arguments') is json object
        and strpos(${payload} ->> 'arguments', ${"\\u0000"}::text) = 0
      then (${payload} ->> 'arguments')::json ->> 'id' end
  end, ${SESSION_EVENT_APP_ACTION_ID_SPACE}::text)`;
  const presentedActions = sql.join(
    SESSION_EVENT_PRESENTED_APP_ACTION_NAMES.map((name) => sql`${name}::text`),
    sql`, `,
  );
  return {
    namePatterns: patterns,
    appActionPatterns,
    actionIdPresented: sql`${actionId} = any (array[${presentedActions}])`,
  };
}

function sessionEventExcludeTypesFilter(
  excludeTypes: readonly SessionEventType[],
  options: Pick<ListSessionEventsOptions, "retainPresentedToolCalls">,
): SQL {
  const excluded = notInArray(schema.sessionEvents.type, [...excludeTypes]);
  if (!options.retainPresentedToolCalls || !excludeTypes.includes("agent.toolCall.created")) {
    return excluded;
  }
  // The name check reads only created rows (never tool outputs) and uses the
  // trigger-filled tool_name column (migration 0889), so it never detoasts a
  // call's arguments. Rows written before 0889 keep a NULL column; only they
  // fall back to the payload name, which classifies them exactly as before.
  const presented = presentedToolCallSql();
  const toolName = sql`coalesce(${schema.sessionEvents.toolName}, ${schema.sessionEvents.payload} ->> 'name')`;
  return or(
    excluded,
    and(
      eq(schema.sessionEvents.type, "agent.toolCall.created"),
      or(
        sql`${toolName} like any (array[${presented.namePatterns}])`,
        // Payment pages: only app action calls (whose payload is their short
        // arguments) are read past the name, for the action id.
        and(
          sql`${toolName} like any (array[${presented.appActionPatterns}])`,
          presented.actionIdPresented,
        ),
      ),
    ),
  )!;
}

/**
 * The step types session_events_conversation_page_v2_idx leaves out (migration
 * 1947), equal to SESSION_EVENT_STEP_TYPES when it was built. The index
 * predicate spells these literals and so does the query that uses it:
 * PostgreSQL proves a partial index only from literals, never from the bind
 * parameters of a generic plan. Both compare `type` under COLLATE "C", so a
 * read of one specific type never proves the predicate and keeps its type
 * index.
 */
export const SESSION_EVENT_CONVERSATION_PAGE_INDEX_EXCLUDED_TYPES = [
  "agent.toolCall.created",
  "agent.toolCall.output",
  "agent.reasoning.delta",
  "sandbox.command.output.delta",
  "terminal.pty.output.delta",
  "agent.model.request",
  "agent.model.usage",
] as const satisfies readonly SessionEventType[];

const CONVERSATION_PAGE_INDEX_EXCLUDED_TYPE_LITERALS = sql.raw(
  SESSION_EVENT_CONVERSATION_PAGE_INDEX_EXCLUDED_TYPES.map((type) => `'${type}'`).join(", "),
);

/**
 * Whether a page read is conversation-first: it keeps presented tool calls,
 * excludes `agent.toolCall.created`, and selects no positive type. Such a
 * read plans its candidates with conversationCandidateRows.
 */
function isConversationCandidateRead(
  typeFilters: {
    includeTypes: readonly SessionEventType[];
    excludeTypes: readonly SessionEventType[];
  },
  options: Pick<ListSessionEventsOptions, "retainPresentedToolCalls" | "authoritativeLatest">,
): boolean {
  return (
    options.retainPresentedToolCalls === true &&
    options.authoritativeLatest !== true &&
    typeFilters.includeTypes.length === 0 &&
    typeFilters.excludeTypes.includes("agent.toolCall.created")
  );
}

/**
 * The ids and sequences of the first `limit` rows of a conversation-first
 * read, in page order: exactly the rows `scope` and
 * sessionEventExcludeTypesFilter keep, found by scans that only visit rows
 * the page can return. One scan of (workspace_id, session_id, sequence) had
 * to fetch the heap row of every skipped step to read its type and apply
 * row-level security, so a page late in a long agent run cost the tool
 * calls it skipped, not the rows it returned. Instead, each branch below is
 * an ordered, limited index scan, and the outer query merges them:
 *
 * - conversation rows from session_events_conversation_page_v2_idx, which holds
 *   no step rows, and each step type the reader still wants, by type;
 * - presented calls by name: the session's distinct tool names are walked in
 *   session_events_tool_name_page_idx (one probe each, a handful per session)
 *   and only the presented ones are scanned for this page's rows;
 * - calls whose name is not in that index (NULL before migration 0889, or
 *   over 2048 bytes) from their fallback index, classified on the payload as
 *   sessionEventExcludeTypesFilter does.
 *
 * Every branch keeps the scope, cursor and row-level security filters. The
 * type, name and byte predicates are literals so a generic plan can still
 * use each partial index, and the name and cursor comparisons are leakproof
 * so row-level security leaves them as index conditions.
 */
function conversationCandidateRows(input: {
  workspaceId: string;
  sessionId: string;
  scope: readonly SQL[];
  excludeTypes: readonly SessionEventType[];
  descending: boolean;
  limit: number;
}): SQL {
  const event = schema.sessionEvents;
  const order = input.descending ? sql`desc` : sql`asc`;
  const scope = and(...input.scope)!;
  const limit = sql`${input.limit}::int`;
  const branch = (where: SQL) =>
    sql`(select ${event.id} as id, ${event.sequence} as sequence from ${event}
      where ${scope} and ${where} order by ${event.sequence} ${order} limit ${limit})`;
  const branches: SQL[] = [
    branch(
      sql`(${event.type} collate "C") not in (${CONVERSATION_PAGE_INDEX_EXCLUDED_TYPE_LITERALS})
        and ${notInArray(event.type, [...input.excludeTypes])}`,
    ),
  ];
  for (const type of SESSION_EVENT_CONVERSATION_PAGE_INDEX_EXCLUDED_TYPES) {
    if (input.excludeTypes.includes(type)) continue;
    branches.push(branch(sql`${event.type} = ${sql.raw(`'${type}'`)}`));
  }
  const indexedName = sql`${event.type} = 'agent.toolCall.created'
    and ${event.toolName} is not null and octet_length(${event.toolName}) <= 2048`;
  const presented = presentedToolCallSql();
  const callsNamed = (names: SQL, extra: SQL) =>
    sql`(select named.id, named.sequence from ${names} as wanted cross join lateral (
      select ${event.id} as id, ${event.sequence} as sequence from ${event}
      where ${scope} and ${indexedName} and ${event.toolName} = wanted.tool_name and ${extra}
      order by ${event.sequence} ${order} limit ${limit}
    ) as named)`;
  branches.push(
    callsNamed(sql`conversation_presented_names`, sql`true`),
    callsNamed(sql`conversation_app_action_names`, presented.actionIdPresented),
    branch(
      sql`${event.type} = 'agent.toolCall.created'
        and (${event.toolName} is null or octet_length(${event.toolName}) > 2048)
        and ${sessionEventExcludeTypesFilter(["agent.toolCall.created"], { retainPresentedToolCalls: true })}`,
    ),
  );
  const session = sql`${event.workspaceId} = ${input.workspaceId}
    and ${event.sessionId} = ${input.sessionId} and ${indexedName}`;
  return sql`with recursive conversation_tool_names(tool_name) as (
      (select ${event.toolName} from ${event} where ${session}
        order by ${event.toolName} limit 1)
      union all
      select (select ${event.toolName} from ${event}
          where ${session} and ${event.toolName} > conversation_tool_names.tool_name
          order by ${event.toolName} limit 1)
        from conversation_tool_names where conversation_tool_names.tool_name is not null
    ),
    conversation_presented_names as materialized (
      select tool_name from conversation_tool_names
      where tool_name like any (array[${presented.namePatterns}])
    ),
    conversation_app_action_names as materialized (
      select tool_name from conversation_tool_names
      where tool_name like any (array[${presented.appActionPatterns}])
        and not tool_name like any (array[${presented.namePatterns}])
    )
    select id, sequence from (${sql.join(branches, sql` union all `)}) as conversation_candidates
    order by sequence ${order} limit ${limit}`;
}

/**
 * The ids and sequences of the first `limit` rows of a read that names its
 * event types, in page order. One scan of (workspace_id, session_id, sequence)
 * reads every event between two rows of a rare type, so a page of a long chat
 * cost the chat's length. Each wanted type is instead an ordered, limited scan
 * of (workspace_id, session_id, type, sequence), and the outer query merges
 * them: at most `limit` rows per type are read. The type list is one array
 * parameter, so the statement text does not grow with it.
 */
export function typedCandidateRows(input: {
  scope: readonly SQL[];
  includeTypes: readonly SessionEventType[];
  descending: boolean;
  limit: number;
}): SQL {
  const event = schema.sessionEvents;
  const order = input.descending ? sql`desc` : sql`asc`;
  const limit = sql`${input.limit}::int`;
  return sql`select typed.id, typed.sequence
    from unnest(${`{${input.includeTypes.join(",")}}`}::text[]) as wanted(type)
    cross join lateral (
      select ${event.id} as id, ${event.sequence} as sequence from ${event}
      where ${and(...input.scope)} and ${event.type} = wanted.type
      order by ${event.sequence} ${order} limit ${limit}
    ) as typed
    order by typed.sequence ${order} limit ${limit}`;
}

export type ListSessionEventPageOptions = ListSessionEventsOptions & {
  /** UTF-8 JSON-array page target; one oversized full event is returned alone. */
  maxBytes?: number;
  /** Internal SQL fetch size. Batches never escape the surrounding RLS transaction. */
  batchSize?: number;
};

export type SessionEventPage = {
  events: SessionEvent[];
  hasMore: boolean;
  bytes: number;
  /** True only when every full-mode event is the exact retained database row. */
  fullPayloadsExact: boolean;
  direction: SessionEventReadDirection;
  coveredSequence: { first: number; last: number } | null;
  nextAfter: number | null;
  nextBefore: number | null;
  truncatedBy: "count" | "bytes" | null;
};

/**
 * The last sequence a reader positioned after `after` may treat as covered
 * because storage intentionally holds nothing there (an archived session's
 * purged telemetry, for example). Sequences are allocated under the session
 * row lock, so a committed later event or `last_sequence` proves every lower
 * sequence already committed or was removed. One statement reads both in one
 * snapshot: the next stored sequence minus one, or `last_sequence` when
 * nothing is stored after `after`. Never less than `after`.
 */
export async function readSessionEventStorageGapEnd(
  db: Database,
  workspaceId: string,
  sessionId: string,
  after: number,
): Promise<number> {
  return await withWorkspaceRls(db, workspaceId, async (scopedDb) => {
    const [row] = await rawRows<{ next: number | null; last: number | null }>(
      scopedDb,
      sql`select
          (select min(e.sequence) from session_events e
            where e.workspace_id = ${workspaceId}::uuid
              and e.session_id = ${sessionId}::uuid
              and e.sequence > ${after}) as next,
          (select c.last_sequence from session_event_cursors c
            where c.workspace_id = ${workspaceId}::uuid and c.session_id = ${sessionId}::uuid) as last`,
    );
    const next = row?.next === null || row?.next === undefined ? null : Number(row.next);
    const last = row?.last === null || row?.last === undefined ? after : Number(row.last);
    return Math.max(after, next === null ? last : next - 1);
  });
}

/**
 * As readSessionEventStorageGapEnd, for many gaps in one read: how far past
 * each `after` storage holds nothing, at most up to the event at `before`. A
 * gap that no stored event follows stays as it is, so nobody resumes past the
 * newest event.
 */
export async function readSessionEventStorageGapEnds(
  db: Database,
  workspaceId: string,
  sessionId: string,
  gaps: readonly { after: number; before: number }[],
): Promise<Map<number, number>> {
  if (gaps.length === 0) return new Map();
  const list = (side: "after" | "before") =>
    `{${gaps.map((gap) => Math.min(POSTGRES_INT_MAX, Math.floor(gap[side]))).join(",")}}`;
  return await withWorkspaceRls(db, workspaceId, async (scopedDb) => {
    const rows = await rawRows<{ after: number; through: number }>(
      scopedDb,
      sql`select gap.after, least(next.sequence, gap.before) - 1 as through
        from unnest(${list("after")}::int[], ${list("before")}::int[]) as gap(after, before)
        cross join lateral (
          select min(e.sequence) as sequence from session_events e
          where e.workspace_id = ${workspaceId}::uuid
            and e.session_id = ${sessionId}::uuid
            and e.sequence > gap.after
        ) next
        where least(next.sequence, gap.before) - 1 > gap.after and next.sequence is not null`,
    );
    return new Map(rows.map((row) => [Number(row.after), Number(row.through)]));
  });
}

/**
 * Read one direction-aware session-event page. Full mode selects the canonical
 * row exactly, allowing one oversized event alone so its cursor can progress.
 * The byte budget bounds page selection, never retained payloads. Summary/none modes derive
 * bounded monitoring projections in SQL without rewriting the retained source.
 * `bytes` is the exact UTF-8 size of `JSON.stringify(events)`; `hasMore` is true
 * whenever count or byte selection stopped before the durable range ended.
 */
export async function listSessionEventPage(
  db: Database,
  workspaceId: string,
  sessionId: string,
  options: ListSessionEventPageOptions = {},
): Promise<SessionEventPage> {
  const after = normalizeEventSequence(options.after, 0);
  const requestedLimit = Math.max(1, normalizeEventLimit(options.limit, 500));
  const hasBefore = options.before !== undefined && Number.isFinite(options.before);
  const before = hasBefore ? Math.floor(options.before as number) : undefined;
  const direction = options.direction ?? (hasBefore ? "before" : "after");
  const payloadMode = options.payloadMode ?? "full";
  const toolOutputPreview = payloadMode === "full" && options.toolOutputPreview === true;
  const transferBytesSql = sessionEventTransferBytes(toolOutputPreview);
  const typeFilters = resolveSessionEventTypeFilters({
    includeTypes: options.includeTypes,
    excludeTypes: options.excludeTypes,
    includeClasses: options.includeClasses,
    excludeClasses: options.excludeClasses,
    defaultExcludeTypes: options.defaultExcludeTypes,
  });
  const maxBytes = Math.max(
    SESSION_EVENT_ENVELOPE_MAX_BYTES + 2,
    normalizeEventLimit(options.maxBytes, SESSION_EVENT_DB_PAGE_MAX_BYTES),
  );
  // Interactive browser pages intentionally stop at 255 rows. Carry their
  // one-row continuation lookahead in the same indexed query so latency is not
  // multiplied by transaction-pool or cross-region round trips. Larger reads
  // use bounded 256-row batches; full-mode metadata planning below preserves
  // the page's byte budget before any canonical payload is transferred.
  const defaultBatchSize =
    requestedLimit <= SESSION_EVENT_INTERACTIVE_PAGE_MAX
      ? requestedLimit + 1
      : SESSION_EVENT_DB_BATCH_SIZE;
  const batchSize = Math.max(
    1,
    Math.min(256, normalizeEventLimit(options.batchSize, defaultBatchSize)),
  );

  const conversationRead = isConversationCandidateRead(typeFilters, options);
  // An explicit exclusion already left the included types, so naming the types
  // is the whole type filter.
  const typedRead = typeFilters.includeTypes.length > 0;

  return await withWorkspaceRls(db, workspaceId, async (scopedDb) => {
    const events: SessionEvent[] = [];
    let bytes = 2; // []
    let cursor = direction === "before" ? before : after;
    let hasMore = false;
    let fullPayloadsExact = payloadMode === "full";
    let truncatedBy: SessionEventPage["truncatedBy"] = null;

    for (;;) {
      const remainingWithLookahead = Math.max(1, requestedLimit - events.length + 1);
      const queryLimit = Math.min(batchSize, remainingWithLookahead);
      const filters: SQL[] = [
        eq(schema.sessionEvents.workspaceId, workspaceId),
        eq(schema.sessionEvents.sessionId, sessionId),
        gt(schema.sessionEvents.sequence, after),
      ];
      if (options.excludeUnclaimedHumanPrompts) {
        filters.push(excludeUnclaimedHumanPromptEventFilter(workspaceId));
      }
      if (options.excludeStreamedAssistantMessages) {
        filters.push(excludeStreamedAssistantMessageEventFilter());
      }
      if (options.authoritativeLatest) {
        // Historical rows predate association stamping and intentionally carry
        // null. They remain eligible; explicitly stale/duplicate rows and rows
        // carrying a duplicate reference cannot compete with current truth. A
        // completed progress note is not a result, so it cannot be the latest
        // terminal event while a turn is still working.
        filters.push(
          and(
            or(
              isNull(schema.sessionEvents.turnAssociation),
              eq(schema.sessionEvents.turnAssociation, "current"),
            )!,
            isNull(schema.sessionEvents.duplicateOfEventId),
            sql`not (${schema.sessionEvents.type} = 'agent.message.completed'
              and coalesce(${schema.sessionEvents.payload} ->> 'phase', '') = 'commentary')`,
          )!,
        );
      }
      if (direction === "before") {
        if (cursor !== undefined && cursor <= POSTGRES_INT_MAX) {
          filters.push(lt(schema.sessionEvents.sequence, cursor));
        }
      } else if (cursor !== undefined) {
        filters.push(gt(schema.sessionEvents.sequence, cursor));
      }
      if (direction === "after" && before !== undefined && before <= POSTGRES_INT_MAX) {
        filters.push(lt(schema.sessionEvents.sequence, before));
      }
      // Everything but the type filters: an indexed candidate read applies
      // those per candidate branch instead of to one scan.
      const scope = [...filters];
      if (typeFilters.includeTypes.length > 0) {
        filters.push(inArray(schema.sessionEvents.type, typeFilters.includeTypes));
      }
      if (typeFilters.excludeTypes.length > 0) {
        filters.push(sessionEventExcludeTypesFilter(typeFilters.excludeTypes, options));
      }

      const ordering =
        options.authoritativeLatest || direction === "before"
          ? desc(schema.sessionEvents.sequence)
          : asc(schema.sessionEvents.sequence);
      // The ids and sequences of the next `queryLimit` rows, in page order.
      const candidateRows = conversationRead
        ? conversationCandidateRows({
            workspaceId,
            sessionId,
            scope,
            excludeTypes: typeFilters.excludeTypes,
            descending: direction === "before",
            limit: queryLimit,
          })
        : typedRead
          ? typedCandidateRows({
              scope,
              includeTypes: typeFilters.includeTypes,
              descending: options.authoritativeLatest === true || direction === "before",
              limit: queryLimit,
            })
          : sql`select ${schema.sessionEvents.id}, ${schema.sessionEvents.sequence}
            from ${schema.sessionEvents}
            where ${and(...filters)} order by ${ordering} limit ${queryLimit}`;
      let rows: SessionEventProjectionRow[];
      let sourceRowCount: number;
      let sourceRowsFullyConsumed = true;

      if (payloadMode === "full") {
        if (
          requestedLimit <= SESSION_EVENT_INTERACTIVE_PAGE_MAX &&
          options.batchSize === undefined
        ) {
          const remainingCount = Math.max(1, requestedLimit - events.length);
          const availableTransferBytes = Math.max(
            1,
            maxBytes - bytes + (events.length === 0 ? 1 : 0),
          );
          const candidateOrdering =
            options.authoritativeLatest || direction === "before"
              ? sql`sequence desc`
              : sql`sequence asc`;
          // Plan from IDs first, then size only the prefix that can reach this page.
          // A window over payload sizes would detoast every lookahead row
          // and repeat that work for each oversized event delivered alone.
          // The recursive guard stops before reading the next payload once the
          // count/byte target is reached. IDs still provide exact continuation.
          const selection = sql`(
            with recursive
            candidates as materialized (${candidateRows}),
            ordered as materialized (
              select id, row_number() over (order by ${candidateOrdering})::int as row_number
              from candidates
            ),
            bounded as (
              select ordered.id, ordered.row_number,
                ${transferBytesSql} + 1
                  as cumulative_transfer_bytes
              from ordered
              join ${schema.sessionEvents} on ${schema.sessionEvents.id} = ordered.id
              where ordered.row_number = 1
              union all
              select ordered.id, ordered.row_number,
                bounded.cumulative_transfer_bytes
                  + ${transferBytesSql} + 1
              from bounded
              join ordered on ordered.row_number = bounded.row_number + 1
              join ${schema.sessionEvents} on ${schema.sessionEvents.id} = ordered.id
              where bounded.cumulative_transfer_bytes <= ${availableTransferBytes}
                and bounded.row_number < ${remainingCount}
            )
            select id, row_number, (select count(*)::int from ordered) as source_row_count
            from bounded
            where row_number = 1 or cumulative_transfer_bytes <= ${availableTransferBytes}
          ) as session_event_page_selected`;
          const selectedRows = await scopedDb
            .select({
              ...sessionEventProjectionSelect("full", schema.sessionEvents, { toolOutputPreview }),
              sourceRowCount: sql<number>`session_event_page_selected.source_row_count`,
            })
            .from(schema.sessionEvents)
            .innerJoin(selection, sql`${schema.sessionEvents.id} = session_event_page_selected.id`)
            .orderBy(sql`session_event_page_selected.row_number`);
          sourceRowCount = Number(selectedRows[0]?.sourceRowCount ?? 0);
          rows = selectedRows.map(({ sourceRowCount: _sourceRowCount, ...row }) => row);
          sourceRowsFullyConsumed = rows.length >= sourceRowCount;
          if (!sourceRowsFullyConsumed) {
            hasMore = true;
            truncatedBy = rows.length >= remainingCount ? "count" : "bytes";
          }
        } else {
          // Discover the complete candidate frontier without payloads, then size
          // only the prefix the byte/count budget can use (plus its overflow row).
          // Indexing the ordered ID array avoids rescanning an ordered CTE at
          // every recursion step. Keep the subsequent payload SELECT separate:
          // this is still metadata planning, not a new page-wide snapshot.
          // The recursive step reads its next ID through a scalar subquery so
          // the lookup compares the ID with a plain parameter (the subquery runs
          // as an InitPlan). Under row-level security PostgreSQL uses a lookup
          // as an index condition only when it is leakproof, and since the
          // November 2026 minor releases (16.16, 17.12, 18.7; CVE-2026-116327)
          // any non-leakproof function over a value from elsewhere in the query
          // makes it leaky. `id = ordered.ids[bounded.row_number + 1]` written
          // in the lookup itself is leaky because of `+`, and turns every step
          // into a filtered scan of the whole session.
          const metadataRows = await rawRows<
            SessionEventProjectionMetadataRow & { sourceRowCount: number }
          >(
            scopedDb,
            sql`with recursive candidates as materialized (${candidateRows}), ordered as materialized (
                select array_agg(id order by ${
                  options.authoritativeLatest || direction === "before"
                    ? sql`sequence desc`
                    : sql`sequence asc`
                }) as ids from candidates
              ), bounded as (
                select sized.id, sized.sequence,
                  1 as row_number, sized.bytes as transfer_bytes,
                  ${bytes + (events.length === 0 ? 0 : 1)}::bigint + sized.bytes as cumulative_bytes
                from ordered cross join lateral (
                  select ${schema.sessionEvents.id}, ${schema.sessionEvents.sequence},
                    (${transferBytesSql})::int as bytes
                  from ${schema.sessionEvents}
                  where ${schema.sessionEvents.id} = ordered.ids[1]
                    and ${schema.sessionEvents.workspaceId} = ${workspaceId}
                    and ${schema.sessionEvents.sessionId} = ${sessionId}
                  offset 0
                ) sized
                union all
                select sized.id, sized.sequence,
                  bounded.row_number + 1, sized.bytes,
                  bounded.cumulative_bytes + 1 + sized.bytes
                from bounded cross join lateral (
                  select ${schema.sessionEvents.id}, ${schema.sessionEvents.sequence},
                    (${transferBytesSql})::int as bytes
                  from ${schema.sessionEvents}
                  where ${schema.sessionEvents.id} = (
                      select ordered.ids[bounded.row_number + 1] from ordered
                    )
                    and ${schema.sessionEvents.workspaceId} = ${workspaceId}
                    and ${schema.sessionEvents.sessionId} = ${sessionId}
                  offset 0
                ) sized
                where bounded.cumulative_bytes <= ${maxBytes}
                  and bounded.row_number <= ${requestedLimit - events.length}
              ) select id, sequence, transfer_bytes as "transferBytes",
                  (select cardinality(ids) from ordered) as "sourceRowCount"
                from bounded order by row_number`,
          );
          sourceRowCount = Number(metadataRows[0]?.sourceRowCount ?? 0);
          if (metadataRows.length === 0) break;

          const exactIds: string[] = [];

          let estimatedBytes = bytes;
          for (const metadata of metadataRows) {
            if (events.length + exactIds.length >= requestedLimit) {
              hasMore = true;
              truncatedBy = "count";
              break;
            }
            const separatorBytes = events.length + exactIds.length === 0 ? 0 : 1;
            const transferBytes = Number(metadata.transferBytes);
            if (estimatedBytes + separatorBytes + transferBytes > maxBytes) {
              if (events.length === 0 && exactIds.length === 0) {
                exactIds.push(metadata.id);
                if (sourceRowCount > 1) {
                  hasMore = true;
                  truncatedBy = "bytes";
                }
              } else {
                hasMore = true;
                truncatedBy = "bytes";
              }
              break;
            }
            exactIds.push(metadata.id);
            estimatedBytes += separatorBytes + transferBytes;
          }
          sourceRowsFullyConsumed = exactIds.length >= sourceRowCount;

          if (exactIds.length > 0) {
            rows = await scopedDb
              .select(
                sessionEventProjectionSelect("full", schema.sessionEvents, { toolOutputPreview }),
              )
              .from(schema.sessionEvents)
              .where(and(...filters, inArray(schema.sessionEvents.id, exactIds)))
              .orderBy(ordering)
              .limit(exactIds.length);
          } else {
            rows = [];
          }
        }
      } else {
        rows = await scopedDb
          .select(sessionEventProjectionSelect(payloadMode))
          .from(schema.sessionEvents)
          .where(
            conversationRead || typedRead
              ? and(
                  ...filters,
                  sql`${schema.sessionEvents.id} in (select id from (${candidateRows}) as page_candidates)`,
                )
              : and(...filters),
          )
          .orderBy(ordering)
          .limit(queryLimit);
        sourceRowCount = rows.length;
        if (rows.length === 0) break;
      }

      // All at once, so the caller has every file of the page put back together.
      if (payloadMode === "full") noteWholeToolCalls(rows, toolOutputPreview);
      requireWholePayloads(rows);
      for (const row of rows) {
        if (events.length >= requestedLimit) {
          hasMore = true;
          truncatedBy = "count";
          break;
        }
        const event = mapProjectedEvent(row);
        if (row.payloadReadBounded === true) fullPayloadsExact = false;
        if (toolOutputPreview && isToolOutputPreviewEvent(event)) fullPayloadsExact = false;
        const eventBytes = utf8JsonBytes(event);
        const separatorBytes = events.length === 0 ? 0 : 1;
        if (bytes + separatorBytes + eventBytes > maxBytes) {
          if (events.length === 0) {
            if (payloadMode !== "full" && eventBytes + 2 > maxBytes) {
              throw new RangeError(
                `A projected session event cannot fit in the database page envelope (${eventBytes + 2} > ${maxBytes} bytes)`,
              );
            }
          } else {
            hasMore = true;
            truncatedBy = "bytes";
            break;
          }
        }
        events.push(event);
        bytes += separatorBytes + eventBytes;
        cursor = event.sequence;
      }
      if (hasMore) break;
      if (sourceRowsFullyConsumed && sourceRowCount < queryLimit) break;
    }

    if (direction === "before") events.reverse();
    const first = events[0]?.sequence ?? null;
    const last = events.at(-1)?.sequence ?? null;
    return {
      events,
      hasMore,
      bytes,
      fullPayloadsExact,
      direction,
      coveredSequence: first === null || last === null ? null : { first, last },
      nextAfter: direction === "after" ? (last ?? after) : null,
      nextBefore: direction === "before" ? (first ?? before ?? null) : null,
      truncatedBy,
    };
  });
}

export type SessionEventConversationTurn = {
  turnId: string;
  /**
   * Sequence of the turn's first `turn.started` in the page, if the page holds
   * one. The turn's first stored `turn.started` takes precedence.
   */
  started: number | null;
};

const SESSION_TURN_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Bookkeeping rows one turn may add to a conversation page (normally a handful). */
const SESSION_EVENT_CONVERSATION_BOOKKEEPING_PER_TURN = 64;

/**
 * The bookkeeping rows (SESSION_EVENT_BOOKKEEPING_STEP_TYPES) a conversation
 * page that excludes them still carries, strictly inside `(after, before)`,
 * for the page's turns and the turn last started at or before `after` (its
 * rows may continue into this page without any of its rows on it):
 *
 * - a turn with no content step at all (SESSION_EVENT_CONTENT_STEP_TYPES)
 *   keeps every bookkeeping row, so its window skips no sequence and a reader
 *   is not offered steps that are not there;
 * - any other turn keeps its model request rows from its first `turn.started`
 *   through its first model response: the only ones its startup phases draw.
 *   Later request rows and all usage rows are steps. The segment depends only
 *   on stored rows, so every page boundary splits it the same way.
 *
 * One statement plans the ids from indexes (per turn, at most
 * SESSION_EVENT_CONVERSATION_BOOKKEEPING_PER_TURN rows of each kind) and a
 * second reads them, ascending.
 */
export async function listSessionEventConversationBookkeeping(
  db: Database,
  workspaceId: string,
  sessionId: string,
  options: {
    turns: readonly SessionEventConversationTurn[];
    after: number;
    before?: number | undefined;
    payloadMode?: SessionEventPayloadMode;
  },
): Promise<SessionEvent[]> {
  const turns = options.turns.filter((turn) => SESSION_TURN_ID_PATTERN.test(turn.turnId));
  const after = Math.max(0, Math.floor(options.after));
  const before =
    options.before !== undefined && Number.isFinite(options.before)
      ? Math.min(POSTGRES_INT_MAX, Math.floor(options.before))
      : POSTGRES_INT_MAX;
  if (before <= after + 1) return [];
  const turnIds = `{${turns.map((turn) => turn.turnId).join(",")}}`;
  const anchors = `{${turns.map((turn) => (turn.started === null ? "NULL" : String(Math.floor(turn.started)))).join(",")}}`;
  const contentTypes = `{${SESSION_EVENT_CONTENT_STEP_TYPES.join(",")}}`;
  const bookkeepingTypes = `{${SESSION_EVENT_BOOKKEEPING_STEP_TYPES.join(",")}}`;
  const perTurn = SESSION_EVENT_CONVERSATION_BOOKKEEPING_PER_TURN;
  return await withWorkspaceRls(db, workspaceId, async (scopedDb) => {
    const planned = await rawRows<{ id: string }>(
      scopedDb,
      sql`with open_turn as (
          select e.turn_id, e.sequence as anchor from session_events e
          where e.workspace_id = ${workspaceId}::uuid
            and e.session_id = ${sessionId}::uuid
            and e.type = 'turn.started'
            and e.sequence <= ${after}
            and e.turn_id is not null
          order by e.sequence desc
          limit 1
        ),
        listed as (
          select turn_id, anchor from unnest(${turnIds}::uuid[], ${anchors}::int[]) as t(turn_id, anchor)
          union all
          select turn_id, anchor from open_turn
        ),
        turn_list as (
          select turn_id, min(anchor) as listed_anchor from listed group by turn_id
        ),
        page_turns as (
          select t.turn_id, coalesce((
            select min(s.sequence) from session_events s
            where s.workspace_id = ${workspaceId}::uuid
              and s.turn_id = t.turn_id
              and s.type = 'turn.started'
              and s.session_id = ${sessionId}::uuid
          ), t.listed_anchor) as anchor, exists (
            select 1 from session_events c
            where c.workspace_id = ${workspaceId}::uuid
              and c.turn_id = t.turn_id
              and c.type = any(${contentTypes}::text[])
              and c.session_id = ${sessionId}::uuid
          ) as has_content
          from turn_list t
        ),
        content_free as (
          select b.id from page_turns p
          cross join lateral (
            select e.id from session_events e
            where e.workspace_id = ${workspaceId}::uuid
              and e.turn_id = p.turn_id
              and e.type = any(${bookkeepingTypes}::text[])
              and e.session_id = ${sessionId}::uuid
              and e.sequence > ${after}
              and e.sequence < ${before}
            order by e.sequence
            limit ${perTurn}
          ) b
          where not p.has_content
        ),
        startup as (
          select r.id, p.turn_id, r.sequence, r.responded from page_turns p
          cross join lateral (
            select e.id, e.turn_id, e.sequence,
              coalesce(e.payload ->> 'phase', '') in ('first_byte', 'first_event') as responded
            from session_events e
            where e.workspace_id = ${workspaceId}::uuid
              and e.session_id = ${sessionId}::uuid
              and e.type = 'agent.model.request'
              and e.sequence > p.anchor
              and e.sequence < ${before}
            order by e.sequence
            limit ${perTurn}
          ) r
          where p.has_content and p.anchor is not null and r.turn_id = p.turn_id
        ),
        startup_segment as (
          select id from (
            select id, sequence, coalesce(sum(case when responded then 1 else 0 end) over (
              partition by turn_id order by sequence
              rows between unbounded preceding and 1 preceding
            ), 0) as earlier_responses
            from startup
          ) ranked
          where earlier_responses = 0 and sequence > ${after}
        )
        select id from content_free
        union
        select id from startup_segment`,
    );
    if (planned.length === 0) return [];
    const rows = await scopedDb
      .select(sessionEventProjectionSelect(options.payloadMode ?? "full"))
      .from(schema.sessionEvents)
      .where(
        and(
          eq(schema.sessionEvents.workspaceId, workspaceId),
          eq(schema.sessionEvents.sessionId, sessionId),
          inArray(
            schema.sessionEvents.id,
            planned.map((row) => row.id),
          ),
        ),
      )
      .orderBy(asc(schema.sessionEvents.sequence));
    return rows.map(mapProjectedEvent);
  });
}

export async function listSessionEvents(
  db: Database,
  workspaceId: string,
  sessionId: string,
): Promise<SessionEvent[]>;

export async function listSessionEvents(
  db: Database,
  workspaceId: string,
  sessionId: string,
  after: number,
  limit?: number,
): Promise<SessionEvent[]>;

export async function listSessionEvents(
  db: Database,
  workspaceId: string,
  sessionId: string,
  options: ListSessionEventsOptions,
): Promise<SessionEvent[]>;

export async function listSessionEvents(
  db: Database,
  workspaceId: string,
  sessionId: string,
  afterOrOptions: number | ListSessionEventsOptions = 0,
  legacyLimit = 500,
): Promise<SessionEvent[]> {
  const options =
    typeof afterOrOptions === "number"
      ? { after: afterOrOptions, limit: legacyLimit }
      : afterOrOptions;
  const after = normalizeEventSequence(options.after, 0);
  const limit = normalizeEventLimit(options.limit, 500);
  const hasBefore = options.before !== undefined && Number.isFinite(options.before);
  const before = hasBefore ? Math.floor(options.before as number) : undefined;
  const direction = options.direction ?? (hasBefore ? "before" : "after");
  const typeFilters = resolveSessionEventTypeFilters({
    includeTypes: options.includeTypes,
    excludeTypes: options.excludeTypes,
    includeClasses: options.includeClasses,
    excludeClasses: options.excludeClasses,
    defaultExcludeTypes: options.defaultExcludeTypes,
  });

  return await withWorkspaceRls(db, workspaceId, async (scopedDb) => {
    const filters: SQL[] = [
      eq(schema.sessionEvents.workspaceId, workspaceId),
      eq(schema.sessionEvents.sessionId, sessionId),
      gt(schema.sessionEvents.sequence, after),
    ];
    if (typeFilters.includeTypes.length > 0) {
      filters.push(inArray(schema.sessionEvents.type, typeFilters.includeTypes));
    }
    if (typeFilters.excludeTypes.length > 0) {
      filters.push(sessionEventExcludeTypesFilter(typeFilters.excludeTypes, options));
    }
    if (before !== undefined && before <= POSTGRES_INT_MAX) {
      filters.push(lt(schema.sessionEvents.sequence, before));
    }
    const rows = await scopedDb
      .select(
        sessionEventProjectionSelect(options.payloadMode ?? "full", schema.sessionEvents, {
          toolOutputPreview:
            (options.payloadMode ?? "full") === "full" && options.toolOutputPreview,
        }),
      )
      .from(schema.sessionEvents)
      .where(and(...filters))
      .orderBy(
        direction === "before"
          ? desc(schema.sessionEvents.sequence)
          : asc(schema.sessionEvents.sequence),
      )
      .limit(limit);
    if ((options.payloadMode ?? "full") === "full") {
      noteWholeToolCalls(rows, options.toolOutputPreview);
    }
    requireWholePayloads(rows);
    return (direction === "before" ? rows.reverse() : rows).map(mapProjectedEvent);
  });
}

export function normalizeEventSequence(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value)) {
    return fallback;
  }
  return Math.floor(value);
}

export function normalizeEventLimit(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value)) {
    return fallback;
  }
  return Math.max(0, Math.floor(value));
}
