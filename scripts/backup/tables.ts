import { Writable } from "node:stream";
import { quoted, type OrderedTable } from "./config";

/**
 * The `.tables` file is psql input: for each ordered table, a `COPY ... FROM
 * stdin;` line, its rows in COPY text format in key order, and a `\.` line.
 * Restore loads it after the archive's data and before its indexes and
 * constraints, in the same transaction.
 */

/** Session settings that make COPY text output match pg_dump's. */
const formatSettings = [
  "SET row_security = off;",
  "SET DateStyle = ISO;",
  "SET IntervalStyle = postgres;",
  "SET extra_float_digits = 3;",
  "SELECT set_config(name, '0', false) FROM pg_settings WHERE name IN ('statement_timeout', 'lock_timeout', 'idle_in_transaction_session_timeout', 'transaction_timeout') \\g /dev/null",
  "SELECT pg_encoding_to_char(encoding) AS encoding FROM pg_database WHERE datname = current_database() \\gset",
  "SET client_encoding = :'encoding';",
];
/** Rows read in key order from an index; a full sort would spill the table to disk. */
const readSettings = [
  "SET synchronize_seqscans = off;",
  "SET enable_seqscan = off;",
  "SET enable_sort = off;",
];

function inSnapshot(snapshot: string): string[] {
  if (!/^[0-9A-F]+-[0-9A-F]+-[0-9]+$/.test(snapshot)) throw Error("Invalid snapshot identifier");
  return [
    "BEGIN ISOLATION LEVEL REPEATABLE READ, READ ONLY;",
    `SET TRANSACTION SNAPSHOT '${snapshot}';`,
    ...formatSettings,
  ];
}

/**
 * Fail at once instead of waiting when DDL is queued on the table. The run's
 * held transaction already holds ACCESS SHARE, so only a queued ACCESS
 * EXCLUSIVE request (a migration) can refuse this, and that request waits for
 * the held transaction: waiting here would block the run, the migration and
 * every later query on the table indefinitely. Failing ends the run, which
 * releases the held transaction and lets the migration proceed.
 */
function lockNow(tables: string[]): string {
  return `LOCK TABLE ${tables.map((table) => `ONLY ${quoted(table)}`).join(", ")} IN ACCESS SHARE MODE NOWAIT;`;
}

/** Text in the database's encoding as hex, so the plan's output is plain ASCII. */
function hex(expression: string): string {
  return `encode(convert_to(${expression}, :'encoding'), 'hex')`;
}

/** At least this many key ranges per stream, so the last ranges finish close together. */
export const RANGES_PER_STREAM = 16;
/**
 * Table bytes (heap and TOAST, compressed) per key range. A waiting range's
 * rows (about two to three times this as COPY text) then usually fit in the
 * runner's buffer, so it finishes while an earlier range streams.
 */
export const RANGE_TABLE_BYTES = 12 * 1024 * 1024;
const MAX_RANGES = 50_000;
/** Sampled rows per range boundary. */
const SAMPLE_PER_RANGE = 20;
/**
 * The plan's output limit. Each table's line gets an equal share; a table
 * whose boundaries would exceed it (very long key values) is read in one
 * stream instead.
 */
export const PLAN_OUTPUT_LIMIT = 64 * 1024 * 1024;
/** Why a table is read in one stream although `streams` is above one. */
const SINGLE_REASONS = {
  nullable: "a key column allows NULL",
  size: "its sampled boundaries are too large for the plan",
  empty: "its sample found no boundaries",
  lossy: "a sampled boundary does not read back as the same key value",
} as const;
export type SingleReason = keyof typeof SINGLE_REASONS;
export function singleReason(reason: SingleReason): string {
  return SINGLE_REASONS[reason];
}

