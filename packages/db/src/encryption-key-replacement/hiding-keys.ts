/**
 * The derived keys that hide saved secrets in tool output. A session's
 * fingerprints can't be computed again without the secrets, so the previous
 * encryption key's derived key is kept, encrypted with the current key.
 */
import type postgres from "postgres";
import type { EnvironmentsEncryptionKeyring } from "@opengeni/config";
import {
  secretRedactionRoot,
  secretRedactionRootId,
  SecretRedactionKey,
  secretRedactionWorkspaceScope,
} from "@opengeni/vaults";
import { encryptEnvironmentValue } from "../environment-crypto";
import { addRow, readStoredValue, rowList, type ColumnReport } from "./stored-values";
import { inTableBatch, pause, type Relation, type Rights } from "./tables";

const ROWS_PER_BATCH = 5_000;

export async function saveRetiredHidingKey(
  sql: postgres.Sql,
  rights: Rights,
  keyring: EnvironmentsEncryptionKeyring,
  saved: Relation,
): Promise<void> {
  if (!keyring.previous) return;
  const root = secretRedactionRoot(keyring.previous);
  const id = secretRedactionRootId(root);
  const sealed = encryptEnvironmentValue(
    keyring.current,
    Buffer.from(root.root).toString("base64"),
  );
  await inTableBatch(sql, rights, [saved], async (tx) => {
    await tx.unsafe(
      `insert into ${saved.sql} (key_id, key_encrypted) values ($1, $2) on conflict do nothing`,
      [id, sealed],
    );
  });
}

/**
 * Fingerprints by the key they were made with. `current` includes those of a
 * saved derived key; `left` are the previous key's while its derived key isn't
 * saved; `unreadable` are of a key nobody has.
 */
export async function passFingerprints(
  sql: postgres.Sql,
  rights: Rights,
  keyring: EnvironmentsEncryptionKeyring,
  relations: { saved: Relation; fingerprints: Relation },
  pauseMs: number,
): Promise<ColumnReport> {
  const report: ColumnReport = {
    column: "session_secret_redactions.key_id",
    values: 0,
    current: 0,
    replaced: 0,
    left: rowList(),
    unreadable: rowList(),
  };
  const rows = await inTableBatch(
    sql,
    rights,
    [relations.saved],
    async (tx) =>
      (await tx.unsafe(`select key_id, key_encrypted from ${relations.saved.sql}`)) as unknown as {
        key_id: string;
        key_encrypted: string;
      }[],
  );
  const kept = [new SecretRedactionKey(keyring.current)];
  for (const row of rows) {
    const { key, plaintext } = readStoredValue(keyring, row.key_encrypted);
    if (key === "none") continue;
    kept.push(new SecretRedactionKey({ root: Buffer.from(plaintext, "base64") }));
  }
  const previous = keyring.previous ? new SecretRedactionKey(keyring.previous) : null;
  // The previous key alone still holds nothing back once its derived key is saved.
  if (previous && !kept.some((key) => key.keyId === previous.keyId))
    addRow(report.left, previous.keyId);

  const states = new Map<string, "current" | "left" | "unreadable">();
  const stateOf = (workspaceId: string, keyId: string) => {
    const cacheKey = `${workspaceId}:${keyId}`;
    let state = states.get(cacheKey);
    if (!state) {
      const scope = secretRedactionWorkspaceScope(workspaceId);
      state = kept.some((key) => key.scoped(scope).keyId === keyId)
        ? "current"
        : previous?.scoped(scope).keyId === keyId
          ? "left"
          : "unreadable";
      states.set(cacheKey, state);
    }
    return state;
  };
  let after = ["00000000-0000-0000-0000-000000000000", "00000000-0000-0000-0000-000000000000", ""];
  for (;;) {
    const batch = await inTableBatch(
      sql,
      rights,
      [relations.fingerprints],
      async (tx) =>
        (await tx.unsafe(
          `select workspace_id::text, session_id::text, mac, key_id
           from ${relations.fingerprints.sql}
           where (workspace_id, session_id, mac) > ($1::uuid, $2::uuid, $3::text)
           order by workspace_id, session_id, mac limit ${ROWS_PER_BATCH}`,
          after,
        )) as unknown as {
          workspace_id: string;
          session_id: string;
          mac: string;
          key_id: string;
        }[],
    );
    for (const row of batch) {
      const state = stateOf(row.workspace_id, row.key_id);
      report.values += 1;
      if (state === "current") report.current += 1;
      else addRow(report[state], `${row.workspace_id},${row.session_id},${row.mac}`);
    }
    if (batch.length < ROWS_PER_BATCH) return report;
    const last = batch[batch.length - 1]!;
    after = [last.workspace_id, last.session_id, last.mac];
    await pause(pauseMs);
  }
}
