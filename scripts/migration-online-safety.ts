/** Deterministic migration-time SQL heuristics, not a PostgreSQL cost estimator. */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  MIN_CONTRACT_STEP_CHARS,
  MIN_JUSTIFICATION_WORDS,
  headerValue,
  leadingCommentBlock,
  migrationOrdinal,
  placeholderReason,
} from "./migration-deployment-mode";
import { splitStatements, stripComments, stripRoutineBodies } from "./migration-rls-backfills";
import {
  HOT_TABLE_MAX_LOCK_TIMEOUT_MS,
  LOCK_FIRST_MIGRATIONS,
  ORDINARY_MIGRATION_LOCK_TIMEOUT,
} from "../packages/db/src/migration-lock-plans";

export { MIGRATIONS_DIR } from "./migration-rls-backfills";

// The 0977 baseline parts install a fresh database from nothing; an existing
// database adopts them without running them. Every later migration is checked.
// Never raise this boundary to admit a new unsafe migration.
export const ONLINE_SAFETY_FROM_ORDINAL = 978;
// Earlier files predate the rule; the 0977 parts and older history are not rewritten.
export const MULTI_TABLE_POLICY_FROM_ORDINAL = 1620;
// 1890 is the first file the hot-table lock rules govern: it shipped with a
// lock upgrade on sessions, as 1941 did on session_turns, which the runner's
// LOCK_FIRST_MIGRATIONS entries repair. Earlier files are frozen; these rules
// find nothing in 1700-1889.
export const HOT_TABLE_LOCKS_FROM_ORDINAL = 1890;
/**
 * Tables that every session, turn or charge writes. A rolling migration that
 * blocks their writers queues live traffic, and one that waits for a stronger
 * lock while blocking them deadlocks with it.
 */
export const HOT_TABLES: ReadonlySet<string> = new Set([
  "accounts",
  "credit_ledger_entries",
  "model_call_facts",
  "sandbox_leases",
  "session_command_receipts",
  "session_event_cursors",
  "session_events",
  "session_history_items",
  "session_list_snapshots",
  "session_message_search_texts",
  "session_opening_search",
  "session_system_updates",
  "session_turn_attempts",
  "session_turn_credit_calls",
  "session_turn_credit_totals",
  "session_turns",
  "session_work_claims",
  "sessions",
  "usage_events",
  "workspace_activity_events",
  "workspaces",
]);
export const EXCEPTION_KEY = "online-safety-exception";

export const RULES = {
  "nonconcurrent-index":
    "Build the index in a separate rolling file with CREATE INDEX CONCURRENTLY and the line-2 -- opengeni:concurrent-index directive.",
  "constraint-validation":
    "Add FOREIGN KEY/CHECK constraints NOT VALID, then VALIDATE CONSTRAINT in a separate migration.",
  "table-rewrite":
    "Use expand/dual-write/batched-backfill/contract across releases; for UNIQUE, attach an earlier concurrent unique index with USING INDEX. For SET NOT NULL or PRIMARY KEY, establish NOT NULL without a scan in an earlier migration and explain that proof in an exception.",
  "unbatched-data":
    "Move large-table data work to a rolling (or post-release) -- opengeni:batched-backfill migration. A literal equality on every column of a known unique key is accepted for single-row config changes.",
  "unannotated-contract":
    "Add -- contract-step: naming the earlier release that stopped using the removed/renamed shape (or why the previous release is unaffected), after deploying the compatible code.",
  "explicit-lock":
    "Remove LOCK TABLE; use short online DDL or a narrowly justified maintenance step instead.",
  "multi-table-policy":
    "Change the row policies of one existing table per migration: CREATE/ALTER/DROP POLICY holds ACCESS EXCLUSIVE until commit, so policy changes on several live tables in one transaction queue traffic behind each other and can deadlock application transactions.",
  "hot-table-lock-upgrade":
    "Take the strongest lock on a hot table first. While the file holds a lock that blocks writers (foreign key, trigger or index: SHARE or stronger) and then waits for EXCLUSIVE or ACCESS EXCLUSIVE on the same table, any transaction that has read the table and then writes it closes a deadlock; after row changes (UPDATE, DELETE, upsert, SELECT FOR UPDATE), waiting for SHARE or stronger does the same with a transaction that wrote another row. PostgreSQL aborts the migration or the application's write. Dropping a foreign key (DROP CONSTRAINT, DROP COLUMN, DROP TABLE) or an index takes ACCESS EXCLUSIVE on the table it references. Put the policy, ALTER TABLE, DROP or trigger statement before the weaker ones, or move one of them to another migration.",
  "hot-table-lock-timeout": `Leave lock_timeout to the migrator on hot tables, or keep it at ${HOT_TABLE_MAX_LOCK_TIMEOUT_MS / 1000}s or less. The migrator waits at most ${ORDINARY_MIGRATION_LOCK_TIMEOUT} for each lock and reruns the whole file when a lock is busy; a file that sets its own lock_timeout gets one wait of that length instead, so an unlimited, reset or longer lock_timeout lets one waiting lock stall all traffic on the table.`,
  "maintenance-concurrent-index":
    "Move concurrent index construction to a separate rolling migration before parking or after release; keep the maintenance window short.",
  "maintenance-batched-backfill":
    "Move the batched backfill to a rolling or post-release migration, outside the parked maintenance window.",
  "maintenance-unbatched-data":
    "Split large-table UPDATE/DELETE/INSERT SELECT into a rolling or post-release batched backfill; keep only the short cutover in maintenance.",
} as const;
export type OnlineSafetyRule = keyof typeof RULES;
export type OnlineSafetyFinding = {
  file: string;
  statement: number;
  rule: OnlineSafetyRule;
  detail: string;
};

type Token = {
  value: string;
  kind: "word" | "identifier" | "literal" | "symbol";
  /** A nested dollar string's contents; its value stays '' for every other rule. */
  dollar?: string;
};
type Relation = { name: string; end: number; qualified: boolean };
type Schema = {
  keys: Map<string, string[][]>;
  indexes: Map<string, { table: string; columns: string[]; concurrent: boolean }>;
  /** Foreign keys by owning table, for the tables a drop locks. */
  foreignKeys: Map<string, { name: string; columns: string[]; references: string }[]>;
  /** The table of every index created by name. */
  indexTables: Map<string, string>;
  /** Triggers and policies static statements created, by tableObject key. */
  tableObjects: Set<string>;
};
const schemaState = (): Schema => ({
  keys: new Map(),
  indexes: new Map(),
  foreignKeys: new Map(),
  indexTables: new Map(),
  tableObjects: new Set(),
});
const word = (t: Token | undefined, value: string): boolean =>
  t?.kind === "word" && t.value.toUpperCase() === value;
const isName = (t: Token | undefined): t is Token => t?.kind === "word" || t?.kind === "identifier";
const name = (t: Token): string => (t.kind === "word" ? t.value.toLowerCase() : t.value);
const at = (ts: Token[], i: number, ...words: string[]): boolean =>
  words.every((w, j) => word(ts[i + j], w));

/** Shield quoted identifiers/literals before reusing the shared comment stripper.
 * Nested comments are flattened first; comment markers inside quotes stay data.
 * Keep dollar bodies intact for the shared statement splitter and routine stripper.
 */
function withoutComments(sql: string): string {
  const pieces: string[] = [];
  let out = "";
  for (let i = 0; i < sql.length;) {
    const rest = sql.slice(i);
    const tag = /^\$\w*\$/.exec(rest)?.[0];
    if (tag) {
      const end = sql.indexOf(tag, i + tag.length);
      if (end >= 0) {
        if (/(?:^|;)\s*DO\s+(?:LANGUAGE\s+\w+\s+)?$/i.test(out)) {
          out += `__online_safety_quote_${pieces.length}__`;
          pieces.push(tag + withoutComments(sql.slice(i + tag.length, end)) + tag);
        } else {
          out += `__online_safety_quote_${pieces.length}__`;
          pieces.push(sql.slice(i, end + tag.length));
        }
        i = end + tag.length;
        continue;
      }
    }
    const quoted = /^(?:[eE]'(?:\\.|''|[^'])*'|'(?:''|[^'])*'|"(?:""|[^"])*")/.exec(rest)?.[0];
    if (quoted) {
      const marker = `__online_safety_quote_${pieces.length}__`;
      pieces.push(quoted);
      out += marker;
      i += quoted.length;
    } else if (rest.startsWith("--")) {
      const end = sql.indexOf("\n", i);
      out += "\n";
      i = end < 0 ? sql.length : end + 1;
    } else if (rest.startsWith("/*")) {
      let depth = 1;
      i += 2;
      while (i < sql.length && depth > 0) {
        if (sql.startsWith("/*", i)) {
          depth++;
          i += 2;
        } else if (sql.startsWith("*/", i)) {
          depth--;
          i += 2;
        } else {
          if (sql[i] === "\n") out += "\n";
          i++;
        }
      }
      out += " ";
    } else {
      out += sql[i++];
    }
  }
  return stripComments(out).replace(
    /__online_safety_quote_(\d+)__/g,
    (_, index) => pieces[Number(index)]!,
  );
}

