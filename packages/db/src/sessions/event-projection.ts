import {
  SESSION_EVENT_CLIENT_EVENT_ID_MAX_BYTES,
  SESSION_EVENT_DUPLICATE_REASON_MAX_BYTES,
  SESSION_EVENT_TYPE_MAX_BYTES,
  type SessionEvent,
  type SessionEventPayloadMode,
} from "@opengeni/contracts";
import { type SQL, type SQLWrapper, sql } from "drizzle-orm";
import { LOSSLESS_JSON_MARK, LOSSLESS_CONTENT_CODEC_VERSION } from "../lossless-json";
import * as schema from "../schema";
import { STORED_PAYLOAD_KEY, storedPayloadMarker } from "./stored-payload";

/**
 * SQL twin of `isStreamedAssistantMessageCompletion` in `@opengeni/contracts`.
 * Every branch is coalesced: a missing key must keep the row, never make the
 * negated predicate unknown.
 */
export function excludeStreamedAssistantMessageEventFilter(): SQL {
  const event = schema.sessionEvents;
  return sql`not (
    ${event.type} = 'agent.message.completed'
    and (
      coalesce(${event.payload} ->> 'phase', '') in ('commentary', 'final_answer')
      or coalesce(
        jsonb_typeof(${event.payload} -> 'messageId') = 'string'
          and ${event.payload} ->> 'messageId' <> '',
        false
      )
    )
  )`;
}

export const POSTGRES_INT_MAX = 2_147_483_647;

export const SESSION_EVENT_DB_PAGE_MAX_BYTES = 1024 * 1024;

/**
 * Largest canonical event payload a full-mode history read returns verbatim.
 * Larger legacy rows are projected in SQL to an explicit preview.
 */
export const SESSION_EVENT_FULL_READ_MAX_PAYLOAD_BYTES = 4 * 1024 * 1024;

const SESSION_EVENT_FULL_READ_PREVIEW_CHARS = 32 * 1024;

/** A previewed step read returns tool-output payloads up to this size exactly. */
export const SESSION_EVENT_TOOL_OUTPUT_PREVIEW_MIN_BYTES = 4 * 1024;

/** Hard ceiling of one previewed tool-output payload (structured or text). */
export const SESSION_EVENT_TOOL_OUTPUT_PREVIEW_MAX_BYTES = 16 * 1024;

/** Strings longer than this keep only their head and tail in a preview. */
const TOOL_OUTPUT_PREVIEW_STRING_MAX_CHARS = 2048;

const TOOL_OUTPUT_PREVIEW_HEAD_CHARS = 1024;

const TOOL_OUTPUT_PREVIEW_TAIL_CHARS = 512;

/**
 * Nesting below `output` whose strings are shortened in place
 * (output.content[i].text is 3). Containers are walked above this depth only.
 */
const TOOL_OUTPUT_PREVIEW_DEPTH = 3;

/** A walked array or object wider than this sends the row to the text preview. */
const TOOL_OUTPUT_PREVIEW_MAX_WIDTH = 16;

/** Internal marker of a container too wide to walk; never delivered. */
const TOOL_OUTPUT_PREVIEW_TOO_WIDE = "opengeni:tool-output-preview:too-wide";

/** A previewed output plans at least this share of its source bytes (1/n). */
const TOOL_OUTPUT_PREVIEW_SOURCE_SHARE = 16;

export const SESSION_EVENT_DB_BATCH_SIZE = 256;

export const SESSION_EVENT_INTERACTIVE_PAGE_MAX = 255;

export type SessionEventProjectionRow = {
  id: string;
  workspaceId: string;
  sessionId: string;
  sequence: number;
  type: string;
  payload: unknown;
  payloadCodecVersion: number | null;
  occurredAt: Date;
  clientEventId: string | null;
  turnId: string | null;
  turnGeneration: number | null;
  turnAttemptId: string | null;
  turnAssociation: string | null;
  duplicateOfEventId: string | null;
  duplicateReason: string | null;
  /** Full mode replaced an oversized canonical payload with a read preview. */
  payloadReadBounded?: boolean;
};

export type SessionEventProjectionMetadataRow = {
  id: string;
  sequence: number;
  /** Conservative server-side size including columns omitted from the public event. */
  transferBytes: number;
};

