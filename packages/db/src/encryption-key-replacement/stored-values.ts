/**
 * The exact pass over every encrypted column (./registry.ts): counts what is
 * under which key and, when applying, writes the values of the previous key
 * again under the current one.
 */
import type postgres from "postgres";
import type { EnvironmentsEncryptionKeyring } from "@opengeni/config";
import {
  unwrapBrowserStateDataKey,
  wrapBrowserStateDataKey,
  type BrowserStateArtifactScope,
} from "@opengeni/interaction/browser-state-authority";
import { decryptEnvironmentValue, encryptEnvironmentValue } from "../environment-crypto";
import { githubEventRouteSecret, githubInstallationRouteKey } from "../event-triggers/sources";
import { ENCRYPTED_VALUE_PATTERN, WHOLE_ENCRYPTED_VALUE, type EncryptedColumn } from "./registry";
import { inTableBatch, pause, quoted, type Relation, type Rights } from "./tables";

/** Row IDs listed per finding; the count is always complete. */
export const LISTED_ROW_IDS = 50;
/** Reads of one row that keeps changing before it is left for the next run. */
const ROW_ATTEMPTS = 5;

export type RowList = { count: number; rows: string[] };

export type ColumnReport = {
  column: string;
  /** Encrypted values read. */
  values: number;
  /** Values under the current key when the pass ended. */
  current: number;
  /** Values written again under the current key by this run. */
  replaced: number;
  /** Values still under the previous key. */
  left: RowList;
  /** Values no configured key decrypts. */
  unreadable: RowList;
};

export type PassOptions = {
  apply: boolean;
  batchSize: number;
  pauseMs: number;
  /** Called between reading a batch and writing it (tests). */
  beforeWrite?: (column: string) => Promise<void>;
};

export function rowList(): RowList {
  return { count: 0, rows: [] };
}

export function addRow(list: RowList, row: string): void {
  list.count += 1;
  if (list.rows.length < LISTED_ROW_IDS && !list.rows.includes(row)) list.rows.push(row);
}

export type StoredKey = "current" | "previous" | "none";

/** Which key a value is under, and its plaintext (never reported). */
export function readStoredValue(
  keyring: EnvironmentsEncryptionKeyring,
  stored: string,
): { key: StoredKey; plaintext: string } {
  for (const key of ["current", "previous"] as const) {
    const bytes = keyring[key];
    if (!bytes) continue;
    try {
      return { key, plaintext: decryptEnvironmentValue(bytes, stored) };
    } catch {
      // Not under this key.
    }
  }
  return { key: "none", plaintext: "" };
}

type Row = Record<string, string | null>;
type Outcome = { next: string | null; current: number; previous: number; none: number };

/** What one column's text holds, and the same text with every value under the current key. */
function readColumn(
  keyring: EnvironmentsEncryptionKeyring,
  column: EncryptedColumn,
  stored: string,
  row: Row,
): Outcome {
  const outcome: Outcome = { next: null, current: 0, previous: 0, none: 0 };
  if (column.kind === "json") {
    // Replaced inside the document's text: an encrypted value holds no
    // character JSON escapes, and everything else keeps its exact form.
    const next = stored.replace(
      new RegExp(`"(${ENCRYPTED_VALUE_PATTERN})"`, "gu"),
      (quotedValue, value: string) => {
        const { key, plaintext } = readStoredValue(keyring, value);
        outcome[key] += 1;
        return key === "previous"
          ? `"${encryptEnvironmentValue(keyring.current, plaintext)}"`
          : quotedValue;
      },
    );
    outcome.next = next === stored ? null : next;
    return outcome;
  }
  // An empty credential column means there is none.
  if (stored === "") return outcome;
  if (column.kind === "browser_state_key") {
    const scope: BrowserStateArtifactScope = {
      accountId: row.account_id!,
      workspaceId: row.workspace_id!,
      objectKey: row.object_key!,
      artifactDigest: row.artifact_digest!,
      contentDigest: row.content_digest!,
    };
    for (const key of ["current", "previous"] as const) {
      const bytes = keyring[key];
      if (!bytes) continue;
      let dataKey: Buffer;
      try {
        dataKey = unwrapBrowserStateDataKey(bytes, stored, scope);
      } catch {
        continue;
      }
      outcome[key] = 1;
      if (key === "previous")
        outcome.next = wrapBrowserStateDataKey(keyring.current, dataKey, scope);
      dataKey.fill(0);
      return outcome;
    }
    outcome.none = 1;
    return outcome;
  }
  const { key, plaintext } = readStoredValue(keyring, stored);
  outcome[WHOLE_ENCRYPTED_VALUE.test(stored) ? key : "none"] = 1;
  if (key === "previous") outcome.next = encryptEnvironmentValue(keyring.current, plaintext);
  return outcome;
}