function tokens(statement: string, dollars: string[] = []): Token[] {
  // A quoted function definition is not executed by the migration.
  if (/^\s*CREATE\s+(?:OR\s+REPLACE\s+)?(?:FUNCTION|PROCEDURE)\b/i.test(statement)) return [];
  let text = dollars.length ? statement : stripRoutineBodies(statement);
  const block =
    /^\s*DO\s+(?:LANGUAGE\s+\w+\s+)?(\$\w*\$)([\s\S]*)\1\s*(?:LANGUAGE\s+\w+\s*)?;?\s*$/i.exec(
      text,
    );
  if (block) text = block[2]!;
  const result: Token[] = [];
  const lex =
    /[eE]'(?:\\.|''|[^'])*'|'(?:''|[^'])*'|"(?:""|[^"])*"|\$\w*\$|[A-Za-z_][A-Za-z0-9_$]*|\d+(?:\.\d+)?|\S/g;
  for (const match of text.matchAll(lex)) {
    const value = match[0];
    if (/^\$\w*\$$/.test(value)) {
      // Nested dollar strings (e.g. dynamic EXECUTE) are data, not static SQL.
      const end = text.indexOf(value, match.index! + value.length);
      if (end >= 0) {
        // Keep the contents for the hot-table lock rules, in place.
        dollars.push(text.slice(match.index! + value.length, end));
        // matchAll clones the regexp, so consume dollar strings before lexing.
        return tokens(
          `${text.slice(0, match.index)} '__online_safety_dollar_${dollars.length - 1}__' ${text.slice(end + value.length)}`,
          dollars,
        );
      }
    }
    const dollar = /^'__online_safety_dollar_(\d+)__'$/.exec(value);
    if (dollar) {
      result.push({ kind: "literal", value: "''", dollar: dollars[Number(dollar[1])]! });
      continue;
    }
    result.push(
      value.startsWith('"')
        ? { kind: "identifier", value: value.slice(1, -1).replaceAll('""', '"') }
        : /^([eE])?'/.test(value) || /^\d/.test(value)
          ? { kind: "literal", value }
          : /^[A-Za-z_]/.test(value)
            ? { kind: "word", value }
            : { kind: "symbol", value },
    );
  }
  return result;
}

function relation(ts: Token[], start: number): Relation | null {
  let i = start;
  if (at(ts, i, "IF", "NOT", "EXISTS")) i += 3;
  else if (at(ts, i, "IF", "EXISTS")) i += 2;
  if (word(ts[i], "ONLY")) i++;
  if (!isName(ts[i])) return null;
  const parts = [name(ts[i++]!)];
  while (ts[i]?.value === "." && isName(ts[i + 1])) {
    parts.push(name(ts[i + 1]!));
    i += 2;
  }
  const qualified = parts.length > 1;
  if (!qualified) parts.unshift("public");
  return { name: JSON.stringify(parts), end: i, qualified };
}

/** Tables of CREATE/ALTER/DROP POLICY text run as dynamic SQL in a DO block. A
 * target that isn't written in the text is the block's single constant
 * regclass, if it declares exactly one; otherwise it is unknown (null).
 */
function dynamicPolicyTargets(statement: string, ts: Token[]): (Relation | null)[] {
  const constants = constantRegclasses(statement);
  const targets: (Relation | null)[] = [];
  for (const literal of ts) {
    if (literal.kind !== "literal") continue;
    const text = literal.value.replace(/^[eE]?'|'$/g, "").replaceAll("''", "'");
    if (!/\b(?:CREATE|ALTER|DROP)\s+POLICY\b/i.test(text)) continue;
    const inner = tokens(text);
    for (let k = 0; k < inner.length; k++) {
      if (!["CREATE", "ALTER", "DROP"].some((w) => word(inner[k], w))) continue;
      if (!word(inner[k + 1], "POLICY")) continue;
      let j = k + 2;
      if (at(inner, j, "IF", "EXISTS")) j += 2;
      if (isName(inner[j])) j++;
      const table = word(inner[j], "ON") ? relation(inner, j + 1) : null;
      targets.push(table ?? (constants.length === 1 ? constants[0]! : null));
    }
  }
  return targets;
}

function constantRegclasses(statement: string): (Relation | null)[] {
  return [
    ...statement.matchAll(
      /\b[A-Za-z_]\w*\s+constant\s+regclass\s*:=\s*'((?:''|[^'])*)'\s*::\s*regclass\b/gi,
    ),
  ].map((match) => relation(tokens(match[1]!.replaceAll("''", "'")), 0));
}

// PostgreSQL table lock modes, weakest first.
const ROW_SHARE = 2;
const ROW_EXCLUSIVE = 3;
const SHARE_UPDATE_EXCLUSIVE = 4;
const SHARE = 5;
const SHARE_ROW_EXCLUSIVE = 6;
const EXCLUSIVE = 7;
const ACCESS_EXCLUSIVE = 8;
const LOCK_MODE_NAMES = [
  "",
  "ACCESS SHARE",
  "ROW SHARE",
  "ROW EXCLUSIVE",
  "SHARE UPDATE EXCLUSIVE",
  "SHARE",
  "SHARE ROW EXCLUSIVE",
  "EXCLUSIVE",
  "ACCESS EXCLUSIVE",
];
type TableLock = {
  /** UNKNOWN_TABLE when the lock may fall on any table (dropped foreign keys, unresolved dynamic targets). */
  table: Relation;
  mode: number;
  /** UPDATE, DELETE, upserts and SELECT FOR UPDATE/SHARE also hold row locks that writers wait for. */
  rowLocks: boolean;
  operation: string;
  /** From SQL held in a variable: it may run before or after any other lock in its block. */
  floating?: boolean;
  /**
   * DROP TRIGGER/POLICY IF EXISTS takes no lock on the table when the object
   * is missing. Unless an earlier statement created it, the drop may wait for
   * this lock but does not prove that the file holds it.
   */
  uncertain?: boolean;
};
const UNKNOWN_TABLE: Relation = { name: "?", end: -1, qualified: true };

/** The trigger or policy a CREATE or DROP at `i` names, as one key with its table. */
function tableObject(ts: Token[], i: number): string | null {
  let j = i + 1;
  if (at(ts, j, "OR", "REPLACE")) j += 2;
  if (word(ts[j], "CONSTRAINT")) j++;
  const kind = ["TRIGGER", "POLICY"].find((w) => word(ts[j], w));
  if (!kind) return null;
  j += at(ts, j + 1, "IF", "EXISTS") ? 3 : 1;
  if (!isName(ts[j])) return null;
  const end = ts.findIndex((t, k) => k > j && t.value === ";");
  const on = ts.findIndex((t, k) => k > j && (end < 0 || k < end) && word(t, "ON"));
  const table = on >= 0 ? relation(ts, on + 1) : null;
  return table && JSON.stringify([kind, name(ts[j]!), table.name]);
}

/** DROP … IF EXISTS of a trigger or policy that no replayed statement created. */
function mayBeMissing(ts: Token[], i: number, schema: Schema): boolean {
  if (!word(ts[i], "DROP") || !at(ts, i + 2, "IF", "EXISTS")) return false;
  const object = tableObject(ts, i);
  return !object || !schema.tableObjects.has(object);
}