type SessionEventProjectionSource = {
  [Key in keyof SessionEventProjectionRow]: SQLWrapper;
};

/**
 * Conservative transfer size used to plan a page before payloads are read. A
 * tool output a previewed read may bound counts its preview ceiling, or a
 * sixteenth of its source when larger: the page then also bounds the source
 * bytes the projection walks, not only the bytes it delivers. A row the
 * projection then returns exact is still bounded by the delivered page check.
 * A payload that is in storage counts as the whole it is read as.
 */
export function sessionEventTransferBytes(toolOutputPreview: boolean): SQL {
  const marker = storedPayloadMarker(schema.sessionEvents);
  const stored = sql`coalesce((select (stored_payload.marker ->> 'bytes')::bigint
      - octet_length(${schema.sessionEvents.payload}::text)
    from (select ${marker} as marker offset 0) as stored_payload
    where stored_payload.marker is not null), 0)`;
  const exact = sql`(octet_length(row_to_json(${schema.sessionEvents})::text)::bigint + ${stored})`;
  if (!toolOutputPreview) return exact;
  const ceiling = sql.raw(String(SESSION_EVENT_TOOL_OUTPUT_PREVIEW_MAX_BYTES + 2048));
  const share = sql.raw(String(TOOL_OUTPUT_PREVIEW_SOURCE_SHARE));
  // offset 0 keeps the row serialized once instead of inlined. The payload is
  // read here anyway, so only a row the projection can preview (an object with
  // an `output` it may cut and no encoded string) is planned below its exact size.
  return sql`(select case when ${toolOutputPreviewCandidate(schema.sessionEvents)}
        and jsonb_typeof(${schema.sessionEvents.payload}) = 'object'
        and (${schema.sessionEvents.payload} -> 'output') is not null
        and not tool_output_row.encoded
        and not ${toolOutputStaysWhole(sql`${schema.sessionEvents.payload} -> 'output'`)}
      then least(tool_output_row.bytes, greatest(${ceiling}, tool_output_row.bytes / ${share}))
      else tool_output_row.bytes end
    from (select octet_length(tool_output_text.text)::bigint + ${stored} as bytes,
        ${holdsEncodedString(sql.raw("tool_output_text.text"))} as encoded
      from (select row_to_json(${schema.sessionEvents})::text as text offset 0) as tool_output_text
      offset 0) as tool_output_row)`;
}

/** Every row names the codec it was written with; hardly any holds a string that needed it. */
const holdsEncodedString = (json: SQL): SQL =>
  sql`position(${sql.raw(`'${LOSSLESS_JSON_MARK}'`)} in ${json}) > 0`;

/**
 * A row a previewed read may bound: a tool output in a codec whose encoded
 * strings can be recognized. Decided from columns alone, without reading the
 * payload; its shape and size, and whether it holds an encoded string (which
 * shortening would corrupt), are decided once inside the projection.
 */
function toolOutputPreviewCandidate(
  source: Pick<SessionEventProjectionSource, "type" | "payloadCodecVersion">,
): SQL {
  const codec = sql.raw(String(LOSSLESS_CONTENT_CODEC_VERSION));
  return sql`(
    ${source.type} = 'agent.toolCall.output'
    and coalesce(${source.payloadCodecVersion}, ${codec}) = ${codec}
  )`;
}

/**
 * A tool result that is JSON text decides what its row shows (failed, refused,
 * the chat it started), and cut JSON can't be read.
 */
export function toolOutputIsJson(output: SQL): SQL {
  return sql`(select coalesce(left(tool_output_first.text, 256) ~ '^\\s*[[{]', false)
    from (select ${output} as output offset 0) as tool_output_whole,
      lateral (select case jsonb_typeof(tool_output_whole.output)
        when 'string' then tool_output_whole.output #>> '{}'
        else coalesce(
          tool_output_whole.output #>> '{text}',
          tool_output_whole.output #>> '{0,text}',
          tool_output_whole.output #>> '{content,0,text}'
        ) end as text offset 0) as tool_output_first)`;
}

