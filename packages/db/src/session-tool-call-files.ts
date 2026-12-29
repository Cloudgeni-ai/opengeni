import { type SQL, sql } from "drizzle-orm";
import {
  chatFiles,
  chatIsLive,
  type DueRow,
  dueBatches,
  inChat,
  type RowPlace,
} from "./chat-files";
import { type Database, rawRows, withWorkspaceRls } from "./database";
import type { SessionArchiveScope } from "./session-archive";
import { presentedToolName } from "./sessions/event-pages";
import { shortenedToolOutput, toolOutputIsJson } from "./sessions/event-projection";
import {
  shortJsonResult,
  SHORTENED_PAYLOAD_MAX_BYTES,
  STORED_PAYLOAD_KEY,
} from "./sessions/stored-payload";

/**
 * Large arguments and results of old tool calls in object storage (migration
 * 2306, docs/session-storage-lifecycle.md, "Old tool calls"), by the steps in
 * chat-files.ts. The event stays, with its sequence and time. Its payload keeps
 * what lists and previews show, and names the file (`stored-payload.ts`). A
 * read that needs the full content has the whole file put back first.
 */

/** Smaller payloads stay: their rows would hardly shrink. */
const LARGE_PAYLOAD_STORED_BYTES = 2_000;
const LARGE_PAYLOAD_BYTES = 4 * 1024;

/** An event's exact payload, with the version of the encoding it is stored in. */
export type StoredToolCall = { sequence: number; codec: number | null; payload: string };

const key = sql.raw(`'${STORED_PAYLOAD_KEY}'`);

const samePage = (scope: SessionArchiveScope, page: readonly StoredToolCall[]) => sql`
  json_to_recordset(${JSON.stringify(page)}::json)
    as stored(sequence integer, codec integer, payload text)
  where e.workspace_id = ${scope.workspaceId}::uuid and e.session_id = ${scope.sessionId}::uuid
    and e.sequence = stored.sequence
    and e.type in ('agent.toolCall.created', 'agent.toolCall.output')
    and e.payload_codec_version is not distinct from stored.codec
    and e.payload::text = stored.payload`;

/**
 * A result as the previews show it, with JSON text cut as well. Null, so that it
 * stays, unless this is shorter and everything beside the output survives in it.
 */
const SHORT_OUTPUT = sql`(
  select shown.payload from (
    select ${shortenedToolOutput({ type: sql`e.type`, payload: sql`e.payload`, payloadCodecVersion: sql`e.payload_codec_version` })}
      as payload offset 0) shown
  where shown.payload -> 'outputPreview' is not null and e.payload -> 'outputPreview' is null
    and (e.payload #> '{output,isError}' is distinct from 'true'::jsonb
      or shown.payload #> '{output,isError}' is not distinct from 'true'::jsonb)
    and not exists (select 1 from jsonb_each(e.payload - 'output') kept
      where shown.payload -> kept.key is distinct from kept.value))`;

/**
 * A call without its arguments, but with the names inside them that readers of
 * old rows look at (`turn-timing-profile-store.ts` reads the text the same way).
 */
const SHORT_CALL = sql`(
  select (e.payload - '{raw,arguments,args}'::text[]) || case
      when jsonb_typeof(e.payload -> 'arguments') = 'object' then jsonb_build_object('arguments',
        (select coalesce(jsonb_object_agg(named.key, named.value), '{}'::jsonb)
          from jsonb_each(e.payload -> 'arguments') named
          where named.key in ('id', 'name') and jsonb_typeof(named.value) = 'string'
            and length(named.value #>> '{}') <= 256))
      when jsonb_typeof(e.payload -> 'arguments') = 'string'
          and e.payload ->> 'name' = 'tool_invoke' and named.name is not null
        then jsonb_build_object('arguments', jsonb_build_object('name', named.name)::text)
      else '{}'::jsonb end
  from (select substring(e.payload ->> 'arguments' from '"name"\\s*:\\s*"([^"]{1,255})"') as name)
    named)`;

