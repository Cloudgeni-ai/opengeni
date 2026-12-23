/**
 * Replaces the deployment's encryption key in stored data
 * (docs/deployment.md, "Replacing the encryption key").
 *
 * With the API's settings, where OPENGENI_ENVIRONMENTS_ENCRYPTION_KEY is the
 * new key and OPENGENI_ENVIRONMENTS_ENCRYPTION_KEY_PREVIOUS the old one, and
 * the migration owner's database URL:
 *
 *   bun run db:replace-encryption-key               # counts only
 *   bun run db:replace-encryption-key -- --apply    # writes the old key's values again
 *   bun run db:replace-encryption-key -- --check    # before the old key is removed
 *
 * It prints counts and row IDs, never a value. It works in short transactions
 * and can be stopped at any time: a rerun continues with what is left.
 */
import postgres from "postgres";
import { environmentsEncryptionKeyring, getSettings } from "@opengeni/config";
import type { EnvironmentsEncryptionKeyring } from "@opengeni/config";
import { databaseBootConnectOptions } from "./boot-connect";
import { passFingerprints, saveRetiredHidingKey } from "./encryption-key-replacement/hiding-keys";
import { ENCRYPTED_COLUMNS } from "./encryption-key-replacement/registry";
import {
  passColumn,
  passGitHubRoutes,
  type ColumnReport,
  type PassOptions,
} from "./encryption-key-replacement/stored-values";
import {
  readRelations,
  readRights,
  type Relation,
  type Rights,
} from "./encryption-key-replacement/tables";
import { searchEveryColumn, type FoundColumn } from "./encryption-key-replacement/wide-search";

export type EncryptionKeyReplacementOptions = {
  mode: "count" | "apply" | "check";
  batchSize?: number;
  pauseMs?: number;
  /** Continue the search of every column from this table. */
  fromTable?: string;
  /** `table.column` findings an operator has looked at and accepts. */
  accept?: readonly string[];
  /** Let a role without BYPASSRLS search tables with FORCE row-level security. */
  briefTableLocks?: boolean;
  progress?: (message: string) => void;
  /** Called between reading a batch and writing it (tests). */
  beforeWrite?: (column: string) => Promise<void>;
};

export type EncryptionKeyReplacementReport = {
  mode: "count" | "apply" | "check";
  previousKeyConfigured: boolean;
  values: number;
  current: number;
  replaced: number;
  left: number;
  unreadable: number;
  /** Known columns that hold a value. */
  columns: ColumnReport[];
  /** The search of every column; null when it didn't run. */
  search: { tables: number; columns: number; found: FoundColumn[] } | null;
  accepted: string[];
  /** Why the old key can't be removed yet; empty when it can. */
  blockers: string[];
  /** Only a complete `--check` with nothing left says so. */
  previousKeyCanBeRemoved: boolean;
};

function assertRights(
  relations: readonly Relation[],
  rights: Rights,
  options: EncryptionKeyReplacementOptions,
): void {
  const known = new Set([
    ...ENCRYPTED_COLUMNS.map((each) => each.table),
    "session_secret_redactions",
    "event_ingress_routes",
    "github_installations",
  ]);
  const data = relations.filter((each) => each.schema === rights.dataSchema);
  const missing = [...known].filter((name) => !data.some((each) => each.name === name));
  if (missing.length > 0)
    throw new Error(
      `Tables are missing in schema ${rights.dataSchema}: ${missing.join(", ")}. Run the migrations first.`,
    );
  const foreign = data.filter((each) => known.has(each.name) && !each.owned);
  if (foreign.length > 0 && (options.mode === "apply" || !rights.bypassesRls))
    throw new Error(
      "This database role doesn't own Opengeni's tables: use OPENGENI_MIGRATIONS_DATABASE_URL's role",
    );
  if (options.mode !== "check" || rights.bypassesRls) return;
  const forced = relations.filter((each) => each.forcedRls);
  if (forced.some((each) => !each.owned))
    throw new Error("Searching every column needs a role that owns every table or has BYPASSRLS");
  if (forced.length > 0 && !options.briefTableLocks)
    throw new Error(
      `Searching every column needs a role with BYPASSRLS: ${forced.length} tables hide their rows from their owner. ` +
        "Use such a role, or add --brief-table-locks to lock each of those tables for about half a second at a time.",
    );
}

