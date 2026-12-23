import { and, asc, desc, eq, sql } from "drizzle-orm";
import type { EnvironmentsEncryptionKeyring } from "@opengeni/config";
import {
  configureSecretRedactionKey,
  isValidSecretRedactionEntry,
  type SealedSecretRedactionEntry,
  SecretOutputRedactor,
  secretRedactionKeyConfigured,
  secretRedactionKeyForWorkspace,
  secretRedactionWorkspaceScope,
  type SecretRedactionEntry,
  SecretRedactionKey,
} from "@opengeni/vaults";
import { withRlsContext, type Database } from "./database";
import { decryptEnvironmentValue } from "./environment-crypto";
import * as schema from "./schema";

/**
 * Secret values in tool output (migration 1921, docs/secrets.md, "Secret
 * values in tool output"). The resolver records keyed fingerprints of every
 * saved secret a session's tools resolve; command output stored for the
 * session and the output a background command result carries replace
 * matches with a marker. Entries are only shared when the process has a
 * server key (`configureSecretRedactionKey`); without one nothing is written
 * or read here.
 */
export type SessionSecretOutputScope = {
  accountId: string;
  workspaceId: string;
  sessionId: string;
};

const INSERT_ROWS_PER_STATEMENT = 500;

let storedCommandOutputRedaction = false;

/**
 * Whether command output is stored redacted (`sandbox.command.output.delta`),
 * installed once at boot from `settings.storedCommandOutputRedactionEnabled`.
 * Off until no image from before redaction can run: such an image rejects a
 * replayed frame that differs from the stored one.
 */
export function configureStoredCommandOutputRedaction(input: { enabled: boolean }): void {
  storedCommandOutputRedaction = input.enabled === true;
}

export function storedCommandOutputRedactionEnabled(): boolean {
  return storedCommandOutputRedaction;
}

let configuredKeyring: EnvironmentsEncryptionKeyring | null = null;
/** Derived keys of replaced encryption keys, by ID (migration 2160). */
let retiredKeys = new Map<string, SecretRedactionKey>();
let retiredKeysReadAt = Number.NEGATIVE_INFINITY;
/** Rows of a key nobody saved must not read the table for every tool result. */
const RETIRED_KEYS_REREAD_MS = 60_000;

/**
 * Set the keys session entries are made and read with, once at process start.
 * New ones use the current encryption key. Those from before a replacement
 * are read with the previous key, or, once that is gone, with the derived key
 * the replacement command saved.
 */
export function configureSessionSecretRedactionKeys(
  keyring: EnvironmentsEncryptionKeyring | null,
): void {
  configuredKeyring = keyring;
  retiredKeys = new Map();
  retiredKeysReadAt = Number.NEGATIVE_INFINITY;
  configureSecretRedactionKey(keyring?.current, keyring?.previous ? [keyring.previous] : []);
}

async function readRetiredKeys(tx: Database): Promise<void> {
  if (!configuredKeyring || Date.now() - retiredKeysReadAt < RETIRED_KEYS_REREAD_MS) return;
  const rows = await tx.select().from(schema.retiredSecretRedactionKeys);
  retiredKeysReadAt = Date.now();
  const next = new Map<string, SecretRedactionKey>();
  for (const row of rows) {
    try {
      const root = Buffer.from(
        decryptEnvironmentValue(configuredKeyring, row.keyEncrypted),
        "base64",
      );
      next.set(row.keyId, new SecretRedactionKey({ root }));
    } catch {
      // Not under a key this process has: its entries stay unreadable here.
    }
  }
  retiredKeys = next;
}

/** Entries a session keeps: a bound, far above what any session resolves. */
export const SESSION_SECRET_REDACTION_ENTRY_LIMIT = 20_000;

/** Store a session's entries (idempotent). */
export async function recordSessionSecretRedactions(
  db: Database,
  scope: SessionSecretOutputScope,
  entries: readonly SecretRedactionEntry[],
): Promise<void> {
  const valid = entries.filter(isValidSecretRedactionEntry);
  if (valid.length === 0 || !secretRedactionKeyConfigured()) return;
  const key = secretRedactionKeyForWorkspace(scope.workspaceId);
  await withRlsContext(db, scope, async (tx) => {
    for (let start = 0; start < valid.length; start += INSERT_ROWS_PER_STATEMENT) {
      await tx
        .insert(schema.sessionSecretRedactions)
        .values(
          valid.slice(start, start + INSERT_ROWS_PER_STATEMENT).map((entry) => {
            const sealed = (entry.key ?? key).seal({ ...entry, label: entry.label.slice(0, 512) });
            return {
              accountId: scope.accountId,
              workspaceId: scope.workspaceId,
              sessionId: scope.sessionId,
              mac: sealed.mac,
              keyId: sealed.keyId,
              sealed: sealed.sealed,
              label: sealed.label,
            };
          }),
        )
        .onConflictDoNothing();
    }
  });
}