/**
 * A psql script (run with -X -q -A -t -v ON_ERROR_STOP=1) that prints, from
 * the exported snapshot, the stream's encoding line and then one ASCII JSON
 * line per ordered table: its stored columns and, with `streams` above one,
 * its key columns' types and range boundaries at sampled key values (a page
 * sample, so it reads little). Names and values are hex of their bytes in the
 * database's encoding, so no character is decoded or re-encoded on the way.
 */
export function planScript(snapshot: string, tables: OrderedTable[], streams: number): string {
  if (!Number.isSafeInteger(streams) || streams < 1) throw Error("Invalid streams");
  const lines = [
    ...inSnapshot(snapshot),
    "SELECT 'SET client_encoding = ' || quote_literal(:'encoding') || ';';",
    ...(tables.length > 0 ? [lockNow(tables.map((t) => t.table))] : []),
  ];
  const budget = Math.floor(PLAN_OUTPUT_LIMIT / (tables.length + 1)) - 1024;
  for (const { table, key } of tables) {
    const name = quoted(table);
    const names = key.map((column) => `'${column}'`).join(", ");
    // Generated columns are not stored, as in pg_dump.
    lines.push(
      `SELECT ${hex("string_agg(quote_ident(attname), ', ' ORDER BY attnum)")} AS columns FROM pg_attribute WHERE attrelid = '${name}'::regclass AND attnum > 0 AND NOT attisdropped AND attgenerated = '' \\gset`,
      // Whether the key identifies each row: a unique, non-partial index on
      // NOT NULL columns that are all in the key.
      // Otherwise rows with equal keys may come out in any order, run to run.
      `SELECT EXISTS (SELECT 1 FROM pg_index i WHERE i.indrelid = '${name}'::regclass AND i.indisunique AND i.indpred IS NULL AND i.indexprs IS NULL AND (SELECT bool_and(a.attname IN (${names}) AND a.attnotnull) FROM unnest(i.indkey::int2[]) WITH ORDINALITY u(attnum, n) JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = u.attnum WHERE u.n <= i.indnkeyatts)) AS unique_key \\gset`,
    );
    if (streams === 1) {
      lines.push(
        `SELECT json_build_object('columns', :'columns', 'types', '[]'::json, 'bounds', '[]'::json, 'unique', :'unique_key'::boolean, 'single', NULL)::text;`,
      );
      continue;
    }
    const columns = key.map(quoted).join(", ");
    // A boundary is the key columns' text forms; range reads cast them back to
    // the columns' types and compare the key as a row, which a btree index on
    // the key's leading columns can serve. Configured key names are lower
    // case, so the quoted upper-case "R" and "N" never collide with them.
    // Types keep their modifiers: a bare character or bit cast would cut
    // character(2) or bit(3) values to one character and reorder the ranges.
    // Each boundary must also read back equal to the sampled key, or the table
    // is read in one stream; the session's client encoding is the database's,
    // so the type names below reach the server byte for byte.
    const readBack = key.map((column, k) => `${quoted(column)}::text::${typeVariable(k)}`);
    lines.push(
      `SELECT count(*) = ${key.length} AS split FROM pg_attribute WHERE attrelid = '${name}'::regclass AND attnum > 0 AND NOT attisdropped AND attnotnull AND attname IN (${names}) \\gset`,
      "\\if :split",
      `SELECT coalesce(jsonb_agg(${hex("format_type(atttypid, atttypmod)")} ORDER BY array_position(ARRAY[${names}]::name[], attname)), '[]'::jsonb) AS types FROM pg_attribute WHERE attrelid = '${name}'::regclass AND attnum > 0 AND NOT attisdropped AND attname IN (${names}) \\gset`,
      ...key.map(
        (column, k) =>
          `SELECT format_type(atttypid, atttypmod) AS ${typeVariable(k).slice(1)} FROM pg_attribute WHERE attrelid = '${name}'::regclass AND attnum > 0 AND NOT attisdropped AND attname = '${column}' \\gset`,
      ),
      // Range count from the table's size; sample enough rows for that many boundaries.
      `SELECT ranges, least(100, greatest(0.0001, 100.0 * ranges * ${SAMPLE_PER_RANGE} / greatest(reltuples, relpages * 10, 1))) AS sample FROM (SELECT greatest(${streams * RANGES_PER_STREAM}, least(${MAX_RANGES}, ceil(pg_table_size(oid) / ${RANGE_TABLE_BYTES}.0)))::integer AS ranges, reltuples, relpages FROM pg_class WHERE oid = '${name}'::regclass) sized \\gset`,
      `SELECT coalesce(jsonb_agg(jsonb_build_array(${key.map((column) => hex(`${quoted(column)}::text`)).join(", ")}) ORDER BY "R"), '[]'::jsonb) AS bounds, coalesce(bool_and(ROW(${readBack.join(", ")}) IS NOT DISTINCT FROM ROW(${columns})), true) AS exact FROM (SELECT ${columns}, row_number() OVER (ORDER BY ${columns}) AS "R", count(*) OVER () AS "N" FROM ONLY ${name} TABLESAMPLE SYSTEM (:sample) REPEATABLE (0)) sampled WHERE "R" % greatest("N" / :ranges, 1) = 0 \\gset`,
      // Bound the plan's size: a table over its share is read in one stream.
      `SELECT octet_length(:'bounds') + octet_length(:'types') + octet_length(:'columns') > ${budget} AS oversized, CASE WHEN :'bounds' = '[]' THEN 'empty' ELSE '' END AS single \\gset`,
      "\\if :oversized",
      "SELECT '[]' AS bounds, '[]' AS types, 'size' AS single \\gset",
      "\\endif",
      "\\if :exact",
      "\\else",
      "SELECT '[]' AS bounds, '[]' AS types, 'lossy' AS single \\gset",
      "\\endif",
      "\\else",
      "SELECT '[]' AS bounds, '[]' AS types, 'nullable' AS single \\gset",
      "\\endif",
      // jsonb prints on one line.
      `SELECT json_build_object('columns', :'columns', 'types', :'types'::jsonb, 'bounds', :'bounds'::jsonb, 'unique', :'unique_key'::boolean, 'single', nullif(:'single', ''))::text;`,
    );
  }
  lines.push("COMMIT;", "");
  return lines.join("\n");
}