/** What stays in the row, or null when the whole payload does. */
const SHORTENED: SQL = sql`(select short.payload from (
  select case when jsonb_typeof(e.payload) is distinct from 'object'
        or e.payload -> ${key} is not null
        or octet_length(e.payload::text) <= ${sql.raw(String(LARGE_PAYLOAD_BYTES))} then null
      when e.type = 'agent.toolCall.output' then ${SHORT_OUTPUT}
      when e.type = 'agent.toolCall.created' then ${SHORT_CALL} end as payload offset 0) short
  where octet_length(short.payload::text) * 2 <= octet_length(e.payload::text)
    and pg_column_size(short.payload) <= ${sql.raw(String(SHORTENED_PAYLOAD_MAX_BYTES))})`;

export const sessionToolCallFiles = chatFiles<StoredToolCall>({
  files: "session_tool_call_files",
  progress: "session_tool_call_storage",
  work: "list_session_tool_call_file_work_v1",
  first: "first_sequence",
  last: "last_sequence",
  rows: "calls",
  chars: "call_chars",
  prefix: "session-tool-calls",
  archivedToo: true,
  textOf: (call) => call.payload,
  countSame: async (tx, scope, page) => {
    const [found] = await rawRows<{ same: number }>(
      tx,
      sql`select count(*)::integer as same from session_events e, ${samePage(scope, page)}`,
    );
    return Number(found?.same ?? 0);
  },
  takeOut: async (tx, scope, fileId, page) => {
    const results = page.flatMap((call) => {
      const json = shortJsonResult(call.payload);
      return json ? [{ sequence: call.sequence, ...json }] : [];
    });
    const [taken] = await rawRows<{ moved: number }>(
      tx,
      // Older rows have neither name nor call ID: the trigger session_events_fill_tool_identity
      // fills them in at the first update, and then as the whole payload gives them.
      sql`with same as materialized (
          select e.id, e.sequence,
            coalesce(e.tool_name, case when e.type = 'agent.toolCall.created'
              then e.payload ->> 'name' end) as tool_name,
            coalesce(e.tool_call_id, e.payload ->> 'callId', e.payload ->> 'call_id',
              e.payload ->> 'id') as tool_call_id,
            octet_length(e.payload::text) as bytes, ${SHORTENED} as short,
            e.type = 'agent.toolCall.output'
              and ${toolOutputIsJson(sql`e.payload -> 'output'`)} as json
          from session_events e, ${samePage(scope, page)}
        ), readable as (
          select same.id, same.tool_name, same.tool_call_id, same.bytes,
            case when result.text is null then same.short
              else jsonb_set(jsonb_set(same.short, result.path, to_jsonb(result.text)),
                '{outputPreview,previewBytes}', to_jsonb(octet_length(jsonb_set(
                  same.short - 'outputPreview', result.path, to_jsonb(result.text))::text)))
              end as short,
            case when same.json and result.text is null
              then '{"json": true}'::jsonb else '{}'::jsonb end as facts
          from same left join json_to_recordset(${JSON.stringify(results)}::json)
              as result(sequence integer, path text[], text text)
            on result.sequence = same.sequence and same.json
              and same.short #>> '{outputPreview,shape}' = 'structured'
        ), moved as (
          update session_events e
          set payload = readable.short || jsonb_build_object(${key},
            jsonb_build_object('fileId', ${fileId}::text, 'bytes', readable.bytes) || readable.facts)
          from readable
          where e.workspace_id = ${scope.workspaceId}::uuid
            and e.session_id = ${scope.sessionId}::uuid and e.id = readable.id
            and readable.short is not null
          returning e.tool_name is not distinct from readable.tool_name
            and e.tool_call_id is not distinct from readable.tool_call_id as recognized
        )
        select count(*) filter (where recognized)::integer as moved from moved`,
    );
    return Number(taken?.moved ?? 0);
  },
  putIn: async (tx, scope, fileId, page) => {
    const [back] = await rawRows<{ restored: number }>(
      tx,
      sql`with back as (
          update session_events e
          set payload = stored.payload::jsonb, payload_codec_version = stored.codec
          from json_to_recordset(${JSON.stringify(page)}::json)
            as stored(sequence integer, codec integer, payload text)
          where e.workspace_id = ${scope.workspaceId}::uuid
            and e.session_id = ${scope.sessionId}::uuid and e.sequence = stored.sequence
            and e.payload -> ${key} ->> 'fileId' = ${fileId}::text
          returning 1
        ) select count(*)::integer as restored from back`,
    );
    return Number(back?.restored ?? 0);
  },
});