/** A private key is recognized, and hidden, only from its first line to its last. */
const holdsPrivateKey = (output: SQL): SQL =>
  sql`position('PRIVATE KEY-----' in (${output})::text) > 0`;

/** An output that a preview never cuts. */
const toolOutputStaysWhole = (output: SQL): SQL =>
  sql`(${toolOutputIsJson(output)} or ${holdsPrivateKey(output)})`;

/**
 * Head and tail of a long string around an explicit omission marker. A reader
 * hides credentials by their form, or by the name before them on their line, so
 * a cut must not leave part of one: the head ends at white space and the tail
 * starts on a new line (it is empty when it holds no line break).
 */
function toolOutputPreviewText(text: SQL): SQL {
  const max = sql.raw(String(TOOL_OUTPUT_PREVIEW_STRING_MAX_CHARS));
  const head = sql.raw(String(TOOL_OUTPUT_PREVIEW_HEAD_CHARS));
  const tail = sql.raw(String(TOOL_OUTPUT_PREVIEW_TAIL_CHARS));
  return sql`case when char_length(${text}) <= ${max} then ${text}
    else (select tool_output_ends.head || chr(10) || '…['
        || (char_length(${text}) - char_length(tool_output_ends.head)
          - char_length(tool_output_ends.tail))::text
        || ' characters omitted from this preview]…' || chr(10) || tool_output_ends.tail
      from (select regexp_replace(left(${text}, ${head}), '\\S+$', '') as head,
          coalesce(substring(right(${text}, ${tail}) from '\\n(.*)$'), '') as tail
        offset 0) as tool_output_ends)
    end`;
}

/**
 * Shorten the long strings of one JSON value, keeping its shape. Inline media
 * (data URLs, `data`/`image_url` fields) is kept whole: a shortened image is
 * not an image, so such a row falls back to the text preview below. A
 * container wider than TOOL_OUTPUT_PREVIEW_MAX_WIDTH is not walked: it becomes
 * a marker that sends the row to the text preview, so the walk stays bounded
 * however large the output is. Each string is extracted once (offset 0).
 */
function toolOutputPreviewValue(value: SQL, key: SQL | null, depth: number): SQL {
  const t = sql.raw(`tool_output_s${depth}.t`);
  const shortened = sql`(select case when left(${t}, 5) = 'data:' then ${value}
      else to_jsonb(${toolOutputPreviewText(t)}) end
    from (select ${value} #>> '{}' as t offset 0) as ${sql.raw(`tool_output_s${depth}`)})`;
  const string = key
    ? sql`case when ${key} in ('data', 'image_url', 'blob') then ${value} else ${shortened} end`
    : shortened;
  if (depth >= TOOL_OUTPUT_PREVIEW_DEPTH) {
    return sql`case when jsonb_typeof(${value}) = 'string' then ${string} else ${value} end`;
  }
  const width = sql.raw(String(TOOL_OUTPUT_PREVIEW_MAX_WIDTH));
  const wide = sql.raw(`to_jsonb('${TOOL_OUTPUT_PREVIEW_TOO_WIDE}'::text)`);
  const k = sql.raw(`tool_output_k${depth}`);
  const x = sql.raw(`tool_output_x${depth}`);
  const o = sql.raw(`tool_output_o${depth}`);
  return sql`case jsonb_typeof(${value})
    when 'string' then ${string}
    when 'object' then case
      when (select count(*) from (
        select 1 from jsonb_object_keys(${value}) limit ${width} + 1
      ) as ${sql.raw(`tool_output_w${depth}`)}) > ${width} then ${wide}
      else coalesce((
        select jsonb_object_agg(${k}, ${toolOutputPreviewValue(x, k, depth + 1)})
        from jsonb_each(${value}) as ${sql.raw(`tool_output_e${depth}`)}(${k}, ${x})
      ), '{}'::jsonb) end
    when 'array' then case
      when jsonb_array_length(${value}) > ${width} then ${wide}
      else coalesce((
        select jsonb_agg(${toolOutputPreviewValue(x, null, depth + 1)} order by ${o})
        from jsonb_array_elements(${value}) with ordinality as ${sql.raw(`tool_output_a${depth}`)}(${x}, ${o})
      ), '[]'::jsonb) end
    else ${value}
  end`;
}