/** The lock one ALTER TABLE action takes on its table (PostgreSQL 17 ALTER TABLE). */
function alterActionMode(c: Token[]): number {
  if (at(c, 0, "VALIDATE", "CONSTRAINT")) return SHARE_UPDATE_EXCLUSIVE;
  const trigger = word(c[1], "ALWAYS") || word(c[1], "REPLICA") ? 2 : 1;
  if ((word(c[0], "ENABLE") || word(c[0], "DISABLE")) && word(c[trigger], "TRIGGER"))
    return SHARE_ROW_EXCLUSIVE;
  if (
    word(c[0], "ADD") &&
    (word(c[1], "CONSTRAINT") || word(c[1], "FOREIGN")) &&
    has(c, "FOREIGN", "KEY")
  )
    return SHARE_ROW_EXCLUSIVE;
  const column = word(c[1], "COLUMN") ? 3 : 2;
  if (word(c[0], "ALTER") && at(c, column, "SET", "STATISTICS")) return SHARE_UPDATE_EXCLUSIVE;
  if ((word(c[0], "SET") || word(c[0], "RESET")) && c[1]?.value === "(")
    return SHARE_UPDATE_EXCLUSIVE;
  return ACCESS_EXCLUSIVE;
}

/**
 * Table locks a statement takes, in order. Dynamic SQL in a DO block's string
 * literals and dollar strings is read too; a placeholder target (%s, %I)
 * resolves to the block's single constant regclass, as for policies, and
 * otherwise to UNKNOWN_TABLE. Dropping a foreign key (DROP CONSTRAINT, DROP
 * COLUMN, DROP TABLE) takes ACCESS EXCLUSIVE on the table it references, and
 * dropping an index on its table; both resolve through the replayed schema,
 * and an index of unknown table locks UNKNOWN_TABLE.
 */
function tableLocks(
  ts: Token[],
  procedural: boolean,
  fallback: Relation | null,
  schema: Schema,
  dynamic = false,
): TableLock[] {
  const locks: TableLock[] = [];
  const known = (table: string): Relation => ({ name: table, end: -1, qualified: true });
  const target = (j: number) =>
    relation(ts, j) ??
    (ts[j]?.value === "%" ? (fallback ?? (dynamic ? UNKNOWN_TABLE : null)) : null);
  const push = (
    table: Relation | null,
    mode: number,
    operation: string,
    rowLocks = false,
    uncertain = false,
  ) => {
    if (table) locks.push({ table, mode, rowLocks, operation, uncertain });
  };
  const statementEnd = (i: number) => {
    const end = ts.findIndex((t, k) => k > i && t.value === ";");
    return end < 0 ? ts.length : end;
  };
  const references = (from: number, to: number) => {
    for (let k = from; k < to; k++)
      if (word(ts[k], "REFERENCES")) push(target(k + 1), SHARE_ROW_EXCLUSIVE, "foreign key");
  };
  // SQL kept in a variable may run anywhere later; count it at the end.
  const deferred: TableLock[] = [];
  for (let i = 0; i < ts.length; i++) {
    // Dynamic SQL in a DO block runs where its string appears when it is the
    // direct argument of EXECUTE or of format() inside EXECUTE.
    if (procedural && ts[i]!.kind === "literal" && !/^\d/.test(ts[i]!.value)) {
      const text = ts[i]!.dollar ?? ts[i]!.value.replace(/^[eE]?'|'$/g, "").replaceAll("''", "'");
      if (/\b(?:CREATE|ALTER|DROP|LOCK|TRUNCATE|UPDATE|DELETE|INSERT)\b/i.test(text)) {
        let k = i - 1;
        if (ts[k]?.value === "(" && word(ts[k - 1], "FORMAT")) {
          k -= 2;
          if (ts[k]?.value === "." && word(ts[k - 1], "PG_CATALOG")) k -= 2;
        }
        (word(ts[k], "EXECUTE") ? locks : deferred).push(
          ...tableLocks(tokens(text), false, fallback, schema, true),
        );
      }
      continue;
    }
    if (!commandStart(ts, i, procedural)) continue;
    const end = statementEnd(i);
    if (word(ts[i], "CREATE")) {
      let j = i + 1;
      if (at(ts, j, "OR", "REPLACE")) j += 2;
      while (["GLOBAL", "LOCAL", "TEMP", "TEMPORARY", "UNLOGGED"].some((w) => word(ts[j], w))) j++;
      if (word(ts[j], "TABLE")) references(j + 1, end);
      if (word(ts[j], "UNIQUE")) j++;
      if (word(ts[j], "INDEX")) {
        const on = ts.findIndex((t, k) => k > j && k < end && word(t, "ON"));
        const concurrent = word(ts[j + 1], "CONCURRENTLY");
        if (on >= 0)
          push(
            target(on + 1),
            concurrent ? SHARE_UPDATE_EXCLUSIVE : SHARE,
            concurrent ? "CREATE INDEX CONCURRENTLY" : "CREATE INDEX",
          );
      }
      if (word(ts[j], "CONSTRAINT")) j++;
      if (word(ts[j], "TRIGGER")) {
        const on = ts.findIndex((t, k) => k > j && k < end && word(t, "ON"));
        if (on >= 0) push(target(on + 1), SHARE_ROW_EXCLUSIVE, "CREATE TRIGGER");
      }
    }
    if (["CREATE", "ALTER", "DROP"].some((w) => word(ts[i], w)) && word(ts[i + 1], "POLICY")) {
      const on = ts.findIndex((t, k) => k > i + 1 && k < end && word(t, "ON"));
      if (on >= 0)
        push(
          target(on + 1),
          ACCESS_EXCLUSIVE,
          `${name(ts[i]!).toUpperCase()} POLICY`,
          false,
          mayBeMissing(ts, i, schema),
        );
    }
    if (at(ts, i, "DROP", "TRIGGER")) {
      const on = ts.findIndex((t, k) => k > i + 1 && k < end && word(t, "ON"));
      if (on >= 0)
        push(target(on + 1), ACCESS_EXCLUSIVE, "DROP TRIGGER", false, mayBeMissing(ts, i, schema));
    }
    if (at(ts, i, "ALTER", "TRIGGER")) {
      const on = ts.findIndex((t, k) => k > i + 1 && k < end && word(t, "ON"));
      if (on >= 0) push(target(on + 1), ACCESS_EXCLUSIVE, "ALTER TRIGGER");
    }
    if (
      word(ts[i], "CREATE") &&
      (word(ts[i + 1], "RULE") || at(ts, i + 1, "OR", "REPLACE", "RULE"))
    ) {
      const to = ts.findIndex((t, k) => k > i + 1 && k < end && word(t, "TO"));
      if (to >= 0) push(target(to + 1), ACCESS_EXCLUSIVE, "CREATE RULE");
    }
    if (at(ts, i, "DROP", "INDEX") && !word(ts[i + 2], "CONCURRENTLY")) {
      let j = i + 2;
      do {
        const index = relation(ts, j);
        if (!index) break;
        const table = schema.indexTables.get(index.name);
        push(table ? known(table) : UNKNOWN_TABLE, ACCESS_EXCLUSIVE, "DROP INDEX");
        j = index.end + 1;
      } while (ts[j - 1]?.value === ",");
    }
    if (at(ts, i, "ALTER", "TABLE")) {
      const table = target(i + 2);
      const from = table ? (relation(ts, i + 2)?.end ?? i + 4) : end;
      const actions = clauses(ts.slice(from, end));
      push(table, Math.max(...actions.map(alterActionMode)), "ALTER TABLE");
      const dropped = table ? droppedForeignKeys(schema, table.name, actions) : [];
      for (const fk of dropped)
        push(
          known(fk.references),
          ACCESS_EXCLUSIVE,
          `ALTER TABLE … DROP of foreign key ${fk.name}`,
        );
      // A foreign key the replay does not know may reference any table.
      for (const c of actions)
        if (at(c, 0, "DROP", "CONSTRAINT")) {
          const k = at(c, 2, "IF", "EXISTS") ? 4 : 2;
          if (
            isName(c[k]) &&
            /_fkey\d*$|_fk$/i.test(name(c[k]!)) &&
            !dropped.some((fk) => fk.name === name(c[k]!))
          )
            push(
              UNKNOWN_TABLE,
              ACCESS_EXCLUSIVE,
              `ALTER TABLE … DROP of foreign key ${name(c[k]!)}`,
            );
        }
      references(from, end);
    }
    if (word(ts[i], "LOCK")) {
      let j = word(ts[i + 1], "TABLE") ? i + 2 : i + 1;
      const into = ts.findIndex((t, k) => k > i && k < end && word(t, "IN"));
      const modeWords = into >= 0 ? ts.slice(into + 1, end).filter((t) => !word(t, "NOWAIT")) : [];
      const modeName = modeWords
        .slice(0, -1)
        .map((t) => t.value.toUpperCase())
        .join(" ");
      const mode = into >= 0 ? LOCK_MODE_NAMES.indexOf(modeName) : ACCESS_EXCLUSIVE;
      if (word(ts[j], "ONLY")) j++;
      do {
        const table = target(j);
        if (!table) break;
        push(table, mode > 0 ? mode : ACCESS_EXCLUSIVE, "LOCK TABLE");
        j = (relation(ts, j)?.end ?? j + 2) + 1;
      } while (ts[j - 1]?.value === ",");
    }
    if (word(ts[i], "TRUNCATE") || at(ts, i, "DROP", "TABLE")) {
      let j = word(ts[i], "DROP") || word(ts[i + 1], "TABLE") ? i + 2 : i + 1;
      do {
        const table = target(j);
        if (!table) break;
        push(table, ACCESS_EXCLUSIVE, word(ts[i], "DROP") ? "DROP TABLE" : "TRUNCATE");
        if (word(ts[i], "DROP")) {
          for (const fk of schema.foreignKeys.get(table.name) ?? [])
            push(
              known(fk.references),
              ACCESS_EXCLUSIVE,
              `DROP TABLE … with foreign key ${fk.name}`,
            );
          if (has(ts.slice(i, end), "CASCADE"))
            for (const [owner, fks] of schema.foreignKeys)
              if (fks.some((fk) => fk.references === table.name))
                push(known(owner), ACCESS_EXCLUSIVE, "DROP TABLE … CASCADE");
        }
        j = (relation(ts, j)?.end ?? j + 2) + 1;
      } while (ts[j - 1]?.value === ",");
    }
    if (word(ts[i], "UPDATE") && !word(ts[i - 1], "FOR"))
      push(target(i + 1), ROW_EXCLUSIVE, "UPDATE", true);
    if (at(ts, i, "DELETE", "FROM")) push(target(i + 2), ROW_EXCLUSIVE, "DELETE", true);
    if (at(ts, i, "INSERT", "INTO")) {
      const upsert = ts.some((_, k) => k > i && k < end && at(ts, k, "DO", "UPDATE"));
      push(target(i + 2), ROW_EXCLUSIVE, "INSERT", upsert);
    }
    if (["SELECT", "WITH", "PERFORM"].some((w) => word(ts[i], w))) {
      const locking = ts.some(
        (t, k) =>
          k > i &&
          k < end &&
          word(t, "FOR") &&
          (word(ts[k + 1], "UPDATE") ||
            word(ts[k + 1], "SHARE") ||
            at(ts, k + 1, "NO", "KEY", "UPDATE") ||
            at(ts, k + 1, "KEY", "SHARE")),
      );
      if (locking)
        for (let k = i + 1; k < end; k++)
          if (word(ts[k], "FROM") || word(ts[k], "JOIN"))
            push(relation(ts, k + 1), ROW_SHARE, "SELECT … FOR UPDATE/SHARE", true);
    }
  }
  return [...locks, ...deferred.map((lock) => ({ ...lock, floating: true }))];
}

