/**
 * Replacing the encryption key in stored data (migration 2160,
 * src/encryption-key-replacement.ts, docs/deployment.md).
 *
 * Runs under the documented migration posture: a NOSUPERUSER, NOBYPASSRLS
 * owner migrates the database, so FORCE row security hides rows from it. Rows
 * are filled in by column type with triggers and references off; the command
 * then writes them with every trigger on. Every value here is fake.
 */
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import postgres from "postgres";
import type { EnvironmentsEncryptionKeyring } from "@opengeni/config";
import { parseSecretReference, type ResolvedSecretValue } from "@opengeni/contracts";
import {
  unwrapBrowserStateDataKey,
  wrapBrowserStateDataKey,
} from "@opengeni/interaction/browser-state-authority";
import {
  acquireOwnerMigratedTestDatabase,
  type OwnerMigratedTestDatabase,
} from "@opengeni/testing/shared-pg";
import {
  secretRedactionEntriesFor,
  secretRedactionKeyForWorkspace,
  secretRedactionRoot,
} from "@opengeni/vaults";
import { bootstrapWorkspace, createDb, createSession, type DbClient } from "../src";
import { withRlsContext } from "../src/database";
import {
  replaceEncryptionKey,
  type EncryptionKeyReplacementOptions,
} from "../src/encryption-key-replacement";
import { ENCRYPTED_COLUMNS } from "../src/encryption-key-replacement/registry";
import { decryptEnvironmentValue, encryptEnvironmentValue } from "../src/environment-crypto";
import { githubEventRouteSecret, githubInstallationRouteKey } from "../src/event-triggers/sources";
import { migrate } from "../src/migrate";
import { provisionRoles } from "../src/provision-roles";
import {
  configureSessionSecretRedactionKeys,
  recordSessionSecretRedactions,
  sessionSecretRedactorInTransaction,
} from "../src/session-secret-output-redactions";

setDefaultTimeout(240_000);

const realDb = process.env.OPENGENI_REQUIRE_REAL_DB === "1";
const OLD = new Uint8Array(32).fill(11);
const NEW = new Uint8Array(32).fill(12);
const LOST = new Uint8Array(32).fill(13);
/** Settings while the command runs, and once the old key is gone. */
const BOTH: EnvironmentsEncryptionKeyring = { current: NEW, previous: OLD };
const ONLY_NEW: EnvironmentsEncryptionKeyring = { current: NEW, previous: null };
/** Settings of the first rollout, which only learns the new key. */
const FIRST: EnvironmentsEncryptionKeyring = { current: OLD, previous: NEW };
const PLAINTEXT = "fake-stored-credential";
const SECRET = "fake-db-password-7f3a9c21";

let shared: OwnerMigratedTestDatabase;
let owner: postgres.Sql;
let admin: postgres.Sql;
let app: postgres.Sql;
let client: DbClient;
let scope: { accountId: string; workspaceId: string; sessionId: string };

const tables = [...new Set(ENCRYPTED_COLUMNS.map((each) => each.table))];
const filled = [
  ...tables,
  "event_ingress_routes",
  "github_installations",
  "session_secret_redactions",
];