const BROWSER_STATE_SCOPE = [
  "account_id",
  "workspace_id",
  "object_key",
  "artifact_digest",
  "content_digest",
];

export async function primaryKeyColumns(
  sql: postgres.Sql,
  relation: Relation,
): Promise<{ name: string; type: string }[]> {
  return await sql<{ name: string; type: string }[]>`
    select a.attname as name, format_type(a.atttypid, a.atttypmod) as type
    from pg_index i
    cross join lateral unnest(i.indkey) with ordinality as k(attnum, position)
    join pg_attribute a on a.attrelid = i.indrelid and a.attnum = k.attnum
    where i.indrelid = ${relation.sql}::regclass and i.indisprimary
    order by k.position`;
}

export async function passColumn(
  sql: postgres.Sql,
  rights: Rights,
  keyring: EnvironmentsEncryptionKeyring,
  relation: Relation,
  column: EncryptedColumn,
  options: PassOptions,
): Promise<ColumnReport> {
  const name = `${column.table}.${column.column}`;
  const report: ColumnReport = {
    column: name,
    values: 0,
    current: 0,
    replaced: 0,
    left: rowList(),
    unreadable: rowList(),
  };
  const [type] = await sql<{ type: string }[]>`
    select format_type(atttypid, atttypmod) as type from pg_attribute
    where attrelid = ${relation.sql}::regclass and attname = ${column.column}`;
  if (!type) throw new Error(`Column ${name} is missing: run the migrations first`);
  const keys = await primaryKeyColumns(sql, relation);
  if (keys.length === 0) throw new Error(`Table ${column.table} has no primary key`);
  const target = quoted(column.column);
  const extra = column.kind === "browser_state_key" ? BROWSER_STATE_SCOPE : [];
  const selected = [
    ...keys.map((key, index) => `${quoted(key.name)}::text as "key_${index}"`),
    ...extra.map((each) => `${quoted(each)}::text as ${quoted(each)}`),
    `${target}::text as "stored"`,
  ].join(", ");
  const keyList = keys.map((key) => quoted(key.name)).join(", ");
  const keyValues = (offset: number) =>
    keys.map((key, index) => `$${index + offset}::text::${key.type}`).join(", ");
  const keyOf = (row: Row) => keys.map((_, index) => row[`key_${index}`]!);

  let after: string[] | null = null;
  for (;;) {
    // Counted per attempt: a retried batch must not count twice.
    const batch: { last: string[] | null; report: ColumnReport } = await inTableBatch(
      sql,
      rights,
      [relation],
      async (tx) => {
        const partial: ColumnReport = {
          ...report,
          values: 0,
          current: 0,
          replaced: 0,
          left: rowList(),
          unreadable: rowList(),
        };
        // Read by migration 2160's triggers. Ends with this transaction.
        if (options.apply)
          await tx`select set_config('opengeni.encryption_key_replacement', 'on', true)`;
        const rows = (await tx.unsafe(
          `select ${selected} from ${relation.sql}
           ${after ? `where (${keyList}) > (${keyValues(1)})` : ""}
           order by ${keyList} limit ${options.batchSize}`,
          after ?? [],
        )) as unknown as Row[];
        if (options.beforeWrite) await options.beforeWrite(name);
        for (const read of rows) {
          let row: Row | undefined = read;
          for (let attempt = 1; row && row.stored !== null; attempt += 1) {
            const outcome = readColumn(keyring, column, row.stored!, row);
            let written = false;
            if (options.apply && outcome.next !== null) {
              // Only over the exact value that was read: a credential refreshed
              // meanwhile stays, and the row is read again.
              const updated = await tx.unsafe(
                `update ${relation.sql} set ${target} = $1::text::${type.type}
                 where (${keyList}) = (${keyValues(3)}) and ${target}::text = $2::text`,
                [outcome.next, row.stored!, ...keyOf(row)],
              );
              written = updated.count === 1;
              if (!written && attempt < ROW_ATTEMPTS) {
                [row] = (await tx.unsafe(
                  `select ${selected} from ${relation.sql} where (${keyList}) = (${keyValues(1)})`,
                  keyOf(row),
                )) as unknown as Row[];
                continue;
              }
            }
            const id = keyOf(row).join(",");
            partial.values += outcome.current + outcome.previous + outcome.none;
            partial.current += outcome.current + (written ? outcome.previous : 0);
            if (written) partial.replaced += outcome.previous;
            else for (let n = 0; n < outcome.previous; n += 1) addRow(partial.left, id);
            for (let n = 0; n < outcome.none; n += 1) addRow(partial.unreadable, id);
            break;
          }
        }
        const last = rows.length === options.batchSize ? keyOf(rows[rows.length - 1]!) : null;
        return { last, report: partial };
      },
    );
    report.values += batch.report.values;
    report.current += batch.report.current;
    report.replaced += batch.report.replaced;
    mergeRows(report.left, batch.report.left);
    mergeRows(report.unreadable, batch.report.unreadable);
    if (!batch.last) return report;
    after = batch.last;
    await pause(options.pauseMs);
  }
}