/** The foreign keys of `table` that ALTER TABLE actions drop, by constraint or column. */
function droppedForeignKeys(
  schema: Schema,
  table: string,
  actions: Token[][],
): { name: string; columns: string[]; references: string }[] {
  const fks = schema.foreignKeys.get(table) ?? [];
  const dropped = new Set<(typeof fks)[number]>();
  for (const c of actions) {
    if (!word(c[0], "DROP")) continue;
    if (word(c[1], "CONSTRAINT")) {
      const at2 = at(c, 2, "IF", "EXISTS") ? 4 : 2;
      if (isName(c[at2])) for (const fk of fks) if (fk.name === name(c[at2]!)) dropped.add(fk);
      continue;
    }
    if (["TRIGGER", "EXPRESSION", "DEFAULT", "IDENTITY"].some((w) => word(c[1], w))) continue;
    let k = word(c[1], "COLUMN") ? 2 : 1;
    if (at(c, k, "IF", "EXISTS")) k += 2;
    if (isName(c[k])) for (const fk of fks) if (fk.columns.includes(name(c[k]!))) dropped.add(fk);
  }
  return [...dropped];
}

/**
 * Replay the foreign keys, indexes, triggers and policies a statement creates
 * or drops, so that a later file's drop knows which tables it locks. Unnamed foreign keys get
 * PostgreSQL's <table>_<columns>_fkey name, truncated as PostgreSQL does. A DO
 * block's static statements and dynamic SQL are replayed too.
 */
