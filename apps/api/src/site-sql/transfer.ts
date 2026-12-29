import {
  SITE_SQL_HARD_LIMITS,
  SITE_SQL_IDENTIFIER,
  type SiteDbExportResponse,
  type SiteDbInspectResponse,
  type SiteDbMeter,
  type SiteDbSchemaEntry,
  type SiteSqlExportFormat,
  type SiteSqlImportRequest,
  type SiteSqlImportResponse,
  type SiteSqlValue,
  isSiteSqlTableName,
} from "@opengeni/contracts";
import { SiteDataError } from "@opengeni/db";
import { parseSiteDataCsv } from "../site-data/operations";
import { requireSitePlatformOpen } from "../site-publishing/platform-usage";
import {
  type SiteSqlAuthority,
  type SiteSqlDeps,
  SiteSqlError,
  compileOrThrow,
  guarded,
  requireDatabase,
  requireGateway,
  requireSqlReader,
  resolve,
  siteSqlTransport,
  toSiteSqlError,
} from "./access";
import {
  siteSqlCsvLine,
  siteSqlImportRows,
  siteSqlInsertStatements,
  siteSqlRowObjects,
  siteSqlSchemaEntries,
  siteSqlSchemaStatements,
} from "./format";
import { callSiteDb } from "./gateway";
import { addUsage, consume, limitsFor, meter, newUsage } from "./limits";
import { migrateSiteSql } from "./manage";

/** One export response stops adding rows past this many bytes and returns a next cursor. */
export const SITE_SQL_EXPORT_MAX_BYTES = SITE_SQL_HARD_LIMITS.exportBytesPerResponse;

/**
 * Default size of one SQL export piece: well under the 2 MB a SQL import
 * takes per call, so every piece of a large dump re-imports in one call.
 */
export const SITE_SQL_EXPORT_SQL_DEFAULT_BYTES = 1024 * 1024;

/** Rows per export page the API asks the Durable Object for. */
const EXPORT_PAGE_ROWS = 1_000;

/** Most JSON bytes one insert call carries (the gateway accepts 8 MiB). */
const IMPORT_CHUNK_BYTES = 2 * 1024 * 1024;

/** Most characters and statements of one data script call of a SQL import. */
const IMPORT_SCRIPT_CHARS = 1_000_000;

const IMPORT_SCRIPT_STATEMENTS = 1_000;

/** CSV imports accept at most this many columns. */
const IMPORT_MAX_COLUMNS = 1_000;

// ---------------------------------------------------------------------------
// Export and import
// ---------------------------------------------------------------------------

export type SiteSqlExport = {
  content: string;
  contentType: string;
  filename: string;
  truncated: boolean;
  /** Pass back as `cursor` for the next piece; null when this piece ends the export. */
  nextCursor: string | null;
};

const TRIGGER = /^\s*CREATE\s+(?:TEMP(?:ORARY)?\s+)?TRIGGER\b/iu;

/**
 * Export the Site's data so it can always leave Cloudflare: `sql` (schema and
 * INSERT statements), `csv` (one table) or `json` (schema and rows per table).
 * SQL and JSON keep every value; CSV turns values into text. Exports work
 * whenever the gateway is configured, while Site SQL is off and past the
 * monthly row caps (they are metered as management). One response holds
 * about `maxBytes` (16 MiB at most; by default 1 MiB for SQL, so each piece
 * re-imports in one call, and 16 MiB otherwise); a larger export comes in
 * pieces: pass
 * `nextCursor` back as `cursor` and append the pieces in order. Only the
 * first piece has the header (SQL schema, CSV header row, JSON schema) and
 * only the last SQL piece has the triggers, so the pieces together re-import
 * as one dump.
 */