/** The psql variable holding key column `k`'s type name, with its modifier. */
function typeVariable(k: number): string {
  return `:key_type_${k}`;
}

export type TablePlan = {
  table: string;
  key: string[];
  /** The database's encoding; names and values below are bytes in it. */
  encoding: string;
  /** The stored columns, as a quoted SQL list. */
  columns: Buffer;
  /** The key columns' types, as SQL type names; empty when not split. */
  types: Buffer[];
  /** Range boundaries in key order: each key column's text form. */
  bounds: Buffer[][];
  /** The key identifies each row, so the stored order is the same every run. */
  unique: boolean;
  /** Why the table is read in one stream although `streams` is above one. */
  single: SingleReason | null;
};

const HEX = /^(?:[0-9a-f]{2})*$/;
function bytes(value: unknown, what: string): Buffer {
  if (typeof value !== "string" || !HEX.test(value)) throw Error(`Unexpected ${what}`);
  return Buffer.from(value, "hex");
}

/** The plan script's output: the stream's header line and each table's plan. */
export function parsePlan(
  output: string,
  tables: OrderedTable[],
): { header: string; plans: TablePlan[] } {
  // Every name and value is hex: any other byte means the output is not the plan's.
  if (!/^[\x20-\x7e\n]*$/.test(output)) throw Error("The ordered tables plan is not plain ASCII");
  const lines = output.split("\n").filter((line) => line.length > 0);
  if (lines.length !== tables.length + 1) throw Error("Unexpected ordered tables plan");
  const header = lines[0]!;
  const encoding = /^SET client_encoding = '([A-Za-z0-9_]+)';$/.exec(header)?.[1];
  if (!encoding) throw Error("The ordered tables plan has no encoding header");
  const plans = tables.map(({ table, key }, i) => {
    const parsed = JSON.parse(lines[i + 1]!) as {
      columns?: unknown;
      types?: unknown;
      bounds?: unknown;
      unique?: unknown;
      single?: unknown;
    };
    const columns = bytes(parsed.columns, `columns for ${table}`);
    if (columns.length === 0 || columns.includes(0x0a) || columns.includes(0x0d))
      throw Error(`Unexpected columns for ${table}`);
    if (!Array.isArray(parsed.types) || !Array.isArray(parsed.bounds))
      throw Error(`Unexpected bounds for ${table}`);
    const types = parsed.types.map((type) => bytes(type, `key types for ${table}`));
    if (types.some((type) => type.length === 0 || type.includes(0x0a) || type.includes(0x0d)))
      throw Error(`Unexpected key types for ${table}`);
    const all = parsed.bounds.map((bound) => {
      if (!Array.isArray(bound) || bound.length !== key.length)
        throw Error(`Unexpected bounds for ${table}`);
      return bound.map((value) => bytes(value, `bounds for ${table}`));
    });
    if (all.length > 0 && types.length !== key.length)
      throw Error(`Unexpected key types for ${table}`);
    if (typeof parsed.unique !== "boolean") throw Error(`Unexpected key uniqueness for ${table}`);
    const single = parsed.single;
    if (single !== null && !(typeof single === "string" && Object.hasOwn(SINGLE_REASONS, single)))
      throw Error(`Unexpected stream count for ${table}`);
    // Equal sampled keys give equal boundaries; an empty range adds nothing.
    const same = (a: Buffer[], b: Buffer[]) => a.every((value, k) => value.equals(b[k]!));
    const bounds = all.filter((bound, at) => at === 0 || !same(bound, all[at - 1]!));
    return {
      table,
      key,
      encoding,
      columns,
      types,
      bounds,
      unique: parsed.unique,
      single: single as SingleReason | null,
    };
  });
  return { header, plans };
}