function recordTableObjects(
  ts: Token[],
  schema: Schema,
  procedural = false,
  conditional = procedural,
): void {
  const add = (table: string, fkName: string, fkColumns: string[], references: Relation | null) => {
    if (!references) return;
    const list = schema.foreignKeys.get(table) ?? [];
    schema.foreignKeys.set(table, [
      ...list.filter((fk) => fk.name !== fkName),
      { name: fkName, columns: fkColumns, references: references.name },
    ]);
  };
  const bare = (table: string) => (JSON.parse(table) as string[]).at(-1)!;
  /** PostgreSQL's makeObjectName: shorten the longer part until the name fits in 63 bytes. */
  const autoName = (table: string, cols: string[]) => {
    const name1 = bare(table);
    const name2 = cols.join("_");
    let chars1 = name1.length;
    let chars2 = name2.length;
    const available = 63 - (1 + "fkey".length + 1);
    while (chars1 + chars2 > available) {
      if (chars1 > chars2) chars1--;
      else chars2--;
    }
    return `${name1.slice(0, chars1)}_${name2.slice(0, chars2)}_fkey`;
  };
  /** One CREATE TABLE element or ALTER TABLE ADD action, without the ADD. */
  const element = (table: string, e: Token[]) => {
    let k = 0;
    let constraint: string | null = null;
    if (word(e[k], "CONSTRAINT") && isName(e[k + 1])) {
      constraint = name(e[k + 1]!);
      k += 2;
    }
    if (at(e, k, "FOREIGN", "KEY")) {
      const cols = columns(e, k + 2);
      const ref = e.findIndex((t, n) => n > k && word(t, "REFERENCES"));
      if (ref >= 0) add(table, constraint ?? autoName(table, cols), cols, relation(e, ref + 1));
      return;
    }
    if (constraint || ["PRIMARY", "UNIQUE", "CHECK", "EXCLUDE", "LIKE"].some((w) => word(e[k], w)))
      return;
    if (word(e[k], "COLUMN")) k++;
    if (at(e, k, "IF", "NOT", "EXISTS")) k += 3;
    if (!isName(e[k])) return;
    const column = name(e[k]!);
    const ref = e.findIndex((t, n) => n > k && word(t, "REFERENCES"));
    if (ref < 0) return;
    const named = word(e[ref - 2], "CONSTRAINT") && isName(e[ref - 1]) ? name(e[ref - 1]!) : null;
    add(table, named ?? autoName(table, [column]), [column], relation(e, ref + 1));
  };
  for (let i = 0; i < ts.length; i++) {
    if (procedural && ts[i]!.kind === "literal" && !/^\d/.test(ts[i]!.value)) {
      const text = ts[i]!.dollar ?? ts[i]!.value.replace(/^[eE]?'|'$/g, "").replaceAll("''", "'");
      if (/\b(?:CREATE|ALTER|DROP)\b/i.test(text))
        recordTableObjects(tokens(text), schema, false, true);
      continue;
    }
    if (!commandStart(ts, i, procedural)) continue;
    const endAt = ts.findIndex((t, k) => k > i && t.value === ";");
    const end = endAt < 0 ? ts.length : endAt;
    // A conditional CREATE in a DO block may not have run.
    if (!conditional && word(ts[i], "CREATE")) {
      const object = tableObject(ts, i);
      if (object) schema.tableObjects.add(object);
    }
    if (word(ts[i], "DROP")) {
      const object = tableObject(ts, i);
      if (object) schema.tableObjects.delete(object);
    }
    if (word(ts[i], "ALTER")) {
      const object = tableObject(ts, i);
      const to = ts.findIndex((t, k) => k > i && k < end && word(t, "TO"));
      if (object && word(ts[to - 1], "RENAME") && isName(ts[to + 1])) {
        const [kind, , table] = JSON.parse(object) as string[];
        // Nothing is known about the new name unless the rename surely ran.
        if (schema.tableObjects.delete(object) && !conditional)
          schema.tableObjects.add(JSON.stringify([kind, name(ts[to + 1]!), table]));
      }
    }
    if (word(ts[i], "CREATE")) {
      let j = i + 1;
      while (["GLOBAL", "LOCAL", "TEMP", "TEMPORARY", "UNLOGGED"].some((w) => word(ts[j], w))) j++;
      if (word(ts[j], "TABLE")) {
        const table = relation(ts, j + 1);
        if (table && ts[table.end]?.value === "(") {
          const close = (() => {
            let depth = 0;
            for (let k = table.end; k < end; k++) {
              if (ts[k]!.value === "(") depth++;
              if (ts[k]!.value === ")" && --depth === 0) return k;
            }
            return end;
          })();
          schema.foreignKeys.delete(table.name);
          for (const e of clauses(ts.slice(table.end + 1, close))) element(table.name, e);
        }
      }
      if (word(ts[j], "UNIQUE")) j++;
      if (word(ts[j], "INDEX")) {
        let k = j + 1;
        if (word(ts[k], "CONCURRENTLY")) k++;
        const index = word(ts[k], "ON") ? null : relation(ts, k);
        const on = index?.end ?? k;
        const table = word(ts[on], "ON") ? relation(ts, on + 1) : null;
        if (index && table) schema.indexTables.set(indexName(index, table.name), table.name);
      }
    }
    if (at(ts, i, "ALTER", "TABLE")) {
      const table = relation(ts, i + 2);
      if (!table) continue;
      const actions = clauses(ts.slice(table.end, end));
      const dropped = new Set(droppedForeignKeys(schema, table.name, actions));
      if (dropped.size)
        schema.foreignKeys.set(
          table.name,
          (schema.foreignKeys.get(table.name) ?? []).filter((fk) => !dropped.has(fk)),
        );
      for (const c of actions) {
        if (word(c[0], "ADD")) element(table.name, c.slice(1));
        if (at(c, 0, "RENAME", "CONSTRAINT") && isName(c[2]) && word(c[3], "TO") && isName(c[4]))
          for (const fk of schema.foreignKeys.get(table.name) ?? [])
            if (fk.name === name(c[2]!)) fk.name = name(c[4]!);
        {
          const k = at(c, 0, "RENAME", "COLUMN") ? 2 : 1;
          if (
            word(c[0], "RENAME") &&
            !word(c[1], "CONSTRAINT") &&
            !word(c[1], "TO") &&
            isName(c[k]) &&
            word(c[k + 1], "TO") &&
            isName(c[k + 2])
          )
            for (const fk of schema.foreignKeys.get(table.name) ?? [])
              fk.columns = fk.columns.map((column) =>
                column === name(c[k]!) ? name(c[k + 2]!) : column,
              );
        }
        if (at(c, 0, "RENAME", "TO") && isName(c[2])) {
          // The foreign keys, the references to it and its indexes follow the table.
          const renamed = JSON.stringify([(JSON.parse(table.name) as string[])[0], name(c[2]!)]);
          const own = schema.foreignKeys.get(table.name);
          schema.foreignKeys.delete(table.name);
          if (own) schema.foreignKeys.set(renamed, own);
          for (const fks of schema.foreignKeys.values())
            for (const fk of fks) if (fk.references === table.name) fk.references = renamed;
          for (const [index, owner] of schema.indexTables)
            if (owner === table.name) schema.indexTables.set(index, renamed);
          // So do its triggers and policies, if the rename surely ran.
          for (const object of [...schema.tableObjects]) {
            const [kind, objectName, owner] = JSON.parse(object) as string[];
            if (owner !== table.name) continue;
            schema.tableObjects.delete(object);
            if (!conditional) schema.tableObjects.add(JSON.stringify([kind, objectName, renamed]));
          }
        }
      }
    }
    if (at(ts, i, "DROP", "TABLE")) {
      let j = i + 2;
      do {
        const table = relation(ts, j);
        if (!table) break;
        schema.foreignKeys.delete(table.name);
        for (const object of schema.tableObjects)
          if ((JSON.parse(object) as string[])[2] === table.name)
            schema.tableObjects.delete(object);
        for (const [index, owner] of schema.indexTables)
          if (owner === table.name) schema.indexTables.delete(index);
        j = table.end + 1;
      } while (ts[j - 1]?.value === ",");
    }
    if (at(ts, i, "DROP", "INDEX")) {
      let j = word(ts[i + 2], "CONCURRENTLY") ? i + 3 : i + 2;
      do {
        const index = relation(ts, j);
        if (!index) break;
        schema.indexTables.delete(index.name);
        j = index.end + 1;
      } while (ts[j - 1]?.value === ",");
    }
  }
}

/** A lock_timeout the statement sets that is unlimited, reset or above the hot-table bound. */
function longLockTimeout(ts: Token[]): string | null {
  const tooLong = (raw: string): boolean => {
    const value = /^(\d+(?:\.\d+)?)\s*(us|ms|s|min|h|d)?$/i.exec(raw.trim());
    if (!value) return true;
    const scale = { us: 0.001, ms: 1, s: 1_000, min: 60_000, h: 3_600_000, d: 86_400_000 };
    const ms = Number(value[1]) * scale[(value[2]?.toLowerCase() ?? "ms") as keyof typeof scale];
    return ms === 0 || ms > HOT_TABLE_MAX_LOCK_TIMEOUT_MS;
  };
  const unquote = (t: Token | undefined) => t?.value.replace(/^[eE]?'|'$/g, "") ?? "";
  for (let i = 0; i < ts.length; i++) {
    if (word(ts[i], "RESET") && word(ts[i + 1], "LOCK_TIMEOUT")) return "RESET";
    if (word(ts[i], "SET") && commandStart(ts, i, true)) {
      const j = word(ts[i + 1], "LOCAL") || word(ts[i + 1], "SESSION") ? i + 2 : i + 1;
      if (word(ts[j], "LOCK_TIMEOUT") && (ts[j + 1]?.value === "=" || word(ts[j + 1], "TO"))) {
        const value = ts[j + 2];
        if (word(value, "DEFAULT") || tooLong(unquote(value))) return unquote(value);
      }
    }
    if (
      isName(ts[i]) &&
      name(ts[i]!).toLowerCase() === "set_config" &&
      ts[i + 1]?.value === "(" &&
      ts[i + 2]?.kind === "literal" &&
      unquote(ts[i + 2]).toLowerCase() === "lock_timeout" &&
      ts[i + 3]?.value === "," &&
      ts[i + 4]?.kind === "literal" &&
      tooLong(unquote(ts[i + 4]))
    )
      return unquote(ts[i + 4]);
  }
  return null;
}

function hotTable(table: Relation): string | null {
  const parts = JSON.parse(table.name) as string[];
  return parts.length === 2 && parts[0] === "public" && HOT_TABLES.has(parts[1]!)
    ? parts[1]!
    : null;
}

function indexName(index: Relation, table: string): string {
  if (index.qualified) return index.name;
  return JSON.stringify([
    (JSON.parse(table) as string[])[0],
    (JSON.parse(index.name) as string[])[1],
  ]);
}

/** Split ALTER actions / table columns at commas, never inside CHECK/default expressions. */
function clauses(ts: Token[]): Token[][] {
  const out: Token[][] = [[]];
  let depth = 0;
  for (const t of ts) {
    if (t.value === "(") depth++;
    if (t.value === ")") depth--;
    if (t.value === "," && depth === 0) out.push([]);
    else out[out.length - 1]!.push(t);
  }
  return out;
}
function has(ts: Token[], ...words: string[]): boolean {
  return ts.some((_, i) => at(ts, i, ...words));
}

/** Command positions, not words in FK actions, privileges, triggers or columns.
 * DML can also start a CTE body, or follow the last CTE's closing parenthesis.
 */
function commandStart(ts: Token[], i: number, procedural: boolean): boolean {
  if (i === 0) return true;
  const previous = ts[i - 1];
  if (previous?.value === ";") return true;
  if (procedural && ["BEGIN", "THEN", "ELSE", "LOOP"].some((w) => word(previous, w))) return true;
  if (!["UPDATE", "DELETE", "INSERT"].some((w) => word(ts[i], w))) return false;
  if (previous?.value === "(" && (word(ts[i - 2], "AS") || word(ts[i - 2], "MATERIALIZED")))
    return true;
  if (previous?.value !== ")") return false;
  let start = i - 1;
  while (start > 0 && ts[start - 1]?.value !== ";") start--;
  return has(ts.slice(start, i), "WITH");
}