describe.skipIf(!realDb)("replacing the encryption key", () => {
  beforeAll(async () => {
    const acquired = await acquireOwnerMigratedTestDatabase("encryption-key-replacement");
    if (!acquired) throw new Error("Real PostgreSQL is required");
    shared = acquired;
    await migrate(shared.ownerUrl, undefined, { applicationDatabaseRoles: ["opengeni_app"] });
    await provisionRoles(shared.adminUrl, { appPassword: shared.appPassword });
    const url = new URL(shared.ownerUrl);
    url.username = "opengeni_app";
    url.password = shared.appPassword;
    const quiet = { onnotice: () => undefined };
    owner = postgres(shared.ownerUrl, { max: 1, ...quiet });
    admin = postgres(shared.adminUrl, { max: 3, ...quiet });
    app = postgres(url.toString(), { max: 1, ...quiet });
    client = createDb(url.toString(), { max: 2 });
    const suffix = crypto.randomUUID();
    const access = await bootstrapWorkspace(client.db, {
      accountExternalSource: "test",
      accountExternalId: suffix,
      accountName: "Key replacement",
      workspaceExternalSource: "test",
      workspaceExternalId: suffix,
      workspaceName: "Key replacement",
      subjectId: `test-${suffix}`,
    });
    const { accountId, workspaceId } = access.workspaceGrants[0]!;
    const session = await createSession(client.db, {
      accountId,
      workspaceId,
      initialMessage: "Key replacement",
      resources: [],
      metadata: {},
      model: "test-model",
      reasoningEffort: "medium",
      latencyMode: "standard",
      sandboxBackend: "none",
    });
    scope = { accountId, workspaceId, sessionId: session.id };
    // Filled-in rows don't satisfy the tables' own shapes.
    const checks = await admin<{ relation: string; name: string }[]>`
      select conrelid::regclass::text as relation, conname as name from pg_constraint
      where contype = 'c' and conrelid = any(${filled}::text[]::regclass[])`;
    for (const { relation, name } of checks)
      await admin.unsafe(`alter table ${relation} drop constraint if exists "${name}"`);
  }, 900_000);

  afterAll(async () => {
    configureSessionSecretRedactionKeys(null);
    await client?.close();
    for (const sql of [owner, admin, app]) await sql?.end();
    await shared?.release();
  }, 180_000);

  beforeEach(async () => {
    configureSessionSecretRedactionKeys(null);
    await unchecked(async (tx) => {
      for (const table of filled) await tx.unsafe(`delete from "${table}"`);
      await tx`update sessions set metadata = '{}'::jsonb, title = null`;
    });
  });

  test("the command knows every encrypted column of the database", async () => {
    const stored = await admin<{ name: string }[]>`
      select c.relname || '.' || a.attname as name
      from pg_attribute a join pg_class c on c.oid = a.attrelid
      join pg_namespace n on n.oid = c.relnamespace
      where n.nspname in ('public', 'opengeni_private') and c.relkind in ('r', 'p')
        and a.attnum > 0 and not a.attisdropped and a.attname like '%encrypted%'`;
    const known = new Set(ENCRYPTED_COLUMNS.map((each) => `${each.table}.${each.column}`));
    expect(stored.map((each) => each.name).filter((name) => !known.has(name))).toEqual([]);
    // The documents hold encrypted values under names inside them.
    const documents = new Set([
      "capability_installations.config",
      "organization_connectors.config",
      "organization_model_provider_connections.api_key_members",
      "organization_tool_servers.oauth_refresh",
    ]);
    const names = new Set(stored.map((each) => each.name));
    expect([...known].filter((name) => !names.has(name) && !documents.has(name))).toEqual([]);
  });

  test("only the owner's session writes a value again without a new generation", async () => {
    const id = await insertRow("subscription_connections", {
      credential_encrypted: seal(OLD),
      refresh_generation: 5,
    });
    const generation = async () =>
      Number(
        (
          await admin`select refresh_generation as at from subscription_connections where id = ${id}`
        )[0]!.at,
      );
    const write = (sql: postgres.Sql, set: string, marked = true) =>
      sql.begin(async (tx) => {
        if (marked) await tx`select set_config('opengeni.encryption_key_replacement', 'on', true)`;
        const done = await tx.unsafe(`update subscription_connections set ${set} where id = $1`, [
          id,
        ]);
        expect(done.count).toBe(1);
      });
    // Rows are reached without a tenant here; what is tested is the trigger.
    await admin`alter table subscription_connections disable row level security`;
    await owner.unsafe(`
      create function test_owner_rights_write(p_id uuid) returns void
      language plpgsql security definer set search_path to 'public', 'pg_temp' as $$
      begin
        update subscription_connections set credential_encrypted = 'by-routine' where id = p_id;
      end $$`);
    await owner`grant execute on function test_owner_rights_write(uuid) to opengeni_app`;
    try {
      await write(owner, "credential_encrypted = 'one'");
      expect(await generation()).toBe(5);
      // Without the setting, and with anything else changed, it is a new credential.
      await write(owner, "credential_encrypted = 'two'", false);
      expect(await generation()).toBe(6);
      await write(owner, "credential_encrypted = 'three', credential_format = 'other'");
      expect(await generation()).toBe(7);
      // The runtime role, by itself and through a routine with the owner's rights.
      await expect(write(app, "credential_encrypted = 'four'")).rejects.toMatchObject({
        code: "42501",
      });
      expect(await generation()).toBe(7);
      await app.begin(async (tx) => {
        await tx`select set_config('opengeni.encryption_key_replacement', 'on', true)`;
        await tx`select test_owner_rights_write(${id})`;
      });
      expect(await generation()).toBe(8);
      await write(app, "credential_encrypted = 'five'", false);
      expect(await generation()).toBe(9);
    } finally {
      await owner`drop function test_owner_rights_write(uuid)`;
      await admin`alter table subscription_connections enable row level security`;
    }
  });

  test("a token refreshed while the command runs wins", async () => {
    const id = await insertRow("subscription_connections", {
      credential_encrypted: seal(OLD, "stale token"),
      refresh_generation: 5,
    });
    let refreshed = false;
    const report = await run(admin, BOTH, {
      mode: "apply",
      beforeWrite: async (column) => {
        if (refreshed || column !== "subscription_connections.credential_encrypted") return;
        refreshed = true;
        // By a pod that still writes with the old key.
        await admin`update subscription_connections
          set credential_encrypted = ${seal(OLD, "fresh token")} where id = ${id}`;
      },
    });
    expect(refreshed).toBe(true);
    expect(report).toMatchObject({ replaced: 1, left: 0, blockers: [] });
    const [row] = await admin`select credential_encrypted as stored, refresh_generation as at
      from subscription_connections where id = ${id}`;
    expect(decryptEnvironmentValue(NEW, row!.stored as string)).toBe("fresh token");
    // Only the refresh is a new generation.
    expect(Number(row!.at)).toBe(6);
  });

  test("every known column is written again and nothing else changes", async () => {
    const ROWS = 9;
    const document = (value: string) => ({
      headersEncrypted: { Authorization: value, "X-Other": value },
      note: "left as it is",
    });
    for (const table of tables) {
      if (table === "retired_secret_redaction_keys") continue;
      const columns = ENCRYPTED_COLUMNS.filter((each) => each.table === table);
      for (let index = 0; index < ROWS; index += 1) {
        const values: Record<string, unknown> = {};
        for (const { column, kind } of columns) {
          if (kind === "value") values[column] = seal(OLD);
          if (kind === "json")
            // A number JavaScript can't hold.
            values[column] = JSON.stringify(document(seal(OLD))).replace(
              "}",
              '},"big":12345678901234567890123',
            );
          if (kind === "browser_state_key") {
            const bound = browserStateScope();
            Object.assign(values, {
              account_id: bound.accountId,
              workspace_id: bound.workspaceId,
              object_key: bound.objectKey,
              artifact_digest: bound.artifactDigest,
              content_digest: bound.contentDigest,
              [column]: wrapBrowserStateDataKey(OLD, Buffer.alloc(32, 7), bound),
            });
          }
        }
        await insertRow(table, values);
      }
    }
    const others = async () => {
      const result: Record<string, unknown> = {};
      for (const table of tables) {
        const encrypted = ENCRYPTED_COLUMNS.filter((each) => each.table === table);
        const drop = encrypted.map((each) => `'${each.column}'`).join(", ");
        const documents = encrypted
          .filter((each) => each.kind === "json")
          .map((each) => `regexp_replace(${each.column}::text, 'v2:[^"]+', 'value', 'g')`);
        result[table] = await admin.unsafe(
          `select (to_jsonb(t) - array[${drop}])::text as rest, concat_ws('|', ${["''", ...documents].join(", ")}) as documents
           from "${table}" t order by 1, 2`,
        );
      }
      return result;
    };
    const forced = () =>
      admin`select oid::regclass::text as name, relrowsecurity, relforcerowsecurity from pg_class
        where relkind = 'r' and relnamespace in ('public'::regnamespace, 'opengeni_private'::regnamespace)
        order by 1`;
    const [before, securityBefore] = [await others(), await forced()];

    const counted = await run(owner, BOTH, { mode: "count" });
    expect(counted.replaced).toBe(0);
    expect(counted.left).toBeGreaterThan(ROWS * tables.length - 1);
    const applied = await run(owner, BOTH, { mode: "apply", batchSize: 7 });
    expect(applied).toMatchObject({ left: 0, unreadable: 0, blockers: [] });
    // The previous key's own derived key was counted as left, and is now saved.
    expect(applied.replaced).toBe(counted.left - 1);
    expect(applied.columns.map((each) => each.column).sort()).toEqual(
      ENCRYPTED_COLUMNS.map((each) => `${each.table}.${each.column}`).sort(),
    );

    for (const { table, column, kind } of ENCRYPTED_COLUMNS) {
      const rows = await admin.unsafe(`select t.*, ${column}::text as stored from "${table}" t`);
      if (table === "retired_secret_redaction_keys") continue;
      expect(rows).toHaveLength(ROWS);
      for (const row of rows) {
        const stored = row.stored as string;
        if (kind === "value") expect(decryptEnvironmentValue(NEW, stored)).toBe(PLAINTEXT);
        if (kind === "json") {
          expect(stored).toContain("12345678901234567890123");
          const { headersEncrypted } = JSON.parse(stored) as {
            headersEncrypted: Record<string, string>;
          };
          for (const value of Object.values(headersEncrypted))
            expect(decryptEnvironmentValue(NEW, value)).toBe(PLAINTEXT);
        }
        if (kind === "browser_state_key")
          expect(
            Buffer.from(
              unwrapBrowserStateDataKey(NEW, stored, {
                accountId: row.account_id,
                workspaceId: row.workspace_id,
                objectKey: row.object_key,
                artifactDigest: row.artifact_digest,
                contentDigest: row.content_digest,
              }),
            ).equals(Buffer.alloc(32, 7)),
          ).toBe(true);
      }
    }
    const after = await others();
    delete before.retired_secret_redaction_keys;
    delete after.retired_secret_redaction_keys;
    expect(after).toEqual(before);
    expect([...(await forced())]).toEqual([...securityBefore]);

    const again = await run(owner, BOTH, { mode: "apply" });
    expect(again).toMatchObject({ replaced: 0, left: 0 });
    const checked = await run(owner, BOTH, { mode: "check", briefTableLocks: true });
    expect(checked.blockers).toEqual([]);
    expect(checked.previousKeyCanBeRemoved).toBe(true);
    for (const report of [counted, applied, again, checked]) {
      const printed = JSON.stringify(report);
      expect(printed).not.toContain(PLAINTEXT);
      expect(printed).not.toMatch(/v[12]:|ogbk1:/u);
    }
  });

  test("a stopped run continues with what is left", async () => {
    for (let index = 0; index < 20; index += 1)
      await insertRow("connections", { credential_encrypted: seal(OLD) });
    let batches = 0;
    await expect(
      run(owner, BOTH, {
        mode: "apply",
        batchSize: 7,
        beforeWrite: async (column) => {
          if (column === "connections.credential_encrypted" && (batches += 1) === 3)
            throw new Error("stopped");
        },
      }),
    ).rejects.toThrow("stopped");
    expect((await run(owner, BOTH, { mode: "count" })).left).toBe(6);
    expect(await run(owner, BOTH, { mode: "apply", batchSize: 7 })).toMatchObject({
      replaced: 6,
      left: 0,
      current: 21,
    });
  });

  test("webhook routes of an installation move to the new key once", async () => {
    const route = (key: Uint8Array, installation: number) =>
      githubInstallationRouteKey(githubEventRouteSecret(key), installation);
    const workspace = crypto.randomUUID();
    const installation = 9_000_001;
    await insertRow("github_installations", {
      workspace_id: workspace,
      installation_id: installation,
    });
    const add = (source: string, key: string) =>
      insertRow(
        "event_ingress_routes",
        { workspace_id: workspace, source_id: source, kind: "github", external_key: key },
        "route_id",
      );
    const [onlyOld, twice, onlyNew, gone] = Array.from({ length: 4 }, () => crypto.randomUUID());
    await add(onlyOld!, route(OLD, installation));
    await add(twice!, route(OLD, installation));
    await add(twice!, route(NEW, installation));
    await add(onlyNew!, route(NEW, installation));
    // The workspace no longer has this installation: nothing is delivered to it.
    await add(gone!, route(NEW, installation));
    await add(gone!, route(OLD, 9_000_002));

    const counted = await run(owner, BOTH, { mode: "count" });
    expect(counted.columns.find((each) => each.column.startsWith("event_ingress"))).toMatchObject({
      values: 6,
      current: 3,
      left: { count: 2 },
      unreadable: { count: 0 },
    });
    expect(await run(owner, BOTH, { mode: "apply" })).toMatchObject({ left: 0, blockers: [] });
    const rows = await admin<{ source: string; key: string }[]>`
      select source_id::text as source, external_key as key from event_ingress_routes`;
    const of = (source: string) => rows.filter((each) => each.source === source).map((e) => e.key);
    expect(of(onlyOld!)).toEqual([route(NEW, installation)]);
    expect(of(twice!)).toEqual([route(NEW, installation)]);
    expect(of(onlyNew!)).toEqual([route(NEW, installation)]);
    expect(of(gone!).sort()).toEqual([route(NEW, installation), route(OLD, 9_000_002)].sort());
  });

  test("a secret delivered before the replacement stays hidden after it", async () => {
    const MARKER = "[redacted secret: Database/password]";
    const hidden = async (keyring: EnvironmentsEncryptionKeyring) => {
      configureSessionSecretRedactionKeys(keyring);
      return await withRlsContext(client.db, scope, async (tx) => {
        const redactor = await sessionSecretRedactorInTransaction(tx, scope);
        return redactor ? redactor.redactText(`password=${SECRET}\n`) : `password=${SECRET}\n`;
      });
    };
    const deliver = async (keyring: EnvironmentsEncryptionKeyring) => {
      configureSessionSecretRedactionKeys(keyring);
      await recordSessionSecretRedactions(
        client.db,
        scope,
        secretRedactionEntriesFor(secretRedactionKeyForWorkspace(scope.workspaceId), [
          resolvedSecret(),
        ]),
      );
    };
    await deliver({ current: OLD, previous: null });
    const expected = `password=${MARKER}\n`;
    expect(await hidden({ current: OLD, previous: null })).toBe(expected);
    expect(await hidden(FIRST)).toBe(expected);
    expect(await hidden(BOTH)).toBe(expected);
    // Without the command it would show, so the check doesn't pass.
    expect(await hidden(ONLY_NEW)).toBe(`password=${SECRET}\n`);
    const early = await run(admin, BOTH, { mode: "check" });
    expect(early.previousKeyCanBeRemoved).toBe(false);
    expect(early.left).toBeGreaterThan(0);
    const tooEarly = await run(admin, ONLY_NEW, { mode: "check" });
    expect(tooEarly.previousKeyCanBeRemoved).toBe(false);
    expect(tooEarly.blockers.join()).toContain("session_secret_redactions.key_id");

    expect(await run(owner, BOTH, { mode: "apply" })).toMatchObject({ left: 0, blockers: [] });
    expect(await hidden(FIRST)).toBe(expected);
    expect(await hidden(BOTH)).toBe(expected);
    expect(await hidden(ONLY_NEW)).toBe(expected);
    // Delivered again under the new key: still one marker.
    await deliver(BOTH);
    expect(await hidden(BOTH)).toBe(expected);
    expect(await hidden(ONLY_NEW)).toBe(expected);
    expect((await run(admin, BOTH, { mode: "check" })).previousKeyCanBeRemoved).toBe(true);

    // What is kept is the derived key, which opens no stored value.
    const [saved] = await admin`select key_encrypted as stored from retired_secret_redaction_keys`;
    const root = Buffer.from(decryptEnvironmentValue(NEW, saved!.stored as string), "base64");
    expect(root.equals(Buffer.from(secretRedactionRoot(OLD).root))).toBe(true);
    expect(root.equals(Buffer.from(OLD))).toBe(false);
    expect(() => decryptEnvironmentValue(root, seal(OLD))).toThrow();
    await expect(app`delete from retired_secret_redaction_keys`).rejects.toMatchObject({
      code: "42501",
    });
  });

  test("the check finds values in columns the command does not know", async () => {
    await run(owner, BOTH, { mode: "apply" });
    const place = (metadata: unknown, title: string | null) =>
      unchecked(async (tx) => {
        await tx`update sessions set metadata = ${tx.json(metadata as never)}, title = ${title}
          where id = ${scope.sessionId}`;
      });
    await place({ deep: [{ value: seal(OLD) }] }, `copied: ${seal(OLD)}.`);
    const found = await run(admin, BOTH, { mode: "check" });
    expect(found.search!.found.map((each) => each.column).sort()).toEqual([
      "sessions.metadata",
      "sessions.title",
    ]);
    expect(found.search!.found[0]!.left).toEqual({ count: 1, rows: [scope.sessionId] });
    expect(found.previousKeyCanBeRemoved).toBe(false);
    expect(found.search!.tables).toBeGreaterThan(200);
    // The table owner finds the same, with short locks it has to ask for.
    const byOwner = await run(owner, BOTH, { mode: "check", briefTableLocks: true });
    expect(byOwner.search!.found).toEqual(found.search!.found);

    const accept = ["sessions.metadata", "sessions.title"];
    expect((await run(admin, BOTH, { mode: "check", accept })).previousKeyCanBeRemoved).toBe(true);
    expect(
      (await run(admin, BOTH, { mode: "check", accept, fromTable: "vault_items" }))
        .previousKeyCanBeRemoved,
    ).toBe(false);

    // Under a key nobody configured: the previous key doesn't open it either.
    await place({ value: seal(LOST) }, null);
    expect((await run(admin, BOTH, { mode: "check" })).previousKeyCanBeRemoved).toBe(true);
    // Without the previous key there is no telling.
    expect((await run(admin, ONLY_NEW, { mode: "check" })).blockers.join()).toContain(
      "sessions.metadata",
    );
    await place({ value: seal(NEW) }, `ordinary text about v2:abc and ${seal(NEW)}`);
    expect((await run(admin, ONLY_NEW, { mode: "check" })).previousKeyCanBeRemoved).toBe(true);
  });

  test("a value no key reads, and a key removed too early, fail the check", async () => {
    const lost = await insertRow("connections", { credential_encrypted: seal(LOST) });
    const applied = await run(owner, BOTH, { mode: "apply" });
    expect(applied.unreadable).toBe(1);
    expect(
      applied.columns.find((each) => each.column === "connections.credential_encrypted")!
        .unreadable,
    ).toEqual({ count: 1, rows: [lost] });
    expect((await run(admin, BOTH, { mode: "check" })).previousKeyCanBeRemoved).toBe(false);
    const accept = ["connections.credential_encrypted"];
    expect((await run(admin, BOTH, { mode: "check", accept })).previousKeyCanBeRemoved).toBe(true);

    await insertRow("app_webhooks", { secret_encrypted: seal(OLD) });
    const early = await run(admin, ONLY_NEW, { mode: "check", accept });
    expect(early.previousKeyCanBeRemoved).toBe(false);
    expect(early.blockers.join()).toContain("app_webhooks.secret_encrypted");
  });

  test("a role that can't see or write every row is refused", async () => {
    await expect(run(owner, BOTH, { mode: "check" })).rejects.toThrow("BYPASSRLS");
    for (const mode of ["count", "apply", "check"] as const)
      await expect(run(app, BOTH, { mode })).rejects.toThrow("doesn't own");
    await expect(run(owner, ONLY_NEW, { mode: "apply" })).rejects.toThrow("_PREVIOUS");
    await expect(run(owner, BOTH, { mode: "apply", batchSize: 0 })).rejects.toThrow("batch size");
  });
});

