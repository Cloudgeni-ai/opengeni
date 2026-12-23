import {
  quoteSiteSqlIdentifier,
  type SiteDbSchemaEntry,
  type SiteSqlValue,
} from "@opengeni/contracts";
import { siteDataCsvCell } from "../site-data/operations";

/**
 * Site SQL export and import formats, so a Site's data can always leave
 * Cloudflare: a SQL dump (schema, then INSERT statements), CSV for one table,
 * and JSON rows per table. Blobs travel as `{ "$base64": "..." }` in JSON,
 * X'..' literals in SQL and base64 text in CSV. SQL and JSON keep every value
 * as stored; CSV turns every value into text (an empty cell is NULL on
 * import) and blobs into base64.
 */

export type SiteSqlExportTable = {
  name: string;
  columns: string[];
  rows: unknown[][];
  /** Columns SQLite computes: exported as values, left out of INSERT statements. */
  generatedColumns?: readonly string[];
};

/** Rows per INSERT statement of a SQL dump. */
export const SITE_SQL_INSERT_ROWS = 500;
/**
 * Most bytes per INSERT statement of a SQL dump: Durable Object SQLite
 * refuses statements over 100 KB. A single row past this still gets its own
 * statement (and needs a JSON import to load back).
 */
export const SITE_SQL_INSERT_BYTES = 90_000;

function isBlob(value: unknown): value is { $base64: string } {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { $base64?: unknown }).$base64 === "string"
  );
}

/** One value as a SQLite literal. */
export function siteSqlLiteral(value: unknown): string {
  if (value === null || value === undefined) return "NULL";
  if (typeof value === "number") return Number.isFinite(value) ? String(value) : "NULL";
  if (typeof value === "bigint") return value.toString();
  if (typeof value === "boolean") return value ? "1" : "0";
  if (isBlob(value)) return `X'${Buffer.from(value.$base64, "base64").toString("hex")}'`;
  const text = typeof value === "string" ? value : JSON.stringify(value);
  // SQLite ends a statement at a NUL, so text holding one travels as its bytes.
  if (text.includes("\0")) return `CAST(X'${Buffer.from(text, "utf8").toString("hex")}' AS TEXT)`;
  return `'${text.replaceAll("'", "''")}'`;
}

/** Schema entries that belong to one table (its own entry, its indexes and triggers), or all. */
export function siteSqlSchemaEntries(
  schema: readonly SiteDbSchemaEntry[],
  table?: string,
): SiteDbSchemaEntry[] {
  return table === undefined ? [...schema] : schema.filter((entry) => entry.table === table);
}

/** The schema statements of a dump, tables first, each ending with a semicolon. */
export function siteSqlSchemaStatements(schema: readonly SiteDbSchemaEntry[]): string[] {
  const order = { table: 0, view: 1, index: 2, trigger: 3 } as const;
  return [...schema]
    .filter((entry) => entry.sql)
    .sort((a, b) => order[a.type] - order[b.type])
    .map((entry) => `${entry.sql!.trim().replace(/;+$/u, "")};`);
}

/**
 * INSERT statements for one exported page of a table: up to
 * SITE_SQL_INSERT_ROWS rows and SITE_SQL_INSERT_BYTES bytes each, one
 * statement per line.
 */
export function siteSqlInsertStatements(table: SiteSqlExportTable): string[] {
  if (table.rows.length === 0) return [];
  const generated = new Set(table.generatedColumns);
  const stored = (_: unknown, index: number) => !generated.has(table.columns[index]!);
  const columns = table.columns.filter(stored).map(quoteSiteSqlIdentifier).join(", ");
  const head = `INSERT INTO ${quoteSiteSqlIdentifier(table.name)} (${columns}) VALUES `;
  const headBytes = Buffer.byteLength(head, "utf8") + 1;
  const statements: string[] = [];
  let tuples: string[] = [];
  let bytes = headBytes;
  for (const row of table.rows) {
    const tuple = `(${row.filter(stored).map(siteSqlLiteral).join(", ")})`;
    const size = Buffer.byteLength(tuple, "utf8") + 2;
    if (
      tuples.length > 0 &&
      (tuples.length >= SITE_SQL_INSERT_ROWS || bytes + size > SITE_SQL_INSERT_BYTES)
    ) {
      statements.push(`${head}${tuples.join(", ")};`);
      tuples = [];
      bytes = headBytes;
    }
    tuples.push(tuple);
    bytes += size;
  }
  if (tuples.length > 0) statements.push(`${head}${tuples.join(", ")};`);
  return statements;
}

/** A CSV cell for an exported value (formula-safe, like Site Data exports). */
export function siteSqlCsvCell(value: unknown): string {
  if (isBlob(value)) return siteDataCsvCell(value.$base64);
  return siteDataCsvCell(value);
}

export function siteSqlCsvLine(values: readonly unknown[]): string {
  return values.map(siteSqlCsvCell).join(",");
}

/** Rows as objects keyed by column, for JSON exports. */
export function siteSqlRowObjects(table: SiteSqlExportTable): Array<Record<string, unknown>> {
  return table.rows.map((row) =>
    Object.fromEntries(table.columns.map((column, index) => [column, row[index] ?? null])),
  );
}

/**
 * Rows of a JSON import as column lists and value rows: the columns are every
 * key any row uses, in first-seen order; a missing key is NULL.
 */
export function siteSqlImportRows(rows: ReadonlyArray<Record<string, SiteSqlValue>>): {
  columns: string[];
  values: SiteSqlValue[][];
} {
  const columns: string[] = [];
  const seen = new Set<string>();
  for (const row of rows)
    for (const key of Object.keys(row))
      if (!seen.has(key)) {
        seen.add(key);
        columns.push(key);
      }
  return {
    columns,
    values: rows.map((row) =>
      columns.map((column) => (Object.hasOwn(row, column) ? (row[column] ?? null) : null)),
    ),
  };
}