function topLevel(ts: Token[]): Token[] {
  let depth = 0;
  return ts.filter((t) => {
    if (t.value === "(") {
      depth++;
      return false;
    }
    if (t.value === ")") {
      depth--;
      return false;
    }
    return depth === 0;
  });
}
function cteNames(ts: Token[]): Set<string> {
  const names = new Set<string>();
  if (!word(ts[0], "WITH")) return names;
  let i = word(ts[1], "RECURSIVE") ? 2 : 1;
  while (i < ts.length) {
    const cte = relation(ts, i);
    if (!cte) break;
    i = cte.end;
    if (ts[i]?.value === "(") {
      while (i < ts.length && ts[i]?.value !== ")") i++;
      i++;
    }
    if (!word(ts[i++], "AS")) break;
    if (word(ts[i], "NOT")) i++;
    if (word(ts[i], "MATERIALIZED")) i++;
    if (ts[i++]?.value !== "(") break;
    names.add(cte.name);
    let depth = 1;
    while (i < ts.length && depth) {
      if (ts[i]?.value === "(") depth++;
      if (ts[i]?.value === ")") depth--;
      i++;
    }
    if (ts[i++]?.value !== ",") break;
  }
  return names;
}
function columns(ts: Token[], start: number): string[] {
  if (ts[start]?.value !== "(") return [];
  const end = ts.findIndex((t, i) => i > start && t.value === ")");
  if (end < 0) return [];
  const parts = clauses(ts.slice(start + 1, end));
  return parts.every((p) => p.length === 1 && isName(p[0])) ? parts.map((p) => name(p[0]!)) : [];
}

/** Only simple literal equalities on a known unique key prove a bounded write.
 * OR, subqueries, USING/FROM joins, range predicates and arbitrary LIMITs do not.
 */
function bounded(ts: Token[], table: string, schema: Schema): boolean {
  const where = ts.findIndex((t) => word(t, "WHERE"));
  if (where < 0 || has(ts, "OR") || has(ts, "SELECT") || has(ts, "FROM") || has(ts, "USING"))
    return false;
  const stop = ts.findIndex((t, i) => i > where && (word(t, "RETURNING") || t.value === ";"));
  const predicate = ts
    .slice(where + 1, stop < 0 ? undefined : stop)
    .filter((t) => t.value !== "(" && t.value !== ")");
  const tableName = (JSON.parse(table) as string[]).at(-1)!;
  const alias = word(ts[0], "AS")
    ? ts[1]
    : !word(ts[0], "SET") && !word(ts[0], "WHERE")
      ? ts[0]
      : undefined;
  const equality = new Set<string>();
  for (let i = 0; i < predicate.length;) {
    let column = predicate[i++];
    if (!isName(column)) return false;
    if (predicate[i]?.value === ".") {
      if (name(column) !== tableName && (!isName(alias) || name(column) !== name(alias)))
        return false;
      column = predicate[++i];
      i++;
    }
    if (!isName(column) || predicate[i++]?.value !== "=") return false;
    const literal = predicate[i++];
    if (literal?.kind !== "literal" && !word(literal, "TRUE") && !word(literal, "FALSE"))
      return false;
    if (predicate[i]?.value === ":" && predicate[i + 1]?.value === ":") {
      const cast = relation(predicate, i + 2);
      if (!cast) return false;
      i = cast.end;
    }
    equality.add(name(column));
    if (i < predicate.length && !word(predicate[i++], "AND")) return false;
  }
  return (schema.keys.get(table) ?? []).some(
    (key) => key.length > 0 && key.every((col) => equality.has(col)),
  );
}

function exceptions(sql: string): Set<string> {
  const accepted = new Set<string>();
  for (const line of leadingCommentBlock(sql)) {
    const match = /^--\s*online-safety-exception\s*:\s*([\w-]+)\s*:\s*(.*)$/i.exec(line);
    if (!match) continue;
    const reason = match[2]!.trim().replace(/\s+/g, " ");
    if (
      !placeholderReason(reason) &&
      reason.split(" ").filter((w) => /[a-z0-9]/i.test(w)).length >= MIN_JUSTIFICATION_WORDS
    )
      accepted.add(match[1]!.toLowerCase());
  }
  return accepted;
}

function batched(sql: string, statements: string[]): boolean {
  const line = sql.replaceAll("\r\n", "\n").split("\n")[1]?.trim() ?? "";
  const match =
    /^-- opengeni:batched-backfill batch-size=(\d+) lock-timeout=\d+(?:ms|s|min) statement-timeout=\d+(?:ms|s|min)$/.exec(
      line,
    );
  if (!match || statements.length !== 1 || Number(match[1]) < 1 || Number(match[1]) > 10000)
    return false;
  const ts = tokens(statements[0]!);
  return (
    word(ts[0], "WITH") &&
    has(ts, "UPDATE") &&
    has(ts, "RETURNING") &&
    ts.some((t, i) => word(t, "LIMIT") && ts[i + 1]?.value === match[1])
  );
}