/**
 * The large old tool calls among the next `scan` events after `after`, in
 * order. The walk stops before the first event that is younger than `before`,
 * and before a tool call whose turn has not ended for good. Calls that the
 * conversation shows itself (images, published files) stay, since opening the
 * chat reads them in full.
 */
export async function listSessionToolCallsToStore(
  db: Database,
  scope: SessionArchiveScope,
  input: { after: RowPlace; before: Date; scan: number; storedBytes: number },
): Promise<{ due: DueRow[]; through: RowPlace; ended: boolean }> {
  return await inChat(db, scope, async (tx) => {
    const [walk] = await rawRows<{
      due: DueRow[] | null;
      last: number | null;
      scanned: number;
      stop: boolean;
      cut: boolean;
    }>(
      tx,
      sql`with scanned as materialized (
          select e.id, e.sequence, e.type, e.turn_id, e.created_at, e.tool_name,
            e.type in ('agent.toolCall.created', 'agent.toolCall.output') as call,
            pg_column_size(e.payload)::bigint as size
          from session_events e
          where e.workspace_id = ${scope.workspaceId}::uuid and e.session_id = ${scope.sessionId}::uuid
            and e.sequence > ${Number(input.after)} and ${chatIsLive(scope, true)}
          order by e.sequence limit ${input.scan}
        ), turns as materialized (
          select t.id from session_turns t
          where t.id in (select turn_id from scanned where call)
            and t.status in ('completed', 'failed', 'cancelled', 'superseded', 'withdrawn_for_edit')
        ), stop as (
          select min(e.sequence) as sequence from scanned e
          where e.created_at >= ${input.before.toISOString()}::timestamptz
            or (e.call and e.turn_id is not null and e.turn_id not in (select id from turns))
        ), large as (
          select e.id, e.sequence, e.size,
            sum(e.size) over (order by e.sequence) - e.size as before_it
          from scanned e
          where e.call and e.turn_id is not null and e.size > ${LARGE_PAYLOAD_STORED_BYTES}
            and e.sequence < coalesce((select sequence from stop), 2147483647)
            and (e.type <> 'agent.toolCall.created' or not ${presentedToolName(sql`coalesce(e.tool_name, '')`)})
        ), taken as materialized (
          select id, sequence, size from large where before_it < ${input.storedBytes}
        ), cut as (
          select (select count(*) from taken) < (select count(*) from large) as here
        )
        select (select here from cut) as cut,
          (select sequence from stop) is not null as stop,
          (select count(*)::integer from scanned) as scanned,
          case when (select here from cut) then (select max(sequence) from taken)
            else (select max(sequence) from scanned
              where sequence < coalesce((select sequence from stop), 2147483647)) end as last,
          (select json_agg(json_build_object('place', taken.sequence,
              'storedBytes', taken.size) order by taken.sequence)
            from taken join session_events e
              on e.workspace_id = ${scope.workspaceId}::uuid
              and e.session_id = ${scope.sessionId}::uuid and e.id = taken.id
            where ${SHORTENED} is not null) as due`,
    );
    return {
      due: walk?.due ?? [],
      through: Number(walk?.last ?? input.after),
      ended: !walk?.cut && (walk?.stop === true || Number(walk?.scanned ?? 0) < input.scan),
    };
  });
}