export async function exportSiteSql(
  deps: SiteSqlDeps,
  authority: SiteSqlAuthority,
  siteId: string,
  request: {
    format: SiteSqlExportFormat;
    table?: string | undefined;
    cursor?: string | null | undefined;
    maxBytes?: number | undefined;
  },
): Promise<SiteSqlExport> {
  return guarded(async () => {
    const resolved = await resolve(deps, authority, siteId, { management: true });
    await requireSqlReader(deps, resolved);
    const gateway = requireGateway(resolved, "configured");
    await requireDatabase(deps, resolved, { enabled: false });
    if (request.format === "csv" && !request.table)
      throw new SiteSqlError("validation", "A CSV export needs a table");
    if (request.table !== undefined && !isSiteSqlTableName(request.table))
      throw new SiteSqlError("validation", `Invalid table name: ${request.table}`);
    const maxBytes = Math.max(
      1,
      Math.min(
        request.maxBytes ??
          (request.format === "sql"
            ? SITE_SQL_EXPORT_SQL_DEFAULT_BYTES
            : SITE_SQL_EXPORT_MAX_BYTES),
        SITE_SQL_EXPORT_MAX_BYTES,
      ),
    );
    const resumed = typeof request.cursor === "string" && request.cursor !== "";
    const limits = await limitsFor(deps, resolved.scope);
    await consume(deps, resolved, limits);

    const lines: string[] = [];
    let bytes = 0;
    const push = (line: string) => {
      lines.push(line);
      bytes += Buffer.byteLength(line, "utf8") + 1;
    };
    const json: {
      siteId: string;
      exportedAt: string;
      schema: string[];
      tables: Record<
        string,
        {
          columns: string[];
          generatedColumns?: string[];
          rows: Array<Record<string, unknown>>;
        }
      >;
    } = { siteId, exportedAt: new Date().toISOString(), schema: [], tables: {} };
    let cursor: string | null = resumed ? (request.cursor as string) : null;
    let nextCursor: string | null = null;
    let first = true;
    let csvHeader = resumed;
    let schema: SiteDbSchemaEntry[] = [];
    const usage = newUsage();
    try {
      do {
        const page: SiteDbExportResponse = await callSiteDb<SiteDbExportResponse>(
          gateway,
          siteId,
          "export",
          {
            ...(request.table ? { tables: [request.table] } : {}),
            cursor,
            maxRows: EXPORT_PAGE_ROWS,
            maxBytes: Math.min(
              SITE_SQL_HARD_LIMITS.exportBytesPerCall,
              Math.max(1, maxBytes - bytes),
            ),
          },
          siteSqlTransport.fetch,
        );
        addUsage(usage, page);
        if (first) {
          first = false;
          if (request.table && !page.schema.some((entry) => entry.name === request.table))
            throw new SiteSqlError("not_found", `No table named ${request.table}`);
          schema = siteSqlSchemaEntries(page.schema, request.table);
          if (!resumed) {
            if (request.format === "sql") {
              push(`-- Opengeni app SQL export of app ${siteId}, ${json.exportedAt}`);
              push("-- Schema");
              for (const statement of siteSqlSchemaStatements(
                schema.filter((entry) => entry.type !== "trigger"),
              ))
                push(statement);
              push("-- Data");
            } else if (request.format === "json") json.schema = siteSqlSchemaStatements(schema);
          }
        }
        for (const table of page.tables) {
          if (request.format === "sql") {
            for (const statement of siteSqlInsertStatements(table)) push(statement);
          } else if (request.format === "csv") {
            if (!csvHeader) {
              push(siteSqlCsvLine(table.columns));
              csvHeader = true;
            }
            for (const row of table.rows) push(siteSqlCsvLine(row));
          } else {
            const entry = (json.tables[table.name] ??= {
              columns: table.columns,
              ...(table.generatedColumns ? { generatedColumns: table.generatedColumns } : {}),
              rows: [],
            });
            for (const row of siteSqlRowObjects(table)) {
              bytes += Buffer.byteLength(JSON.stringify(row), "utf8") + 1;
              entry.rows.push(row);
            }
          }
        }
        cursor = page.nextCursor;
        if (cursor && bytes >= maxBytes) {
          nextCursor = cursor;
          break;
        }
      } while (cursor);
      if (request.format === "sql" && nextCursor === null) {
        const triggers = siteSqlSchemaStatements(
          schema.filter((entry) => entry.type === "trigger"),
        );
        if (triggers.length > 0) {
          push("-- Triggers (after the data, so they do not fire on imported rows)");
          for (const statement of triggers) push(statement);
        }
      }
      if (request.format === "csv" && !csvHeader) {
        // An empty table still exports its header.
        const inspected = await callSiteDb<SiteDbInspectResponse>(
          gateway,
          siteId,
          "inspect",
          {},
          siteSqlTransport.fetch,
        );
        addUsage(usage, inspected);
        const table = inspected.tables.find((entry) => entry.name === request.table);
        if (table) push(siteSqlCsvLine(table.columns.map((column) => column.name)));
      }
    } finally {
      await meter(deps, resolved, usage, { countTowardCaps: false });
    }
    const truncated = nextCursor !== null;
    const base = request.table ?? `site-${siteId}`;
    if (request.format === "json")
      return {
        content: JSON.stringify({ ...json, truncated, nextCursor }),
        contentType: "application/json",
        filename: `${base}.json`,
        truncated,
        nextCursor,
      };
    return {
      content: lines.length > 0 ? `${lines.join("\n")}\n` : "",
      contentType: request.format === "csv" ? "text/csv; charset=utf-8" : "application/sql",
      filename: `${base}.${request.format}`,
      truncated,
      nextCursor,
    };
  });
}