function analyze(
  file: string,
  sql: string,
  schema: Schema,
  governedFrom: number,
): OnlineSafetyFinding[] {
  const ordinal = migrationOrdinal(file);
  if (ordinal === null) return [];
  const normalized = sql.replace(/^\uFEFF/, "").replaceAll("\r\n", "\n");
  const maintenance =
    headerValue(normalized, "deployment-mode")?.first.toLowerCase() === "maintenance";
  const contract = headerValue(normalized, "contract-step");
  const contracted =
    contract !== null &&
    !placeholderReason(contract.full) &&
    contract.full.length >= MIN_CONTRACT_STEP_CHARS;
  const suppressed = exceptions(normalized);
  const statements = splitStatements(withoutComments(normalized));
  const batch = batched(normalized, statements);
  const created = new Set<string>();
  const temporaryAliases = new Set<string>();
  const alteredHere = new Set<string>();
  const policyTables = new Set<string>();
  const priorIndexes = new Map(schema.indexes);
  const findings: OnlineSafetyFinding[] = [];
  const add = (rule: OnlineSafetyRule, statement: number, operation: string) => {
    if (
      ordinal < governedFrom ||
      suppressed.has(rule) ||
      findings.some((f) => f.statement === statement && f.rule === rule)
    )
      return;
    findings.push({
      file,
      statement,
      rule,
      detail: `${operation}. ${RULES[rule]} Or add a header: -- ${EXCEPTION_KEY}: ${rule}: <specific reason of at least six words, not a placeholder>. See docs/migrations-expand-contract.md.`,
    });
  };
  if (
    maintenance &&
    /^--\s*opengeni:batched-backfill\b/i.test(leadingCommentBlock(normalized)[1] ?? "")
  )
    add("maintenance-batched-backfill", 1, "Batched backfill while parked");
  const existing = (table: Relation) =>
    !created.has(table.name) && (table.qualified || !temporaryAliases.has(table.name));
  const dataRule = maintenance ? "maintenance-unbatched-data" : "unbatched-data";
  // The strongest lock this file holds on each hot table, starting with the
  // runner's ACCESS EXCLUSIVE preamble for LOCK_FIRST_MIGRATIONS files.
  // Writers wait for a table lock of SHARE or stronger (blocksWriters) and
  // for row locks; the cycle closes when this file then waits for a lock
  // that conflicts with what such a waiting writer already holds: ACCESS
  // SHARE from its earlier read (EXCLUSIVE or stronger) or ROW EXCLUSIVE from
  // its earlier write (SHARE or stronger).
  type Held = { mode: number; blocksWriters: boolean; rowLocks: boolean };
  const held = new Map<string, Held>();
  for (const table of LOCK_FIRST_MIGRATIONS[file] ?? [])
    held.set(table, { mode: ACCESS_EXCLUSIVE, blocksWriters: true, rowLocks: false });
  const upgrades = (prior: Held | undefined, mode: number) =>
    !!prior &&
    mode > prior.mode &&
    ((prior.blocksWriters && mode >= EXCLUSIVE) ||
      (prior.rowLocks && prior.mode < SHARE && mode >= SHARE));
  const heldDescription = (prior: Held) =>
    prior.blocksWriters ? LOCK_MODE_NAMES[prior.mode] : "row locks";
  const hotLocksGoverned = !maintenance && ordinal >= HOT_TABLE_LOCKS_FROM_ORDINAL;
  let writerBlockingHotLock: { table: string; mode: number } | null = null;
  let longTimeout: { statement: number; value: string } | null = null;
  for (const [statementIndex, statement] of statements.entries()) {
    const number = statementIndex + 1;
    const ts = tokens(statement);
    const procedural = /^\s*DO\b/i.test(statement);
    if (hotLocksGoverned) {
      const fallbacks = constantRegclasses(statement);
      let upgraded = false;
      const statementLocks = tableLocks(
        ts,
        procedural,
        fallbacks.length === 1 ? fallbacks[0]! : null,
        schema,
      );
      // SQL held in a variable may run before or after the block's other
      // locks on the same table, so either order counts. An unresolved
      // target may be any hot table the other lock is on.
      const hotOf = (lock: TableLock) =>
        lock.table === UNKNOWN_TABLE ? "?" : existing(lock.table) ? hotTable(lock.table) : null;
      for (const floating of statementLocks.filter((lock) => lock.floating)) {
        const floatingTable = hotOf(floating);
        if (!floatingTable || upgraded) continue;
        for (const other of statementLocks) {
          const otherTable = other === floating ? null : hotOf(other);
          if (!otherTable) continue;
          const table = floatingTable === "?" ? otherTable : floatingTable;
          if (table === "?" || (otherTable !== "?" && otherTable !== table)) continue;
          const [low, high] = other.mode <= floating.mode ? [other, floating] : [floating, other];
          const first = {
            mode: low.mode,
            blocksWriters: low.mode >= SHARE,
            rowLocks: low.rowLocks,
          };
          if (!upgrades(first, high.mode)) continue;
          upgraded = true;
          add(
            "hot-table-lock-upgrade",
            number,
            `${floating.operation} from SQL held in a variable may run before or after ${other.operation} in the same block, which would wait for ${LOCK_MODE_NAMES[high.mode]} on ${table} while holding ${heldDescription(first)} on it`,
          );
          break;
        }
      }
      for (const lock of statementLocks) {
        if (lock.table === UNKNOWN_TABLE) {
          // It may lock any table; check every hot table this file holds.
          for (const [table, prior] of held)
            if (!upgraded && upgrades(prior, lock.mode)) {
              upgraded = true;
              add(
                "hot-table-lock-upgrade",
                number,
                `${lock.operation} may wait for ${LOCK_MODE_NAMES[lock.mode]} on ${table} (its target is unknown) while this file already holds ${heldDescription(prior)} on it`,
              );
            }
          continue;
        }
        const table = existing(lock.table) ? hotTable(lock.table) : null;
        if (!table) continue;
        const prior = held.get(table);
        if (!upgraded && upgrades(prior, lock.mode)) {
          upgraded = true;
          add(
            "hot-table-lock-upgrade",
            number,
            `${lock.operation} waits for ${LOCK_MODE_NAMES[lock.mode]} on ${table} while this file already holds ${heldDescription(prior!)} on it`,
          );
        }
        if (lock.mode >= SHARE && !writerBlockingHotLock)
          writerBlockingHotLock = { table, mode: lock.mode };
        if (lock.uncertain) continue;
        held.set(table, {
          mode: Math.max(prior?.mode ?? 0, lock.mode),
          blocksWriters: !!prior?.blocksWriters || lock.mode >= SHARE,
          rowLocks: !!prior?.rowLocks || lock.rowLocks,
        });
      }
      const timeout = longLockTimeout(ts);
      if (timeout !== null && !longTimeout) longTimeout = { statement: number, value: timeout };
    }
    recordTableObjects(ts, schema, procedural);
    if (procedural && !maintenance && ordinal >= MULTI_TABLE_POLICY_FROM_ORDINAL)
      for (const table of dynamicPolicyTargets(statement, ts)) {
        if (!table) {
          add(
            "multi-table-policy",
            number,
            "Dynamic row policy change whose table is not one constant regclass",
          );
          continue;
        }
        if (!existing(table)) continue;
        policyTables.add(table.name);
        if (policyTables.size > 1)
          add("multi-table-policy", number, "Row policy changes on several existing tables");
      }
    for (let i = 0; i < ts.length; i++) {
      if (!commandStart(ts, i, procedural)) continue;
      if (at(ts, i, "CREATE")) {
        let j = i + 1;
        if (word(ts[j], "GLOBAL") || word(ts[j], "LOCAL")) j++;
        const temporary = word(ts[j], "TEMP") || word(ts[j], "TEMPORARY");
        if (word(ts[j], "TEMP") || word(ts[j], "TEMPORARY") || word(ts[j], "UNLOGGED")) j++;
        if (word(ts[j], "TABLE")) {
          const table = relation(ts, j + 1);
          if (table && !procedural && (temporary || !at(ts, j + 1, "IF", "NOT", "EXISTS"))) {
            if (temporary) {
              temporaryAliases.add(table.name);
              created.add(JSON.stringify(["pg_temp", (JSON.parse(table.name) as string[])[1]]));
            } else created.add(table.name);
            const keys: string[][] = [];
            let end = table.end + 1;
            let depth = 1;
            while (end < ts.length && depth > 0) {
              if (ts[end]?.value === "(") depth++;
              if (ts[end]?.value === ")") depth--;
              end++;
            }
            for (const c of clauses(ts.slice(table.end + 1, end - 1))) {
              const primary = c.findIndex((t, k) => word(t, "PRIMARY") && word(c[k + 1], "KEY"));
              const unique = c.findIndex((t) => word(t, "UNIQUE"));
              const pos = primary >= 0 ? primary + 2 : unique >= 0 ? unique + 1 : -1;
              if (pos < 0) continue;
              const key = columns(c, pos);
              if (key.length) keys.push(key);
              else if (isName(c[0]) && !word(c[0], "CONSTRAINT")) keys.push([name(c[0])]);
            }
            if (!temporary) schema.keys.set(table.name, keys);
          }
        }
        const unique = word(ts[j], "UNIQUE");
        if (unique) j++;
        if (word(ts[j], "INDEX")) {
          j++;
          const concurrent = word(ts[j], "CONCURRENTLY");
          if (concurrent) j++;
          const index = word(ts[j], "ON") ? null : relation(ts, j);
          const on = index?.end ?? j;
          if (!word(ts[on], "ON")) continue;
          const table = relation(ts, on + 1);
          if (!table) continue;
          if (maintenance && concurrent)
            add("maintenance-concurrent-index", number, "Concurrent index build while parked");
          if (!maintenance && !concurrent && existing(table))
            add("nonconcurrent-index", number, "Non-concurrent index on an existing table");
          if (unique && index && !procedural) {
            const start = word(ts[table.end], "USING") ? table.end + 2 : table.end;
            const key = columns(ts, start);
            schema.indexes.set(indexName(index, table.name), {
              table: table.name,
              columns: key,
              concurrent: concurrent && !has(ts.slice(start), "WHERE") && key.length > 0,
            });
            if (key.length && !has(ts.slice(start), "WHERE"))
              schema.keys.set(table.name, [...(schema.keys.get(table.name) ?? []), key]);
          }
        }
      }
      if (at(ts, i, "ALTER", "TABLE")) {
        const table = relation(ts, i + 2);
        if (!table) continue;
        const end = ts.findIndex((t, k) => k >= table.end && t.value === ";");
        const actions = clauses(ts.slice(table.end, end < 0 ? undefined : end));
        // A multi-action ALTER acquires its strongest lock before any action.
        // Ordinary files are one transaction: prior ALTER locks also survive.
        if (actions.some((c) => !at(c, 0, "VALIDATE", "CONSTRAINT"))) alteredHere.add(table.name);
        for (const c of actions) {
          const surface = topLevel(c);
          if (existing(table) && !maintenance) {
            if (at(c, 0, "VALIDATE", "CONSTRAINT") && alteredHere.has(table.name))
              add(
                "constraint-validation",
                number,
                "VALIDATE retains an earlier ALTER lock until this file commits; use a separate migration",
              );
            if (word(c[0], "ADD")) {
              if (
                (has(c, "FOREIGN", "KEY") || has(c, "REFERENCES") || has(c, "CHECK")) &&
                !has(surface, "NOT", "VALID")
              )
                add("constraint-validation", number, "Validating constraint on an existing table");
              if (has(c, "PRIMARY", "KEY") || has(c, "UNIQUE")) {
                const using = c.findIndex((_, k) => at(c, k, "USING", "INDEX"));
                const index = using >= 0 ? relation(c, using + 2) : null;
                const prior = index && priorIndexes.get(indexName(index, table.name));
                if (
                  has(c, "PRIMARY", "KEY") ||
                  !prior ||
                  !prior.concurrent ||
                  prior.table !== table.name
                )
                  add(
                    "table-rewrite",
                    number,
                    "PRIMARY KEY (may scan for NOT NULL) or UNIQUE without an earlier concurrent unique index",
                  );
              }
              const defaultAt = c.findIndex((t) => word(t, "DEFAULT"));
              if (
                defaultAt >= 0 &&
                c
                  .slice(defaultAt + 1)
                  .some(
                    (t, k, tail) =>
                      isName(t) &&
                      /^(?:now|random|gen_random_uuid|uuid_generate_v(?:\d|1mc)|uuidv[47]|nextval|setval|clock_timestamp|timeofday)$/i.test(
                        name(t),
                      ) &&
                      tail[k + 1]?.value === "(",
                  )
              )
                add("table-rewrite", number, "ADD COLUMN with a per-row or policy-listed default");
              if (has(c, "GENERATED", "ALWAYS", "AS") && has(c, "STORED"))
                add("table-rewrite", number, "Stored generated column rewrites existing rows");
              let column = word(c[1], "COLUMN") ? 2 : 1;
              if (at(c, column, "IF", "NOT", "EXISTS")) column += 3;
              const columnDefinition = ![
                "CONSTRAINT",
                "CHECK",
                "FOREIGN",
                "PRIMARY",
                "UNIQUE",
                "EXCLUDE",
              ].some((w) => word(c[1], w));
              const type = columnDefinition ? relation(c, column + 1) : null;
              const typeName = type && (JSON.parse(type.name) as string[]).at(-1);
              if (
                (typeName && /^(?:smallserial|serial|bigserial|serial[248])$/.test(typeName)) ||
                has(surface, "AS", "IDENTITY")
              )
                add(
                  "table-rewrite",
                  number,
                  "Serial/identity columns fill every existing row from a sequence",
                );
            }
            const alteration = word(c[1], "COLUMN") ? 3 : 2;
            if (
              word(c[0], "ALTER") &&
              (at(c, alteration, "SET", "NOT", "NULL") ||
                at(c, alteration, "TYPE") ||
                at(c, alteration, "SET", "DATA", "TYPE"))
            )
              add("table-rewrite", number, "ALTER COLUMN TYPE/SET DATA TYPE/SET NOT NULL");
            if (at(c, 0, "SET", "TABLESPACE") || at(c, 0, "SET", "ACCESS", "METHOD"))
              add("table-rewrite", number, "ALTER TABLE SET TABLESPACE/ACCESS METHOD");
            if (at(c, 0, "SET", "LOGGED") || at(c, 0, "SET", "UNLOGGED"))
              add("table-rewrite", number, "Changing table logging rewrites existing rows");
            if (
              !contracted &&
              ((word(c[0], "DROP") && !word(c[1], "CONSTRAINT")) ||
                (word(c[0], "RENAME") && !word(c[1], "CONSTRAINT")))
            )
              add("unannotated-contract", number, "DROP/RENAME on an existing table");
          }
          // Losing a key invalidates any later bounded-write proof. Conservative
          // invalidation is preferable to guessing which constraint survived.
          if (word(c[0], "DROP") || word(c[0], "RENAME")) schema.keys.delete(table.name);
        }
      }
      if (at(ts, i, "DROP", "INDEX")) {
        const index = relation(ts, word(ts[i + 2], "CONCURRENTLY") ? i + 3 : i + 2);
        if (index) {
          schema.keys.delete(schema.indexes.get(index.name)?.table ?? "");
          schema.indexes.delete(index.name);
          priorIndexes.delete(index.name);
        }
      }
      if (at(ts, i, "DROP", "TABLE") || word(ts[i], "TRUNCATE")) {
        let j = word(ts[i], "DROP") || word(ts[i + 1], "TABLE") ? i + 2 : i + 1;
        do {
          const table = relation(ts, j);
          if (!table) break;
          if (!maintenance && existing(table) && !contracted)
            add("unannotated-contract", number, "DROP TABLE/TRUNCATE on an existing table");
          if (word(ts[i], "DROP")) {
            created.delete(table.name);
            if (!table.qualified) temporaryAliases.delete(table.name);
            schema.keys.delete(table.name);
            for (const [key, index] of schema.indexes)
              if (index.table === table.name) {
                schema.indexes.delete(key);
                priorIndexes.delete(key);
              }
          }
          j = table.end + 1;
        } while (ts[j - 1]?.value === ",");
      }
      if (!maintenance && word(ts[i], "LOCK")) add("explicit-lock", number, "Explicit table lock");
      if (["CREATE", "ALTER", "DROP"].some((w) => word(ts[i], w)) && word(ts[i + 1], "POLICY")) {
        let j = i + 2;
        if (at(ts, j, "IF", "EXISTS")) j += 2;
        if (isName(ts[j])) j++;
        const table = word(ts[j], "ON") ? relation(ts, j + 1) : null;
        if (table && existing(table)) {
          policyTables.add(table.name);
          if (!maintenance && ordinal >= MULTI_TABLE_POLICY_FROM_ORDINAL && policyTables.size > 1)
            add("multi-table-policy", number, "Row policy changes on several existing tables");
        }
      }
      if (!maintenance && (word(ts[i], "CLUSTER") || word(ts[i], "VACUUM"))) {
        if (word(ts[i], "CLUSTER") && word(ts[i + 1], "ON")) continue;
        const full = word(ts[i], "CLUSTER") || has(ts.slice(i), "FULL");
        let j = i + 1;
        if (ts[j]?.value === "(") {
          while (j < ts.length && ts[j]?.value !== ")") j++;
          j++;
        } else {
          while (["FULL", "VERBOSE", "ANALYZE", "FREEZE"].some((w) => word(ts[j], w))) j++;
        }
        const table = relation(ts, j);
        if (full && (!table || existing(table)))
          add("table-rewrite", number, "CLUSTER/VACUUM FULL rewrites tables");
      }
      const update = word(ts[i], "UPDATE") && !word(ts[i + 1], "SET");
      const deletion = at(ts, i, "DELETE", "FROM");
      if (update || deletion) {
        const table = relation(ts, i + (deletion ? 2 : 1));
        if (!table || word(ts[i - 1], "FOR")) continue;
        const end = ts.findIndex((t, k) => k >= table.end && t.value === ";");
        const tail = ts.slice(table.end, end < 0 ? undefined : end);
        if (update && !has(tail, "SET")) continue;
        if (existing(table) && !batch && !bounded(tail, table.name, schema))
          add(dataRule, number, "Unbounded UPDATE/DELETE on an existing table");
      }
      if (at(ts, i, "INSERT", "INTO")) {
        const end = ts.findIndex((t, k) => k > i && t.value === ";");
        const tail = ts.slice(i + 2, end < 0 ? undefined : end);
        if (!has(tail, "SELECT")) continue;
        const query = word(ts[0], "WITH") ? ts : tail;
        const ctes = cteNames(ts);
        for (let j = 0; j < query.length; j++) {
          if (!word(query[j], "FROM") && !word(query[j], "JOIN")) continue;
          const source = relation(query, j + 1);
          if (
            !source ||
            !existing(source) ||
            ctes.has(source.name) ||
            query[source.end]?.value === "("
          )
            continue;
          const parts = JSON.parse(source.name) as string[];
          if (parts[0] === "pg_catalog" || parts[0] === "information_schema") continue;
          if (!bounded(query.slice(source.end), source.name, schema))
            add(dataRule, number, "INSERT SELECT reads a potentially large existing table");
        }
      }
    }
  }
  if (longTimeout && writerBlockingHotLock)
    add(
      "hot-table-lock-timeout",
      longTimeout.statement,
      `lock_timeout ${longTimeout.value} in a file that takes ${LOCK_MODE_NAMES[writerBlockingHotLock.mode]} on ${writerBlockingHotLock.table}`,
    );
  return findings;
}

export function analyzeMigrationOnlineSafety(
  file: string,
  sql: string,
  governedFrom = ONLINE_SAFETY_FROM_ORDINAL,
): OnlineSafetyFinding[] {
  return analyze(file, sql, schemaState(), governedFrom);
}

/** Replay schema metadata from frozen history, but emit findings only in range. */
export function analyzeMigrationOnlineSafetyDirectory(
  directory: string,
  governedFrom = ONLINE_SAFETY_FROM_ORDINAL,
): OnlineSafetyFinding[] {
  const schema = schemaState();
  return readdirSync(directory)
    .filter((file) => migrationOrdinal(file) !== null)
    .sort()
    .flatMap((file) =>
      analyze(file, readFileSync(join(directory, file), "utf8"), schema, governedFrom),
    );
}