/**
 * The bounded preview of one tool-output payload. A payload that is not an
 * object with an `output`, holds an encoded string or text that is never cut
 * (toolOutputStaysWhole), or is within
 * SESSION_EVENT_TOOL_OUTPUT_PREVIEW_MIN_BYTES, is exact. Otherwise every field but `output` is kept and the output keeps
 * its shape with long strings shortened (`shape: "structured"`). When that is
 * too wide or still exceeds the ceiling, a payload within the ceiling is exact
 * and a larger one becomes the head and tail of its output text
 * (`shape: "text"`). A payload with nothing to shorten is returned exact,
 * without a preview fact.
 *
 * Each step is fenced with offset 0 so the planner does not inline it: the
 * payload is read (detoasted) and serialized once, and the output text at
 * most once more.
 */
function toolOutputPreviewPayload(payload: SQLWrapper, staysWhole = toolOutputStaysWhole): SQL {
  const min = sql.raw(String(SESSION_EVENT_TOOL_OUTPUT_PREVIEW_MIN_BYTES));
  const max = sql.raw(String(SESSION_EVENT_TOOL_OUTPUT_PREVIEW_MAX_BYTES));
  const wide = sql.raw(`'"${TOOL_OUTPUT_PREVIEW_TOO_WIDE}"'`);
  const source = sql.raw("tool_output_source.payload");
  const output = sql.raw("tool_output_source.output");
  const structuredText = sql.raw("tool_output_structured.text");
  const flatText = sql.raw("tool_output_flat.preview");
  const fact = (shape: "structured" | "text", previewBytes: SQL) => sql`jsonb_build_object(
    'truncated', true,
    'reason', 'tool_output_preview',
    'shape', ${sql.raw(`'${shape}'`)},
    'originalBytes', tool_output_size.original_bytes,
    'previewBytes', ${previewBytes}
  )`;
  const textPreview = sql`(select jsonb_strip_nulls(jsonb_build_object(
      'id', left(${source} ->> 'id', 256),
      'name', left(${source} ->> 'name', 256),
      'toolName', left(${source} ->> 'toolName', 256),
      'status', left(${source} ->> 'status', 128),
      'error', case
        when jsonb_typeof(${source} -> 'error') = 'boolean' then ${source} -> 'error'
        when jsonb_typeof(${source} -> 'error') = 'string'
          then to_jsonb(left(${source} ->> 'error', 1024))
        when ${output} -> 'isError' = 'true'::jsonb then 'true'::jsonb
      end,
      'failed', case when jsonb_typeof(${source} -> 'failed') = 'boolean'
        then ${source} -> 'failed' end,
      'truncation', case when octet_length((${source} -> 'truncation')::text) <= 4096
        then ${source} -> 'truncation' end,
      'output', to_jsonb(${flatText}),
      'outputPreview', ${fact("text", sql`octet_length(${flatText})`)}
    ))
    from (select coalesce(
        case when jsonb_typeof(${output}) = 'string' then ${output} #>> '{}' end,
        ${output} #>> '{content,0,text}',
        ${output}::text
      ) as text offset 0) as tool_output_text,
      lateral (select ${toolOutputPreviewText(sql.raw("tool_output_text.text"))} as preview
        offset 0) as tool_output_flat)`;
  return sql`(select case
      when not tool_output_source.previewable then ${payload}
      when tool_output_size.original_bytes <= ${min} then ${source}
      when position(${wide} in ${structuredText}) = 0
        and octet_length(${structuredText}) <= ${max}
        then case when octet_length(${structuredText}) = tool_output_size.original_bytes
          then ${source}
          else tool_output_structured.payload || jsonb_build_object('outputPreview', ${fact(
            "structured",
            sql`octet_length(${structuredText})`,
          )}) end
      when tool_output_size.original_bytes <= ${max} then ${source}
      else ${textPreview}
    end
    from (select tool_output_read.payload,
        tool_output_read.payload -> 'output' as output,
        jsonb_typeof(tool_output_read.payload) = 'object'
          and (tool_output_read.payload -> 'output') is not null
          and not ${holdsEncodedString(sql.raw("tool_output_read.payload::text"))}
          and not ${staysWhole(sql.raw("tool_output_read.payload -> 'output'"))}
            as previewable
        from (select ${payload} || '{}'::jsonb as payload offset 0) as tool_output_read
        offset 0) as tool_output_source,
      lateral (select octet_length((${source})::text) as original_bytes offset 0)
        as tool_output_size,
      lateral (select tool_output_structured_value.payload,
          tool_output_structured_value.payload::text as text
        from (select case when tool_output_source.previewable
            and tool_output_size.original_bytes > ${min} then
          (${source} - 'output') || jsonb_build_object(
            'output', ${toolOutputPreviewValue(output, null, 0)}
          ) end as payload offset 0) as tool_output_structured_value
        offset 0) as tool_output_structured)`;
}