export async function replaceEncryptionKey(
  sql: postgres.Sql,
  keyring: EnvironmentsEncryptionKeyring,
  dataSchema: string,
  options: EncryptionKeyReplacementOptions,
): Promise<EncryptionKeyReplacementReport> {
  if (options.mode === "apply" && !keyring.previous)
    throw new Error(
      "Set OPENGENI_ENVIRONMENTS_ENCRYPTION_KEY_PREVIOUS to the key being replaced before --apply",
    );
  const pass: PassOptions = {
    apply: options.mode === "apply",
    batchSize: wholeNumber(options.batchSize ?? 100, 1, 1_000, "batch size"),
    pauseMs: wholeNumber(options.pauseMs ?? 100, 0, 60_000, "pause"),
    ...(options.beforeWrite ? { beforeWrite: options.beforeWrite } : {}),
  };
  const rights = await readRights(sql, dataSchema);
  const relations = await readRelations(sql, dataSchema);
  assertRights(relations, rights, options);
  const table = (name: string): Relation =>
    relations.find((each) => each.schema === dataSchema && each.name === name)!;
  const everyColumn = async (current: PassOptions): Promise<ColumnReport[]> => {
    const reports: ColumnReport[] = [];
    for (const column of ENCRYPTED_COLUMNS) {
      options.progress?.(`${column.table}.${column.column}`);
      reports.push(await passColumn(sql, rights, keyring, table(column.table), column, current));
    }
    reports.push(
      await passGitHubRoutes(
        sql,
        rights,
        keyring,
        { routes: table("event_ingress_routes"), installations: table("github_installations") },
        current,
      ),
      await passFingerprints(
        sql,
        rights,
        keyring,
        {
          saved: table("retired_secret_redaction_keys"),
          fingerprints: table("session_secret_redactions"),
        },
        current.pauseMs,
      ),
    );
    return reports;
  };

  let replaced = new Map<string, number>();
  if (pass.apply) {
    // First, so the fingerprints never depend on a run that was stopped.
    await saveRetiredHidingKey(sql, rights, keyring, table("retired_secret_redaction_keys"));
    replaced = new Map((await everyColumn(pass)).map((each) => [each.column, each.replaced]));
  }
  // Counted from the stored rows, after any writing.
  const columns = (await everyColumn({ ...pass, apply: false })).map((each) => ({
    ...each,
    replaced: replaced.get(each.column) ?? 0,
  }));
  const sum = (pick: (each: ColumnReport) => number) =>
    columns.reduce((total, each) => total + pick(each), 0);
  const left = sum((each) => each.left.count);

  const accepted = new Set(options.accept ?? []);
  const blockers: string[] = [];
  if (left > 0) blockers.push(`${left} known values still need the previous key: run --apply`);
  for (const each of columns)
    if (each.unreadable.count > 0 && !accepted.has(each.column))
      blockers.push(
        `${each.unreadable.count} values in ${each.column} are under no configured key`,
      );

  let search: EncryptionKeyReplacementReport["search"] = null;
  if (options.mode === "check") {
    if (left > 0) blockers.push("the search of every column waits until --apply leaves nothing");
    else {
      search = await searchEveryColumn(sql, rights, keyring, relations, {
        pauseMs: pass.pauseMs,
        ...(options.fromTable ? { fromTable: options.fromTable } : {}),
        ...(options.progress ? { progress: options.progress } : {}),
      });
      for (const each of search.found) {
        if (accepted.has(each.column)) continue;
        if (each.left.count > 0)
          blockers.push(
            `${each.left.count} values in ${each.column}, a column --apply doesn't know, need the previous key`,
          );
        if (each.unknown.count > 0)
          blockers.push(`${each.unknown.count} values in ${each.column} may need the previous key`);
      }
    }
  }
  return {
    mode: options.mode,
    previousKeyConfigured: keyring.previous !== null,
    values: sum((each) => each.values),
    current: sum((each) => each.current),
    replaced: sum((each) => each.replaced),
    left,
    unreadable: sum((each) => each.unreadable.count),
    columns: columns.filter((each) => each.values > 0 || each.left.count > 0),
    search,
    accepted: [...accepted],
    blockers,
    previousKeyCanBeRemoved:
      options.mode === "check" && !options.fromTable && search !== null && blockers.length === 0,
  };
}

