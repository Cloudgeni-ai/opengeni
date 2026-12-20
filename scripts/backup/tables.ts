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
 * A psql script (run with -X -q -A -t -v ON_ERROR_STOP=1) that prints, from
 * the exported snapshot, the stream's encoding line and then one JSON line per
 * ordered table: its stored columns and, for a table read in several streams,
 * range boundaries at sampled key values (a page sample, so it reads little).
 */
export function planScript(snapshot: string, tables: OrderedTable[]): string {
  const lines = [
    ...inSnapshot(snapshot),
    "SELECT 'SET client_encoding = ' || quote_literal(:'encoding') || ';';",
  ];
  for (const { table, key, streams = 1 } of tables) {
    const name = quoted(table);
    // Generated columns are not stored, as in pg_dump.
    lines.push(
      `SELECT string_agg(quote_ident(attname), ', ' ORDER BY attnum) AS columns FROM pg_attribute WHERE attrelid = '${name}'::regclass AND attnum > 0 AND NOT attisdropped AND attgenerated = '' \\gset`,
      // Whether the key identifies each row: a unique, non-partial index on
      // NOT NULL columns that are all in the key.
      // Otherwise rows with equal keys may come out in any order, run to run.
      `SELECT EXISTS (SELECT 1 FROM pg_index i WHERE i.indrelid = '${name}'::regclass AND i.indisunique AND i.indpred IS NULL AND i.indexprs IS NULL AND (SELECT bool_and(a.attname IN (${key.map((column) => `'${column}'`).join(", ")}) AND a.attnotnull) FROM unnest(i.indkey::int2[]) WITH ORDINALITY u(attnum, n) JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = u.attnum WHERE u.n <= i.indnkeyatts)) AS unique_key \\gset`,
    );
    if (streams === 1) {
      lines.push(
        `SELECT json_build_object('columns', :'columns', 'bounds', '[]'::json, 'unique', :'unique_key'::boolean)::text;`,
      );
      continue;
    }
    const columns = key.map(quoted).join(", ");
    // A boundary is a row constructor of typed literals, compared with the key
    // as a row, which a btree index on the key's leading columns can serve.
    const literal = key
      .map(
        (column) =>
          `quote_literal(${quoted(column)}::text) || '::' || pg_typeof(${quoted(column)})::text`,
      )
      .join(" || ', ' || ");
    lines.push(
      `SELECT count(*) = ${key.length} AS split FROM pg_attribute WHERE attrelid = '${name}'::regclass AND attnum > 0 AND NOT attisdropped AND attnotnull AND attname IN (${key.map((column) => `'${column}'`).join(", ")}) \\gset`,
      "\\if :split",
      // Range count from the table's size; sample enough rows for that many boundaries.
      `SELECT ranges, least(100, greatest(0.0001, 100.0 * ranges * ${SAMPLE_PER_RANGE} / greatest(reltuples, relpages * 10, 1))) AS sample FROM (SELECT greatest(${streams * RANGES_PER_STREAM}, least(${MAX_RANGES}, ceil(pg_table_size(oid) / ${RANGE_TABLE_BYTES}.0)))::integer AS ranges, reltuples, relpages FROM pg_class WHERE oid = '${name}'::regclass) sized \\gset`,
      `SELECT coalesce(jsonb_agg(bound ORDER BY rank), '[]'::jsonb) AS bounds FROM (SELECT rank, '(' || ${literal} || ')' AS bound FROM (SELECT ${columns}, row_number() OVER (ORDER BY ${columns}) AS rank, count(*) OVER () AS total FROM ONLY ${name} TABLESAMPLE SYSTEM (:sample) REPEATABLE (0)) sampled WHERE rank % greatest(total / :ranges, 1) = 0) chosen \\gset`,
      "\\else",
      "SELECT '[]' AS bounds \\gset",
      "\\endif",
      // jsonb prints on one line.
      `SELECT json_build_object('columns', :'columns', 'bounds', :'bounds'::jsonb, 'unique', :'unique_key'::boolean)::text;`,
    );
  }
  lines.push("COMMIT;", "");
  return lines.join("\n");
}

export type TablePlan = {
  table: string;
  key: string[];
  columns: string;
  bounds: string[];
  /** The key identifies each row, so the stored order is the same every run. */
  unique: boolean;
};

/** The plan script's output: the stream's header line and each table's plan. */
export function parsePlan(
  output: string,
  tables: OrderedTable[],
): { header: string; plans: TablePlan[] } {
  const lines = output.split("\n").filter((line) => line.length > 0);
  if (lines.length !== tables.length + 1) throw Error("Unexpected ordered tables plan");
  const header = lines[0]!;
  if (!/^SET client_encoding = '[A-Za-z0-9_]+';$/.test(header))
    throw Error("The ordered tables plan has no encoding header");
  const plans = tables.map(({ table, key }, i) => {
    const parsed = JSON.parse(lines[i + 1]!) as {
      columns?: unknown;
      bounds?: unknown;
      unique?: unknown;
    };
    if (typeof parsed.columns !== "string" || !parsed.columns || parsed.columns.includes("\n"))
      throw Error(`Unexpected columns for ${table}`);
    // Boundaries are quote_literal() text from the snapshot itself.
    if (!Array.isArray(parsed.bounds) || !parsed.bounds.every((b) => typeof b === "string" && b))
      throw Error(`Unexpected bounds for ${table}`);
    if (typeof parsed.unique !== "boolean") throw Error(`Unexpected key uniqueness for ${table}`);
    // Equal sampled keys give equal boundaries; an empty range adds nothing.
    const bounds = (parsed.bounds as string[]).filter(
      (b, at, all) => at === 0 || b !== all[at - 1],
    );
    return { table, key, columns: parsed.columns, bounds, unique: parsed.unique };
  });
  return { header, plans };
}

/**
 * One psql script per key range of a table, each reading its rows in key
 * order from the snapshot. The ranges cover the whole key space without
 * overlap: below the first boundary, between consecutive boundaries, and from
 * the last boundary up (with every key column NOT NULL, each row is in exactly
 * one). Joined in order, their outputs are the table's rows in key order.
 */
export function rangeScripts(snapshot: string, plan: TablePlan): string[] {
  const name = quoted(plan.table);
  const key = `(${plan.key.map(quoted).join(", ")})`;
  const edges = [undefined, ...plan.bounds, undefined];
  const scripts: string[] = [];
  for (let i = 0; i + 1 < edges.length; i++) {
    const lower = edges[i],
      upper = edges[i + 1];
    const where = [
      ...(lower === undefined ? [] : [`${key} >= ${lower}`]),
      ...(upper === undefined ? [] : [`${key} < ${upper}`]),
    ];
    scripts.push(
      [
        ...inSnapshot(snapshot),
        ...readSettings,
        // Only the table's own rows: inheritance children and partitions are
        // tables of their own, whose rows stay in the archive.
        `COPY (SELECT ${plan.columns} FROM ONLY ${name}${where.length ? ` WHERE ${where.join(" AND ")}` : ""} ORDER BY ${plan.key.map(quoted).join(", ")}) TO STDOUT;`,
        "COMMIT;",
        "",
      ].join("\n"),
    );
  }
  return scripts;
}

/** The lines around a table's rows in the `.tables` stream. */
export function tableLines(plan: TablePlan): { start: string; end: string } {
  return { start: `COPY ${quoted(plan.table)} (${plan.columns}) FROM stdin;\n`, end: "\\.\n" };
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