/**
 * What stays of a tool output that moves to storage: its preview, with JSON text
 * cut too (null or the whole payload when it can't be shortened).
 */
export const shortenedToolOutput = (
  source: Pick<SessionEventProjectionSource, "type" | "payload" | "payloadCodecVersion">,
): SQL => sql`(case when ${toolOutputPreviewCandidate(source)}
  then ${toolOutputPreviewPayload(source.payload, holdsPrivateKey)} end)`;

export function isToolOutputPreviewEvent(event: SessionEvent): boolean {
  return (
    event.type === "agent.toolCall.output" &&
    typeof event.payload === "object" &&
    event.payload !== null &&
    Object.prototype.hasOwnProperty.call(event.payload, "outputPreview")
  );
}

export function sessionEventProjectionSelect(
  payloadMode: SessionEventPayloadMode = "full",
  source: SessionEventProjectionSource = schema.sessionEvents,
  options: { toolOutputPreview?: boolean | undefined } = {},
) {
  const typeInvalid = sql`(
    octet_length(${source.type}) > ${SESSION_EVENT_TYPE_MAX_BYTES}
    or position(E'\\n' in ${source.type}) > 0
    or position(E'\\r' in ${source.type}) > 0
  )`;
  const clientEventIdInvalid = sql`(
    ${source.clientEventId} is not null
    and octet_length(${source.clientEventId})
      > ${SESSION_EVENT_CLIENT_EVENT_ID_MAX_BYTES}
  )`;
  const turnAssociationInvalid = sql`(
    ${source.turnAssociation} is not null
    and ${source.turnAssociation} not in (
      'current', 'late_rejected', 'duplicate'
    )
  )`;
  const duplicateReasonInvalid = sql`(
    ${source.duplicateReason} is not null
    and octet_length(${source.duplicateReason})
      > ${SESSION_EVENT_DUPLICATE_REASON_MAX_BYTES}
  )`;
  const envelopeInvalid = sql`(
    ${typeInvalid} or ${clientEventIdInvalid}
    or ${turnAssociationInvalid} or ${duplicateReasonInvalid}
  )`;
  const projectedType = sql<string>`case
    when ${typeInvalid} then 'session.event.envelope_omitted'
    else ${source.type}
  end`;
  const projectedClientEventId = sql<string | null>`case
    when ${clientEventIdInvalid} then left(${source.clientEventId}, 256)
    else ${source.clientEventId}
  end`;
  const projectedTurnAssociation = sql<string | null>`case
    when ${turnAssociationInvalid} then null
    else ${source.turnAssociation}
  end`;
  const projectedDuplicateReason = sql<string | null>`case
    when ${duplicateReasonInvalid} then left(${source.duplicateReason}, 1024)
    else ${source.duplicateReason}
  end`;
  const projectedEnvelopeFields = sql`(
    '[]'::jsonb
    || case when ${typeInvalid} then jsonb_build_array(jsonb_build_object(
      'field', 'type',
      'originalBytes', octet_length(${source.type}),
      'deliveredBytes', octet_length(${projectedType})
    )) else '[]'::jsonb end
    || case when ${clientEventIdInvalid} then jsonb_build_array(jsonb_build_object(
      'field', 'clientEventId',
      'originalBytes', octet_length(${source.clientEventId}),
      'deliveredBytes', octet_length(${projectedClientEventId})
    )) else '[]'::jsonb end
    || case when ${turnAssociationInvalid} then jsonb_build_array(jsonb_build_object(
      'field', 'turnAssociation',
      'originalBytes', octet_length(${source.turnAssociation}),
      'deliveredBytes', 0
    )) else '[]'::jsonb end
    || case when ${duplicateReasonInvalid} then jsonb_build_array(jsonb_build_object(
      'field', 'duplicateReason',
      'originalBytes', octet_length(${source.duplicateReason}),
      'deliveredBytes', octet_length(${projectedDuplicateReason})
    )) else '[]'::jsonb end
  )`;
  const marker = storedPayloadMarker(source);
  const shortened = sql`(${source.payload} - ${sql.raw(`'${STORED_PAYLOAD_KEY}'`)})`;
  const projectedPayload = sql<unknown>`case
    when ${envelopeInvalid} then jsonb_build_object(
      'preview', '[legacy event envelope normalized at bounded database read boundary]',
      'originalEventBytes', octet_length(row_to_json(${schema.sessionEvents})::text),
      'originalType', left(${source.type}, 64),
      'envelopeProjection', jsonb_build_object(
        'truncated', true,
        'surface', 'database_read_projection',
        'fields', ${projectedEnvelopeFields}
      ),
      'fullEvidence', jsonb_build_object('available', false, 'reason', 'not_retained')
    )
    else opengeni_private.project_session_event_payload(${source.payload})
  end`;
  const projectedPayloadBytes = sql<number>`octet_length((${projectedPayload})::text)`;
  // Full reads stay exact for every ordinary row. A row whose canonical JSON
  // exceeds the read ceiling (only possible for rows written before tool output
  // was bounded at write time) is replaced in SQL by an explicit head preview,
  // so the API never materializes it. The cheap stored-size test comes first:
  // a row stored compressed in at most 16 KiB cannot expand past the ceiling.
  const fullPayloadOversized = sql`(
    pg_column_size(${source.payload}) > 16384
    and octet_length((${source.payload})::text) > ${SESSION_EVENT_FULL_READ_MAX_PAYLOAD_BYTES}
  )`;
  const fullPayloadPreview = sql`left(
    coalesce(
      case when jsonb_typeof(${source.payload} -> 'output') = 'string'
        then ${source.payload} ->> 'output' end,
      ${source.payload} #>> '{output,content,0,text}',
      (${source.payload} -> 'output')::text,
      (${source.payload})::text
    ),
    ${SESSION_EVENT_FULL_READ_PREVIEW_CHARS}
  )`;
  const fullPayload = sql<unknown>`case
    when ${fullPayloadOversized} then jsonb_strip_nulls(jsonb_build_object(
      'id', left(${source.payload} ->> 'id', 256),
      'name', left(coalesce(${source.payload} ->> 'name', ${source.payload} ->> 'toolName'), 256),
      'status', left(${source.payload} ->> 'status', 128),
      'error', case when jsonb_typeof(${source.payload} -> 'error') = 'boolean'
        then ${source.payload} -> 'error' end,
      'isError', case when jsonb_typeof(${source.payload} #> '{output,isError}') = 'boolean'
        then ${source.payload} #> '{output,isError}' end,
      'preview', ${fullPayloadPreview} || '…[rest of this oversized event omitted at the history read boundary]',
      'truncation', jsonb_build_object(
        'truncated', true,
        'surface', 'database_read_projection',
        'reason', 'payload_bytes_exceeded',
        'originalBytes', octet_length((${source.payload})::text),
        'deliveredBytes', octet_length(${fullPayloadPreview}),
        'omittedBytes', octet_length((${source.payload})::text) - octet_length(${fullPayloadPreview}),
        'estimatedOriginalTokens', ceil(octet_length((${source.payload})::text) / 4.0)::integer,
        'estimatedDeliveredTokens', ceil(octet_length(${fullPayloadPreview}) / 4.0)::integer,
        'fullEvidence', jsonb_build_object('available', false, 'reason', 'oversized'),
        'details', jsonb_build_array(jsonb_build_object(
          'path', '$',
          'kind', 'object',
          'originalBytes', octet_length((${source.payload})::text)
        ))
      )
    ))
    ${
      // What is left of an output in storage is this preview already. JSON that
      // could not stay readable is put back first, since a preview never cuts it.
      options.toolOutputPreview
        ? sql`when ${source.type} = 'agent.toolCall.output' and ${marker} is not null
              and ${marker} -> 'json' is null
            then ${shortened}
          when ${toolOutputPreviewCandidate(source)} then ${toolOutputPreviewPayload(source.payload)}`
        : sql``
    }
    else ${source.payload}
  end`;
  const selectedPayload =
    payloadMode === "full"
      ? fullPayload
      : payloadMode === "none"
        ? sql<unknown>`jsonb_build_object(
          '_monitoring', jsonb_build_object(
            'payloadMode', 'none',
            'payloadOmitted', true,
            'projectedPayloadBytes',
              coalesce((${marker} ->> 'bytes')::bigint, ${projectedPayloadBytes})
          )
        )`
        : sql<unknown>`case
          when ${marker} is not null then case
            when octet_length(${shortened}::text) <= 4096 then ${shortened} else '{}'::jsonb end
            || jsonb_build_object('_monitoring', jsonb_build_object(
              'payloadMode', 'summary',
              'payloadTruncated', true,
              'projectedPayloadBytes', (${marker} ->> 'bytes')::bigint,
              'fullForensicPayload', 'request payloadMode=full explicitly'
            ))
            || case when octet_length(${shortened}::text) <= 4096 then '{}'::jsonb
              else jsonb_build_object('preview', left(${shortened}::text, 2048)) end
          when ${projectedPayloadBytes} <= 4096 then ${projectedPayload}
          else jsonb_build_object(
            '_monitoring', jsonb_build_object(
              'payloadMode', 'summary',
              'payloadTruncated', true,
              'projectedPayloadBytes', ${projectedPayloadBytes},
              'fullForensicPayload', 'request payloadMode=full explicitly'
            ),
            'preview', left((${projectedPayload})::text, 2048)
          )
        end`;

  return {
    id: sql<string>`${source.id}`.as("id"),
    workspaceId: sql<string>`${source.workspaceId}`.as("workspace_id"),
    sessionId: sql<string>`${source.sessionId}`.as("session_id"),
    sequence: sql<number>`${source.sequence}`.as("sequence"),
    type:
      payloadMode === "full" ? sql<string>`${source.type}`.as("type") : projectedType.as("type"),
    payload: selectedPayload.as("payload"),
    payloadCodecVersion:
      payloadMode === "full"
        ? sql<number | null>`case when ${fullPayloadOversized} then null
            else ${source.payloadCodecVersion} end`.as("payload_codec_version")
        : payloadMode === "none"
          ? sql<number | null>`null`.as("payload_codec_version")
          : // A summary keeps short strings exactly as stored, so the reader
            // must still decode them. A preview it builds never decodes: the
            // decoder only accepts a whole encoded string.
            sql<number | null>`${source.payloadCodecVersion}`.as("payload_codec_version"),
    occurredAt: sql<Date>`${source.occurredAt}`.as("occurred_at"),
    clientEventId:
      payloadMode === "full"
        ? sql<string | null>`${source.clientEventId}`.as("client_event_id")
        : projectedClientEventId.as("client_event_id"),
    turnId: sql<string | null>`${source.turnId}`.as("turn_id"),
    turnGeneration: sql<number | null>`${source.turnGeneration}`.as("turn_generation"),
    turnAttemptId: sql<string | null>`${source.turnAttemptId}`.as("turn_attempt_id"),
    turnAssociation:
      payloadMode === "full"
        ? sql<string | null>`${source.turnAssociation}`.as("turn_association")
        : projectedTurnAssociation.as("turn_association"),
    duplicateOfEventId: sql<string | null>`${source.duplicateOfEventId}`.as(
      "duplicate_of_event_id",
    ),
    duplicateReason:
      payloadMode === "full"
        ? sql<string | null>`${source.duplicateReason}`.as("duplicate_reason")
        : projectedDuplicateReason.as("duplicate_reason"),
    payloadReadBounded:
      payloadMode === "full"
        ? sql<boolean>`coalesce(${fullPayloadOversized}, false)`.as("payload_read_bounded")
        : sql<boolean>`false`.as("payload_read_bounded"),
  };
}