/** SQL from text and bytes in the database's encoding. */
function sql(parts: (string | Buffer)[]): Buffer {
  return Buffer.concat(parts.map((part) => (Buffer.isBuffer(part) ? part : Buffer.from(part))));
}

/**
 * One psql script per key range of a table, each reading its rows in key
 * order from the snapshot. The ranges cover the whole key space without
 * overlap: below the first boundary, between consecutive boundaries, and from
 * the last boundary up (with every key column NOT NULL, each row is in exactly
 * one). Joined in order, their outputs are the table's rows in key order.
 * A boundary's values are cast back from their bytes in the database's
 * encoding, which the script's session also uses.
 */
export function rangeScripts(snapshot: string, plan: TablePlan): Buffer[] {
  const name = quoted(plan.table);
  const key = `(${plan.key.map(quoted).join(", ")})`;
  const row = (bound: Buffer[]): (string | Buffer)[] => [
    "(",
    ...bound.flatMap((value, k) => [
      ...(k > 0 ? [", "] : []),
      `convert_from(decode('${value.toString("hex")}', 'hex'), '${plan.encoding}')::`,
      plan.types[k]!,
    ]),
    ")",
  ];
  const edges = [undefined, ...plan.bounds, undefined];
  const scripts: Buffer[] = [];
  for (let i = 0; i + 1 < edges.length; i++) {
    const lower = edges[i],
      upper = edges[i + 1];
    const where: (string | Buffer)[][] = [
      ...(lower === undefined ? [] : [[`${key} >= `, ...row(lower)]]),
      ...(upper === undefined ? [] : [[`${key} < `, ...row(upper)]]),
    ];
    scripts.push(
      sql([
        [...inSnapshot(snapshot), lockNow([plan.table]), ...readSettings, ""].join("\n"),
        // Only the table's own rows: inheritance children and partitions are
        // tables of their own, whose rows stay in the archive.
        "COPY (SELECT ",
        plan.columns,
        ` FROM ONLY ${name}`,
        ...where.flatMap((condition, k) => [k === 0 ? " WHERE " : " AND ", ...condition]),
        ` ORDER BY ${plan.key.map(quoted).join(", ")}) TO STDOUT;\n`,
        "COMMIT;\n",
      ]),
    );
  }
  return scripts;
}