function importMigrationName(): string {
  const stamp = new Date().toISOString().replace(/[-:T]/gu, "").slice(0, 14);
  return `import_${stamp}_${crypto.randomUUID().slice(0, 4)}`;
}

function chunkRows(rows: SiteSqlValue[][]): SiteSqlValue[][][] {
  const chunks: SiteSqlValue[][][] = [];
  let current: SiteSqlValue[][] = [];
  let bytes = 0;
  for (const row of rows) {
    const size = JSON.stringify(row).length;
    if (current.length > 0 && bytes + size > IMPORT_CHUNK_BYTES) {
      chunks.push(current);
      current = [];
      bytes = 0;
    }
    current.push(row);
    bytes += size;
  }
  if (current.length > 0) chunks.push(current);
  return chunks;
}

/** Split statements into script calls of bounded size and count. */
function chunkStatements(statements: readonly string[]): string[][] {
  const chunks: string[][] = [];
  let current: string[] = [];
  let chars = 0;
  for (const statement of statements) {
    const size = statement.length + 2;
    if (
      current.length > 0 &&
      (current.length >= IMPORT_SCRIPT_STATEMENTS || chars + size > IMPORT_SCRIPT_CHARS)
    ) {
      chunks.push(current);
      current = [];
      chars = 0;
    }
    current.push(statement);
    chars += size;
  }
  if (current.length > 0) chunks.push(current);
  return chunks;
}

/**
 * Import data. `sql`: schema statements (tables, views, indexes) become a
 * migration recorded in Postgres (so a rebuild keeps them), the data
 * statements run in batches, then triggers become a second migration (so
 * they do not fire on imported rows); `csv` and `json` insert rows into an
 * existing table (a CSV header names the columns; an empty cell is NULL).
 * Batches that ran stay when a later one fails; the error says how much
 * landed and which migration was recorded. A dump larger than one call
 * imports piece by piece, in order (the first piece holds the schema, the
 * last the triggers). Imports are metered as management.
 */