function run(
  sql: postgres.Sql,
  keyring: EnvironmentsEncryptionKeyring,
  options: EncryptionKeyReplacementOptions,
) {
  return replaceEncryptionKey(sql, keyring, "public", { pauseMs: 0, ...options });
}

function seal(key: Uint8Array, plaintext = PLAINTEXT): string {
  return encryptEnvironmentValue(key, plaintext);
}

function browserStateScope() {
  const digest = () => new Bun.CryptoHasher("sha256").update(crypto.randomUUID()).digest("hex");
  const workspaceId = crypto.randomUUID();
  return {
    accountId: crypto.randomUUID(),
    workspaceId,
    objectKey: `workspaces/${workspaceId}/browser-state/${crypto.randomUUID()}`,
    artifactDigest: digest(),
    contentDigest: digest(),
  };
}

function resolvedSecret(): ResolvedSecretValue {
  return {
    key: "k",
    reference: parseSecretReference(["{", "{secret:Database/password}}"].join(""))!,
    source: "opengeni",
    vaultId: "v",
    vaultName: "Vault",
    itemId: "i",
    itemName: "Database",
    fieldId: null,
    fieldName: "password",
    version: 1,
    material: { type: "text", value: SECRET },
  } as ResolvedSecretValue;
}

/** Triggers and references off, as the superuser. */
async function unchecked(write: (tx: postgres.TransactionSql) => Promise<unknown>): Promise<void> {
  await admin.begin(async (tx) => {
    await tx`set local session_replication_role = replica`;
    await write(tx);
  });
}