/** The calls listed, a few at a time, so that they are never all in memory. */
export async function* readSessionToolCallsToStore(
  db: Database,
  scope: SessionArchiveScope,
  due: readonly DueRow[],
): AsyncGenerator<StoredToolCall> {
  for (const batch of dueBatches(due)) {
    yield* await inChat(db, scope, async (tx) =>
      rawRows<StoredToolCall>(
        tx,
        sql`select e.sequence, e.payload_codec_version as codec, e.payload::text as payload
          from session_events e
          where e.workspace_id = ${scope.workspaceId}::uuid and e.session_id = ${scope.sessionId}::uuid
            and e.sequence = any(${`{${batch.join(",")}}`}::integer[])
          order by e.sequence`,
      ),
    );
  }
}

/** The chat, as the reader's own rights show it; null when they don't. */
export async function visibleChatScope(
  db: Database,
  workspaceId: string,
  sessionId: string,
): Promise<SessionArchiveScope | null> {
  return await withWorkspaceRls(db, workspaceId, async (tx) => {
    const [chat] = await rawRows<{ accountId: string }>(
      tx,
      sql`select account_id::text as "accountId" from sessions
        where workspace_id = ${workspaceId}::uuid and id = ${sessionId}::uuid`,
    );
    return chat ? { accountId: chat.accountId, workspaceId, sessionId } : null;
  });
}

/** What a full read brought back: what it asked for, and the rest of the same files. */
export type ToolCallsReadContent = "arguments" | "picture" | "run_on" | "result" | "neighbour";
export type ToolCallsRead = { content: ToolCallsReadContent; calls: number; chars: number };

/**
 * Tools whose closed row the web chat or the phone app draws from the whole
 * result, by the last part of their name. They ask for it as soon as they get a
 * preview, which a JSON result only becomes when it moves. A test in
 * packages/react keeps this equal to what they do. `run_on` no longer asks, but
 * apps that aren't updated do.
 */
export const RESULT_DRAWING_TOOLS = [
  "artifacts_create",
  "artifacts_publish",
  "browser_act",
  "browser_observe",
  "browser_screenshot",
  "computer_act",
  "computer_call",
  "computer_click",
  "computer_double_click",
  "computer_drag",
  "computer_keypress",
  "computer_move",
  "computer_observe",
  "computer_open",
  "computer_screenshot",
  "computer_scroll",
  "computer_type",
  "environment_set_variable",
  "generate_image",
  "generate_video",
  "image_generation_call",
  "interaction_discover",
  "knowledge_archive",
  "knowledge_retain_file",
  "knowledge_retain_message",
  "knowledge_save",
  "knowledge_search",
  "memory_propose",
  "request_human_input",
  "run_on",
  "sandbox_file_publish",
  "sandbox_swap",
  "sandboxes_list",
  "search_documents",
  "set_other_session_title",
  "set_session_title",
  "task_note_promote_knowledge",
  "tool_search",
  "variable_set_set_variable",
  "view_image",
  "web_search_call",
] as const;

/**
 * What a read of these calls has put back (`putBack`, once the rows are whole
 * again). With `since`, also what it would have: files that are compared while
 * their rows are still whole. Those then rest as if the rows had been put back,
 * so what `move` would have cost is known beforehand. Each file counts once per
 * rest, so a neighbour that is asked for later stays a neighbour here.
 *
 * `readable` is a JSON result in a preview that can stay readable in its row. It
 * only needs its file when the row can't keep its shape or its tool draws it.
 */