function wholeNumber(value: number, min: number, max: number, name: string): number {
  if (!Number.isInteger(value) || value < min || value > max)
    throw new Error(`The ${name} must be a whole number from ${min} to ${max}`);
  return value;
}

export function parseEncryptionKeyReplacementArguments(
  argv: readonly string[],
): EncryptionKeyReplacementOptions {
  const options: EncryptionKeyReplacementOptions = { mode: "count" };
  const accept: string[] = [];
  for (const argument of argv) {
    const [name, ...rest] = argument.split("=");
    const text = rest.join("=");
    if ((argument === "--apply" || argument === "--check") && options.mode === "count")
      options.mode = argument === "--apply" ? "apply" : "check";
    else if (argument === "--brief-table-locks") options.briefTableLocks = true;
    else if (name === "--batch-size" && text) options.batchSize = Number(text);
    else if (name === "--pause-ms" && text) options.pauseMs = Number(text);
    else if (name === "--from-table" && text) options.fromTable = text;
    else if (name === "--accept" && text) accept.push(...text.split(","));
    // A misspelt option must not count as a passed check.
    else throw new Error(`Unknown or repeated option: ${argument}`);
  }
  if (accept.length > 0) options.accept = accept;
  if (options.fromTable && options.mode !== "check")
    throw new Error("--from-table belongs to --check");
  return options;
}

/** Command-line entry; see the header. */
export async function runEncryptionKeyReplacementCli(
  argv: readonly string[] = process.argv.slice(2),
): Promise<void> {
  const options = parseEncryptionKeyReplacementArguments(argv);
  const databaseUrl = process.env.OPENGENI_MIGRATIONS_DATABASE_URL;
  if (!databaseUrl)
    throw new Error("Set OPENGENI_MIGRATIONS_DATABASE_URL to the migration owner database URL");
  const settings = getSettings();
  const keyring = environmentsEncryptionKeyring(settings);
  if (!keyring) throw new Error("OPENGENI_ENVIRONMENTS_ENCRYPTION_KEY is not configured");
  const schema = settings.dbSchema?.trim() || "public";
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(schema))
    throw new Error(`OPENGENI_DB_SCHEMA is not a valid Postgres identifier: ${schema}`);
  const sql = postgres(databaseUrl, {
    max: 1,
    onnotice: () => undefined,
    connection: {
      application_name: "opengeni-encryption-key-replacement",
      ...(schema === "public" ? {} : { search_path: `${schema},opengeni_private,public` }),
    },
    ...databaseBootConnectOptions(databaseUrl),
  });
  try {
    const report = await replaceEncryptionKey(sql, keyring, schema, {
      ...options,
      progress: (message) => console.error(message),
    });
    console.log(JSON.stringify(report, null, 2));
    if (report.blockers.length > 0) process.exitCode = 1;
  } catch (error) {
    const { code, table_name, message } = error as {
      code?: string;
      table_name?: string;
      message?: string;
    };
    if (!code) throw error;
    // Without its cause: a database error's detail can quote the row it refused.
    // eslint-disable-next-line preserve-caught-error
    throw new Error(
      `The database refused a step (${code}${table_name ? `, ${table_name}` : ""}): ${message}`,
    );
  } finally {
    await sql.end();
  }
}

if (import.meta.main) await runEncryptionKeyReplacementCli();