export function mergeRows(into: RowList, from: RowList): void {
  into.count += from.count;
  for (const row of from.rows)
    if (into.rows.length < LISTED_ROW_IDS && !into.rows.includes(row)) into.rows.push(row);
}

/**
 * Webhook routes of a GitHub App installation: the route is an HMAC of the
 * installation, so it is computed again from the workspace's installations.
 * A route of an installation the workspace no longer has can't deliver
 * anything and is left as it is.
 */
export async function passGitHubRoutes(
  sql: postgres.Sql,
  rights: Rights,
  keyring: EnvironmentsEncryptionKeyring,
  relations: { routes: Relation; installations: Relation },
  options: PassOptions,
): Promise<ColumnReport> {
  const name = "event_ingress_routes.external_key";
  const report: ColumnReport = {
    column: name,
    values: 0,
    current: 0,
    replaced: 0,
    left: rowList(),
    unreadable: rowList(),
  };
  const current = githubEventRouteSecret(keyring.current);
  const previous = keyring.previous ? githubEventRouteSecret(keyring.previous) : null;
  let after = "00000000-0000-0000-0000-000000000000";
  for (;;) {
    const batch = await inTableBatch(
      sql,
      rights,
      [relations.routes, relations.installations],
      async (tx) => {
        const partial = { values: 0, current: 0, replaced: 0, left: rowList(), lost: rowList() };
        const rows = (await tx.unsafe(
          `select r.route_id::text as id, r.external_key as stored,
             array(select i.installation_id::text from ${relations.installations.sql} i
                   where i.workspace_id = r.workspace_id) as installations,
             array(select s.external_key from ${relations.routes.sql} s
                   where s.source_id = r.source_id and s.external_key is not null) as siblings
           from ${relations.routes.sql} r
           where r.route_id > $1::uuid and r.kind = 'github' and r.external_key is not null
           order by r.route_id limit ${options.batchSize}`,
          [after],
        )) as unknown as {
          id: string;
          stored: string;
          installations: string[];
          siblings: string[];
        }[];
        if (options.beforeWrite) await options.beforeWrite(name);
        for (const row of rows) {
          partial.values += 1;
          const installations = row.installations.map(Number);
          if (installations.some((id) => githubInstallationRouteKey(current, id) === row.stored)) {
            partial.current += 1;
            continue;
          }
          const installation =
            previous &&
            installations.find((id) => githubInstallationRouteKey(previous, id) === row.stored);
          if (previous && installation) {
            const next = githubInstallationRouteKey(current, installation);
            if (!options.apply) {
              addRow(partial.left, row.id);
              continue;
            }
            // A pod may have added the current route already; then this one goes.
            const written = row.siblings.includes(next)
              ? await tx.unsafe(
                  `delete from ${relations.routes.sql}
                   where route_id = $1::uuid and external_key = $2`,
                  [row.id, row.stored],
                )
              : await tx.unsafe(
                  `update ${relations.routes.sql} set external_key = $3
                   where route_id = $1::uuid and external_key = $2`,
                  [row.id, row.stored, next],
                );
            // No row: the routes were synchronised meanwhile, with the current key.
            if (written.count === 1) partial.replaced += 1;
            partial.current += 1;
          } else if (
            installations.some(
              (id) => !row.siblings.includes(githubInstallationRouteKey(current, id)),
            )
          ) {
            addRow(partial.lost, row.id);
          }
        }
        return {
          last: rows.length === options.batchSize ? rows[rows.length - 1]!.id : null,
          partial,
        };
      },
    );
    report.values += batch.partial.values;
    report.current += batch.partial.current;
    report.replaced += batch.partial.replaced;
    mergeRows(report.left, batch.partial.left);
    mergeRows(report.unreadable, batch.partial.lost);
    if (!batch.last) return report;
    after = batch.last;
    await pause(options.pauseMs);
  }
}