/** A row with `values`, and something of the right type in every other required column. */
async function insertRow(
  table: string,
  values: Record<string, unknown>,
  idColumn = "id",
): Promise<string> {
  const columns = await admin<
    { name: string; type: string; kind: string; category: string; label: string | null }[]
  >`
    select a.attname as name, format_type(a.atttypid, a.atttypmod) as type, t.typtype as kind,
      t.typcategory as category,
      (select enumlabel from pg_enum e where e.enumtypid = t.oid order by enumsortorder limit 1) as label
    from pg_attribute a join pg_type t on t.oid = a.atttypid
    where a.attrelid = ${table}::regclass and a.attnum > 0 and not a.attisdropped
      and a.attgenerated = '' and a.attidentity = '' and a.attnotnull and not a.atthasdef`;
  const row: Record<string, unknown> = {};
  for (const { name, type, category, label } of columns) {
    if (type === "uuid") row[name] = crypto.randomUUID();
    else if (label !== null) row[name] = label;
    else if (type === "bytea") row[name] = "\\x00";
    else if (type.startsWith("json")) row[name] = "{}";
    else if (category === "A") row[name] = "{}";
    else if (category === "B") row[name] = "false";
    else if (category === "D") row[name] = new Date().toISOString();
    else if (category === "N") row[name] = String(Math.floor(Math.random() * 1_000_000));
    else row[name] = crypto.randomUUID().replaceAll("-", "");
  }
  Object.assign(row, values);
  const names = Object.keys(row);
  const types = await admin<{ name: string; type: string }[]>`
    select attname as name, format_type(atttypid, atttypmod) as type from pg_attribute
    where attrelid = ${table}::regclass and attnum > 0 and not attisdropped`;
  const typeOf = new Map(types.map((each) => [each.name, each.type]));
  let id = "";
  await unchecked(async (tx) => {
    const [inserted] = await tx.unsafe(
      `insert into "${table}" (${names.map((name) => `"${name}"`).join(", ")})
       values (${names.map((name, at) => `$${at + 1}::text::${typeOf.get(name)}`).join(", ")})
       returning *`,
      names.map((name) => String(row[name])),
    );
    id = String(inserted![idColumn] ?? "");
  });
  return id;
}