export async function noteToolCallsRead(
  db: Database,
  input: {
    workspaceId: string;
    sessionId: string;
    calls: readonly { sequence: number; readable: boolean }[];
    since: Date | null;
    putBack: readonly string[];
  },
): Promise<ToolCallsRead[]> {
  const chat = (row: SQL) => sql`${row}.workspace_id = ${input.workspaceId}::uuid
    and ${row}.session_id = ${input.sessionId}::uuid`;
  const putBack = sql`${`{${input.putBack.join(",")}}`}::uuid[]`;
  const unmoved = sql`(${input.since !== null}::boolean
    and f.compared_at is not null and f.moved_at is null
    and (f.put_back_at is null
      or f.put_back_at < ${input.since?.toISOString() ?? null}::timestamptz))`;
  const drawing = `{${RESULT_DRAWING_TOOLS.join(",")}}`;
  return await withWorkspaceRls(db, input.workspaceId, async (tx) => {
    const read = await rawRows<ToolCallsRead>(
      tx,
      sql`with files as materialized (
          select f.id, f.first_sequence, f.last_sequence, f.calls, f.call_chars
          from session_tool_call_files f
          where ${chat(sql`f`)} and (f.id = any(${putBack}) or ${unmoved})
        ), calls as materialized (
          select files.id as file, length(e.payload::text) as chars, e.type, call.readable,
            short.payload #>> '{outputPreview,shape}' as shape, tool.leaf,
            position('artifactId' in e.payload::text) > 0 as picture
          from json_to_recordset(${JSON.stringify(input.calls)}::json)
              as call(sequence integer, readable boolean)
            join files on call.sequence between files.first_sequence and files.last_sequence
            join session_events e on ${chat(sql`e`)} and e.sequence = call.sequence
            cross join lateral (select case when pg_column_size(e.payload) > ${LARGE_PAYLOAD_STORED_BYTES}
              then ${SHORTENED} end as payload offset 0) short
            left join lateral (select regexp_replace(case when c.tool_name = 'tool_invoke'
                  then substring(c.payload ->> 'arguments' from '"name"\\s*:\\s*"([^"]{1,255})"')
                  else c.tool_name end, '^.*__', '') as leaf
              from session_events c
              where ${chat(sql`c`)} and c.type = 'agent.toolCall.created'
                and c.tool_call_id = e.tool_call_id and octet_length(c.tool_call_id) <= 2048
              limit 1) tool on e.type = 'agent.toolCall.output'
          where e.type in ('agent.toolCall.created', 'agent.toolCall.output')
            and e.turn_id is not null and short.payload is not null
            and (e.type <> 'agent.toolCall.created' or not ${presentedToolName(sql`coalesce(e.tool_name, '')`)})
        ), asked as materialized (
          select file, chars, case when type = 'agent.toolCall.created' then 'arguments'
              when leaf = 'run_on' then 'run_on'
              when picture then 'picture' else 'result' end as content
          from calls
          where not readable or shape is distinct from 'structured'
            or leaf = any(${drawing}::text[]) or leaf like 'cua\\_%'
        ), noted as (
          update session_tool_call_files f set put_back_at = clock_timestamp()
          where ${chat(sql`f`)} and f.id in (select file from asked)
            and f.id <> all(${putBack}) and ${unmoved}
          returning f.id
        ), back as materialized (
          select files.* from files
          where files.id = any(${putBack}) or files.id in (select id from noted)
        ), wanted as materialized (
          select asked.* from asked join back on back.id = asked.file
        ), counted as (
          select content, count(*) as calls, sum(chars) as chars from wanted group by content
          union all
          select 'neighbour', sum(calls) - (select count(*) from wanted),
            sum(call_chars) - (select coalesce(sum(chars), 0) from wanted)
          from back having count(*) > 0
        ) select content, calls::float8 as calls, greatest(chars, 0)::float8 as chars
          from counted where calls > 0 order by content`,
    );
    return read.map(({ content, calls, chars }) => ({
      content,
      calls: Number(calls),
      chars: Number(chars),
    }));
  });
}