/** The lines around a table's rows in the `.tables` stream. */
export function tableLines(plan: TablePlan): { start: Buffer; end: Buffer } {
  return {
    start: sql([`COPY ${quoted(plan.table)} (`, plan.columns, ") FROM stdin;\n"]),
    end: Buffer.from("\\.\n"),
  };
}

const END = Buffer.from("\\.\n");
const MAX_LINE = 1024 * 1024;

/**
 * Check a `.tables` stream as it passes: a header, then for each table a COPY
 * line, rows and an end-of-data line, and nothing after. COPY text format
 * escapes backslashes in values, so a line that is exactly `\.` only ever ends
 * a table's rows. With `expected`, the tables must be exactly those, in order.
 */
export function tablesCheck(expected?: string[]): Writable {
  let state: "header" | "between" | "rows" = "header";
  let pending: Buffer = Buffer.alloc(0);
  // In rows, whether `pending` starts inside a line whose start was dropped.
  let midLine = false;
  const seen: string[] = [];
  const control = (line: string) => {
    if (state === "header") {
      if (!/^SET client_encoding = '[A-Za-z0-9_]+';$/.test(line))
        throw Error("The ordered tables stream has no encoding header");
      state = "between";
      return;
    }
    const copy = /^COPY "([a-z_][a-z0-9_]*)"\."([a-z_][a-z0-9_]*)" \(.+\) FROM stdin;$/.exec(line);
    if (!copy) throw Error("Unexpected line in the ordered tables stream");
    const table = `${copy[1]}.${copy[2]}`;
    if (expected && expected[seen.length] !== table)
      throw Error(`Unexpected ordered table ${table}`);
    seen.push(table);
    state = "rows";
  };
  const consume = (final: boolean) => {
    let at = 0;
    while (at < pending.length) {
      if (state === "rows") {
        // Find a line that is exactly `\.`.
        let search = at;
        let found = -1;
        for (;;) {
          const index = pending.indexOf(END, search);
          if (index < 0) break;
          if (index === at ? !midLine : pending[index - 1] === 0x0a) {
            found = index;
            break;
          }
          search = index + 1;
        }
        if (found < 0) {
          // Rows are not kept: only a partial line that may still become `\.`.
          const lastNewline = pending.lastIndexOf(0x0a);
          const startsLine = lastNewline >= at || !midLine;
          const tail = lastNewline >= at ? lastNewline + 1 : at;
          if (startsLine && pending.length - tail <= 2) {
            at = tail;
            midLine = false;
          } else {
            at = pending.length;
            midLine = true;
          }
          break;
        }
        at = found + END.length;
        midLine = false;
        state = "between";
        continue;
      }
      const end = pending.indexOf(0x0a, at);
      if (end < 0) break;
      control(pending.subarray(at, end).toString("utf8"));
      at = end + 1;
    }
    pending = pending.subarray(at);
    if (state !== "rows" && pending.length > MAX_LINE)
      throw Error("Overlong line in the ordered tables stream");
    if (final) {
      if (pending.length > 0 || state !== "between")
        throw Error("The ordered tables stream is truncated");
      if (expected && seen.length !== expected.length)
        throw Error("The ordered tables stream is missing tables");
    }
  };
  return new Writable({
    write(chunk: Buffer, _encoding, callback) {
      try {
        pending = pending.length === 0 ? chunk : Buffer.concat([pending, chunk]);
        consume(false);
        callback();
      } catch (error) {
        callback(error as Error);
      }
    },
    final(callback) {
      try {
        consume(true);
        callback();
      } catch (error) {
        callback(error as Error);
      }
    },
  });
}
