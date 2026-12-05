import { and, eq } from "drizzle-orm";
import {
  isValidSecretRedactionEntry,
  SecretOutputRedactor,
  secretRedactionKeyConfigured,
  secretRedactionKeyForWorkspace,
  type SecretRedactionEntry,
} from "@opengeni/vaults";
import { withRlsContext, type Database } from "./database";
import * as schema from "./schema";

/**
 * Secret values in tool output (migration 1863, docs/secrets.md, "Secret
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
  await withRlsContext(db, scope, async (tx) => {
    for (let start = 0; start < valid.length; start += INSERT_ROWS_PER_STATEMENT) {
      await tx
        .insert(schema.sessionSecretRedactions)
        .values(
          valid.slice(start, start + INSERT_ROWS_PER_STATEMENT).map((entry) => ({
            accountId: scope.accountId,
            workspaceId: scope.workspaceId,
            sessionId: scope.sessionId,
            mac: entry.mac,
            length: entry.length,
            anchor: entry.anchor,
            label: entry.label.slice(0, 512),
          })),
        )
        .onConflictDoNothing();
    }
  });
}

/**
 * A session's entries. Always the whole set: rows committed out of
 * `created_at` order would slip past an incremental read.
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
  return await tx
    .select({
      mac: table.mac,
      length: table.length,
      anchor: table.anchor,
      label: table.label,
    })
    .from(table)
    .where(
      and(
        eq(table.sessionId, scope.sessionId),
        eq(table.workspaceId, scope.workspaceId),
        eq(table.accountId, scope.accountId),
      ),
    )
    .limit(SESSION_SECRET_REDACTION_ENTRY_LIMIT);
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
