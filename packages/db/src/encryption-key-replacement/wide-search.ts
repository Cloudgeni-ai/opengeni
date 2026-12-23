/**
 * The search before the old key is removed: every text and JSON column of
 * every table, including those the command doesn't know, for anything that
 * reads like an encrypted value. Each hit is tried with both keys, so ordinary
 * text about encrypted values isn't a finding.
 *
 * It reads a table by page ranges, sizes each range to about half a second and
 * rests as long as it worked, so a busy database keeps its room. A row that
 * moves to an earlier page while the search runs can be passed over; the
 * known columns don't depend on this search.
 */
import type postgres from "postgres";
import type { EnvironmentsEncryptionKeyring } from "@opengeni/config";
import { ENCRYPTED_COLUMNS, ENCRYPTED_VALUE_PATTERN } from "./registry";
import { addRow, primaryKeyColumns, readStoredValue, rowList, type RowList } from "./stored-values";
import { inTableBatch, pause, quoted, type Relation, type Rights } from "./tables";

const FIRST_PAGES = 32;
const MAX_PAGES = 8_192;
const TARGET_MS = 500;

export type FoundColumn = {
  column: string;
  /** Values still under the previous key, outside the known columns. */
  left: RowList;
  /** Values that may need the previous key: it isn't configured, or the row it belongs to is needed. */
  unknown: RowList;
};

export type WideSearchOptions = {
  pauseMs: number;
  /** `table` or `schema.table` to continue from. */
  fromTable?: string;
  progress?: (message: string) => void;
};

export async function searchEveryColumn(
  sql: postgres.Sql,
  rights: Rights,
  keyring: EnvironmentsEncryptionKeyring,
  relations: readonly Relation[],
  options: WideSearchOptions,
): Promise<{ tables: number; columns: number; found: FoundColumn[] }> {
  const known = new Set(
    ENCRYPTED_COLUMNS.filter((each) => each.kind === "browser_state_key").map(
      (each) => `${each.table}.${each.column}`,
    ),
  );
  let start = 0;
  if (options.fromTable) {
    start = relations.findIndex(
      (each) =>
        each.name === options.fromTable || `${each.schema}.${each.name}` === options.fromTable,
    );
    if (start < 0) throw new Error(`There is no table ${options.fromTable} to continue from`);
  }
  const found = new Map<string, FoundColumn>();
  let tables = 0;
  let columnCount = 0;
  for (const [index, relation] of relations.entries()) {
    if (index < start) continue;
    const columns = await sql<{ name: string }[]>`
      select a.attname as name from pg_attribute a
      join pg_type t on t.oid = a.atttypid
      left join pg_type e on e.oid = t.typelem and t.typcategory = 'A'
      where a.attrelid = ${relation.sql}::regclass and a.attnum > 0 and not a.attisdropped
        and coalesce(e.typname, t.typname) in ('text', 'varchar', 'bpchar', 'json', 'jsonb')
      order by a.attnum`;
    const searched = columns.filter((each) => !known.has(`${relation.name}.${each.name}`));
    if (searched.length === 0) continue;
    tables += 1;
    columnCount += searched.length;
    const [size] = await sql<{ pages: string }[]>`
      select ceil(pg_relation_size(${relation.sql}::regclass)
        / current_setting('block_size')::numeric)::text as pages`;
    const pages = Number(size!.pages);
    const progress = (done: number) =>
      options.progress?.(
        `${relation.schema}.${relation.name} ${pages === 0 ? 100 : Math.floor((100 * done) / pages)}% (table ${index + 1} of ${relations.length})`,
      );
    progress(0);
    const keys = await primaryKeyColumns(sql, relation);
    const rowId = keys.length
      ? `concat_ws(',', ${keys.map((key) => `r.${quoted(key.name)}::text`).join(", ")})`
      : "r.ctid::text";
    const texts = searched.map((each, at) => `r.${quoted(each.name)}::text as c${at}`).join(", ");
    const values = searched.map((_, at) => `(${at}, t.c${at})`).join(", ");
    let range = FIRST_PAGES;
    let lastProgress = Date.now();
    for (let page = 0; page < pages; ) {
      const until = Math.min(pages, page + range);
      const started = Date.now();
      const hits = await inTableBatch(
        sql,
        rights,
        [relation],
        async (tx) =>
          (await tx.unsafe(
            `select t.id, c.at, m.hit from (
               select ${rowId} as id, ${texts} from ${relation.sql} r
               where r.ctid >= $1::text::tid and r.ctid < $2::text::tid offset 0
             ) t
             cross join lateral (values ${values}) as c(at, body)
             cross join lateral (
               select match[1] as hit from regexp_matches(
                 case when c.body like '%v1:%' or c.body like '%v2:%' or c.body like '%ogbk1:%'
                   then c.body else '' end, $3, 'g') as match
             ) m`,
            [`(${page},0)`, `(${until},0)`, `(${ENCRYPTED_VALUE_PATTERN})`],
          )) as unknown as { id: string; at: number; hit: string }[],
      );
      for (const { id, at, hit } of hits) {
        const column = `${relation.name}.${searched[at]!.name}`;
        const wrapped = hit.startsWith("ogbk1:");
        const { key } = wrapped ? { key: "none" as const } : readStoredValue(keyring, hit);
        if (key === "current") continue;
        // Under neither key: removing the previous one changes nothing. Only
        // decidable with both, and never for a key bound to its row.
        if (key === "none" && keyring.previous && !wrapped) continue;
        let entry = found.get(column);
        if (!entry) found.set(column, (entry = { column, left: rowList(), unknown: rowList() }));
        addRow(key === "previous" ? entry.left : entry.unknown, id);
      }
      page = until;
      const took = Date.now() - started;
      if (took < TARGET_MS / 2) range = Math.min(MAX_PAGES, range * 2);
      else if (took > TARGET_MS * 2) range = Math.max(1, Math.floor(range / 4));
      if (Date.now() - lastProgress > 10_000) {
        progress(page);
        lastProgress = Date.now();
      }
      if (page < pages) await pause(Math.max(options.pauseMs, took));
    }
  }
  return { tables, columns: columnCount, found: [...found.values()] };
}