export async function importSiteSql(
  deps: SiteSqlDeps,
  authority: SiteSqlAuthority,
  siteId: string,
  request: SiteSqlImportRequest,
): Promise<SiteSqlImportResponse> {
  const resolved = await guarded(() => resolve(deps, authority, siteId, { management: true }));
  // An import writes: refused up front while the platform brake is engaged.
  await requireSitePlatformOpen(deps, "sql_write");
  if (request.format === "sql") {
    const compiled = await guarded(async () => {
      requireGateway(resolved);
      const result = compileOrThrow(request.sql ?? "", "script");
      if (result.paramNames.length > 0)
        throw new SiteSqlError("validation", "SQL imports cannot use :parameters");
      return result;
    });
    const schema = compiled.statements.filter(
      (statement) => statement.kind === "schema" && !TRIGGER.test(statement.sql),
    );
    const triggers = compiled.statements.filter(
      (statement) => statement.kind === "schema" && TRIGGER.test(statement.sql),
    );
    const data = compiled.statements.filter((statement) => statement.kind !== "schema");
    const base = importMigrationName();
    const migrations: string[] = [];
    let migration: string | null = null;
    if (schema.length > 0) {
      migration = base;
      await migrateSiteSql(deps, authority, siteId, {
        name: migration,
        sql: `${schema.map((statement) => statement.sql).join(";\n")};`,
      });
      migrations.push(migration);
    }
    let imported = 0;
    let rowsWritten = 0;
    const partial = (error: unknown) => {
      const typed = toSiteSqlError(error);
      if (!(typed instanceof SiteSqlError) || (imported === 0 && migrations.length === 0))
        return typed;
      const recorded =
        migrations.length > 0
          ? ` Migration ${migrations.join(" and ")} stays recorded and applied; do not import the schema again.`
          : "";
      return new SiteSqlError(
        typed.code,
        `${typed.message} (${imported} data statements were imported before this.${recorded})`,
        { ...typed.details, imported, migration, migrations: [...migrations] },
      );
    };
    if (data.length > 0) {
      const usage = newUsage();
      try {
        const gateway = requireGateway(resolved);
        await requireDatabase(deps, resolved, { enabled: true });
        const limits = await limitsFor(deps, resolved.scope);
        await consume(deps, resolved, limits);
        for (const chunk of chunkStatements(data.map((statement) => statement.sql))) {
          const response = await callSiteDb<SiteDbMeter>(
            gateway,
            siteId,
            "script",
            { sql: `${chunk.join(";\n")};`, maxDatabaseBytes: limits.storageBytesPerSite },
            siteSqlTransport.fetch,
          );
          addUsage(usage, response);
          imported += chunk.length;
          rowsWritten += response.rowsWritten;
        }
      } catch (error) {
        throw partial(error);
      } finally {
        await meter(deps, resolved, usage, { countTowardCaps: false });
      }
    }
    if (triggers.length > 0) {
      const name = `${base}_triggers`;
      try {
        await migrateSiteSql(deps, authority, siteId, {
          name,
          sql: `${triggers.map((statement) => statement.sql).join(";\n")};`,
        });
      } catch (error) {
        throw partial(error);
      }
      migrations.push(name);
    }
    return { imported, migration, migrations, rowsWritten };
  }
  return guarded(async () => {
    const gateway = requireGateway(resolved);
    await requireDatabase(deps, resolved, { enabled: true });
    const table = request.table ?? "";
    if (!isSiteSqlTableName(table))
      throw new SiteSqlError("validation", `Invalid table name: ${table}`);
    let columns: string[];
    let rows: SiteSqlValue[][];
    if (request.format === "csv") {
      let parsed: string[][];
      try {
        parsed = parseSiteDataCsv(request.csv ?? "", {
          maxColumns: IMPORT_MAX_COLUMNS,
          maxRecords: SITE_SQL_HARD_LIMITS.importRowsPerCall,
        });
      } catch (error) {
        if (error instanceof SiteDataError) throw new SiteSqlError("validation", error.message);
        throw error;
      }
      const [header, ...body] = parsed;
      if (!header || header.length === 0)
        throw new SiteSqlError("validation", "The CSV needs a header row of column names");
      columns = header.map((name) => name.trim());
      rows = body.map((cells) => columns.map((_, index) => cells[index] || null));
    } else {
      const shaped = siteSqlImportRows(request.rows ?? []);
      columns = shaped.columns;
      rows = shaped.values;
    }
    if (columns.length === 0) throw new SiteSqlError("validation", "Give at least one column");
    for (const column of columns)
      if (!SITE_SQL_IDENTIFIER.test(column))
        throw new SiteSqlError("validation", `Invalid column name: ${column}`);
    if (new Set(columns).size !== columns.length)
      throw new SiteSqlError("validation", "A column is named twice");
    if (rows.length === 0) return { imported: 0, migration: null, migrations: [], rowsWritten: 0 };
    const limits = await limitsFor(deps, resolved.scope);
    await consume(deps, resolved, limits);
    let imported = 0;
    let rowsWritten = 0;
    const usage = newUsage();
    try {
      for (const chunk of chunkRows(rows)) {
        let response: SiteDbMeter;
        try {
          response = await callSiteDb<SiteDbMeter>(
            gateway,
            siteId,
            "insert",
            {
              table,
              columns,
              rows: chunk,
              onConflict: request.onConflict ?? "fail",
              maxDatabaseBytes: limits.storageBytesPerSite,
            },
            siteSqlTransport.fetch,
          );
        } catch (error) {
          const typed = toSiteSqlError(error);
          if (typed instanceof SiteSqlError && imported > 0)
            throw new SiteSqlError(typed.code, typed.message, { ...typed.details, imported });
          throw typed;
        }
        addUsage(usage, response);
        imported += chunk.length;
        rowsWritten += response.rowsWritten;
      }
    } finally {
      await meter(deps, resolved, usage, { countTowardCaps: false });
    }
    return { imported, migration: null, migrations: [], rowsWritten };
  });
}