/**
 * A session's entries. Always the whole set: rows committed out of
 * `created_at` order would slip past an incremental read. Rows from
 * before a key replacement name the key they were made with; altered rows, and
 * those of a key that is gone, are skipped.
 */
export async function listSessionSecretRedactions(
  db: Database,
  scope: SessionSecretOutputScope,
): Promise<SecretRedactionEntry[]> {
  if (!secretRedactionKeyConfigured()) return [];
  return await withRlsContext(db, scope, (tx) => listInTransaction(tx, scope));
}

async function listInTransaction(
  tx: Database,
  scope: SessionSecretOutputScope,
): Promise<SecretRedactionEntry[]> {
  const table = schema.sessionSecretRedactions;
  const rows: SealedSecretRedactionEntry[] = await tx
    .select({
      mac: table.mac,
      keyId: table.keyId,
      sealed: table.sealed,
      label: table.label,
    })
    .from(table)
    .where(
      and(
        eq(table.workspaceId, scope.workspaceId),
        eq(table.sessionId, scope.sessionId),
        eq(table.accountId, scope.accountId),
      ),
    )
    // Should a session ever pass the limit: the newest values, the same
    // subset on every read.
    .orderBy(desc(table.createdAt), asc(table.mac))
    .limit(SESSION_SECRET_REDACTION_ENTRY_LIMIT);
  if (rows.length === 0) return [];
  const key = secretRedactionKeyForWorkspace(scope.workspaceId);
  if (rows.some((row) => !key.knows(row.keyId))) await readRetiredKeys(tx);
  const scoped = [...retiredKeys.values()].map((each) =>
    each.scoped(secretRedactionWorkspaceScope(scope.workspaceId)),
  );
  const saved = new Map(scoped.map((each) => [each.keyId, each]));
  const entries: SecretRedactionEntry[] = [];
  for (const row of rows) {
    const retired = key.knows(row.keyId) ? undefined : saved.get(row.keyId);
    const unsealed = (retired ?? key).unseal(row);
    const entry = unsealed && retired ? { ...unsealed, key: retired } : unsealed;
    if (entry && isValidSecretRedactionEntry(entry)) entries.push(entry);
  }
  return entries;
}

/**
 * Copies a session's entries to another session of the workspace (a fork).
 * MACs and seals are keyed per workspace, so this is only valid within one
 * workspace; a cross-workspace fork would have to skip them.
 */
export async function copySessionSecretRedactions(
  tx: Database,
  input: { accountId: string; workspaceId: string; fromSessionId: string; toSessionId: string },
): Promise<void> {
  if (input.fromSessionId === input.toSessionId) return;
  await tx.execute(sql`
    insert into session_secret_redactions
      (account_id, workspace_id, session_id, mac, key_id, sealed, label)
    select account_id, workspace_id, ${input.toSessionId}::uuid, mac, key_id, sealed, label
    from session_secret_redactions
    where workspace_id = ${input.workspaceId}::uuid
      and session_id = ${input.fromSessionId}::uuid
      and account_id = ${input.accountId}::uuid
    order by created_at, mac
    limit ${SESSION_SECRET_REDACTION_ENTRY_LIMIT}
    on conflict do nothing`);
}

/**
 * The redactor for a session's stored output, read in the caller's
 * transaction; null when the session resolved no secret (or no server key
 * is configured).
 */
export async function sessionSecretRedactorInTransaction(
  tx: Database,
  scope: SessionSecretOutputScope,
): Promise<SecretOutputRedactor | null> {
  if (!secretRedactionKeyConfigured()) return null;
  const entries = await listInTransaction(tx, scope);
  if (entries.length === 0) return null;
  return new SecretOutputRedactor(secretRedactionKeyForWorkspace(scope.workspaceId), entries);
}
