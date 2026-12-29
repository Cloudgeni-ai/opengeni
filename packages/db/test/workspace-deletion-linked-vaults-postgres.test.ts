// A person's own connection to a password manager goes with the workspace it
// was added in. Their Only me vaults linked through it live in their Personal
// workspace and go too; whoever deletes the workspace learns nothing about them.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { VaultSource } from "@opengeni/contracts";
import { acquireRestrictedRuntimeTestDatabase } from "@opengeni/testing/shared-pg";
import { sql } from "drizzle-orm";
import {
  createConnection,
  createDb,
  createVault,
  deleteWorkspaceIfQuiescent,
  linkProviderVault,
  type DbClient,
  type VaultDbContext,
} from "../src";
import { rawRows } from "../src/database";
import { upsertProviderVaultItems } from "./helpers/workspace-rows";

type Database = NonNullable<Awaited<ReturnType<typeof acquireRestrictedRuntimeTestDatabase>>>;
let database: Database;
/** Held by a test to keep the deletion of a workspace named "Slow" open. */
const SLOW = 720_019;

beforeAll(async () => {
  const acquired = await acquireRestrictedRuntimeTestDatabase("workspace-deletion-linked-vaults");
  if (!acquired) throw new Error("PostgreSQL test database unavailable");
  database = acquired;
  await database.admin.unsafe(`
    create function test_workspace_delete() returns trigger language plpgsql as $$
    begin
      if old.name = 'Fails' then raise exception 'the deletion failed late'; end if;
      if old.name = 'Slow' then perform pg_advisory_xact_lock(${SLOW}); end if;
      return old;
    end $$;
    create trigger test_workspace_delete before delete on workspaces
      for each row execute function test_workspace_delete()`);
}, 300_000);
afterAll(async () => await database?.release(), 180_000);

const providers = [
  "onepassword",
  "external",
  "protonpass",
  "keeper",
  "bitwarden",
  "awssecretsmanager",
  "azurekeyvault",
  "gcpsecretmanager",
] as const satisfies readonly VaultSource[];
type Provider = (typeof providers)[number];

async function organization(name = "Team") {
  const { admin } = database;
  const accountId = crypto.randomUUID();
  const [team, other] = [crypto.randomUUID(), crypto.randomUUID()];
  await admin`insert into managed_accounts (id, name) values (${accountId}, 'Deletion')`;
  for (const [id, label] of [
    [team, name],
    [other, "Other"],
  ] as const) {
    await admin`insert into workspaces (id, account_id, name) values (${id}, ${accountId}, ${label})`;
    await admin`insert into workspace_inference_controls (workspace_id, account_id)
      values (${id}, ${accountId})`;
  }
  const people = [];
  for (const role of ["owner", "member"]) {
    const [subject, home] = [`user:${crypto.randomUUID()}`, crypto.randomUUID()];
    await admin`insert into workspaces (id, account_id, name) values (${home}, ${accountId}, 'Personal')`;
    await admin`insert into organization_memberships
        (account_id, subject_id, status, role, personal_workspace_id)
      values (${accountId}, ${subject}, 'active', ${role}, ${home})`;
    for (const workspace of [team, other])
      await admin`insert into workspace_memberships
          (account_id, workspace_id, subject_id, role, permissions)
        values (${accountId}, ${workspace}, ${subject}, 'member', '["sessions:read"]'::jsonb)`;
    people.push({ subject, home });
  }
  const [owner, member] = people as [(typeof people)[0], (typeof people)[0]];
  return { accountId, team, other, owner, member };
}
type Organization = Awaited<ReturnType<typeof organization>>;

const as = (on: Organization, workspaceId = on.team, subjectId = on.member.subject) =>
  ({ kind: "subject", accountId: on.accountId, workspaceId, subjectId }) satisfies VaultDbContext;

const connect = async (client: DbClient, context: ReturnType<typeof as>, source: Provider) =>
  (
    await createConnection(client.db, {
      accountId: context.accountId,
      workspaceId: context.workspaceId,
      subjectId: context.subjectId,
      providerDomain: source === "onepassword" ? "1password.com" : `vault:${source}`,
      kind: "api_key",
      credentialEncrypted: "sealed",
      grantedScopes: [],
      expiresAt: null,
      metadata:
        source === "onepassword"
          ? { credentialRole: "onepassword_service_account" }
          : {
              credentialRole: "external_vault_provider",
              vaultProvider: { provider: source, version: 1, ownership: "user" },
            },
      createdBySubjectId: context.subjectId,
    })
  ).id;

const linkThrough = async (
  client: DbClient,
  context: ReturnType<typeof as>,
  source: Provider,
  connectionId: string,
) =>
  (
    await linkProviderVault(client.db, context, {
      ownerKind: "user",
      name: `Mine ${source} ${connectionId.slice(0, 8)}`,
      source,
      providerConnectionId: connectionId,
      providerVaultRef: "ref",
      mode: "read_only",
    })
  ).id;

/** An Only me vault with one item, linked through the person's own connection. */
async function linkMine(
  client: DbClient,
  context: ReturnType<typeof as>,
  source: Provider = "onepassword",
) {
  const connection = await connect(client, context, source);
  const vault = await linkThrough(client, context, source, connection);
  await upsertProviderVaultItems(client.db, context, {
    vaultId: vault,
    contentVersion: "1",
    items: [
      {
        providerItemRef: "door",
        providerVersion: "1",
        type: "api_key",
        name: "Door",
        fields: [{ providerFieldRef: "pin", name: "pin", kind: "concealed" }],
      },
    ],
  });
  return { connection, vault };
}

/** Which of these vaults and connections are still there, with their items and authorities. */
async function left(...linked: { vault: string; connection?: string }[]) {
  const { admin } = database;
  const rows = [];
  for (const { vault, connection } of linked) {
    const [row] = await admin`select
      (select count(*)::int from vaults where id = ${vault}) as vault,
      (select count(*)::int from vault_items where vault_id = ${vault}) as items,
      (select status from organization_user_resource_authorities
        where resource_kind = 'vault' and resource_id = ${vault}) as authority,
      (select count(*)::int from connections where id = ${connection ?? null}) as connection`;
    rows.push({ ...row });
  }
  return rows;
}
const kept = { vault: 1, items: 1, authority: "active", connection: 1 };
const gone = { vault: 0, items: 0, authority: "revoked", connection: 0 };

const remove = async (client: DbClient, on: Organization, workspaceId = on.team) =>
  await deleteWorkspaceIfQuiescent(client.db, {
    accountId: on.accountId,
    workspaceId,
    organizationAdministratorSubjectId: on.owner.subject,
  });

/** Wait until `count` sessions of the runtime role wait for a lock. */
async function untilWaiting(count: number) {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const [row] = await database.admin`select count(*)::int as waiting from pg_stat_activity
      where usename = 'opengeni_app' and wait_event_type = 'Lock' and datname = current_database()`;
    if (row!.waiting >= count) return;
    await Bun.sleep(25);
  }
  throw new Error("Nothing waited for a lock");
}

for (const posture of ["bypassrls", "nobypassrls"] as const)
  describe(`database owner with ${posture}`, () => {
    const inOrganization = async (
      body: (on: Organization, client: DbClient) => Promise<unknown>,
      name?: string,
    ) => {
      await database.admin.unsafe(`alter role "${database.ownerRole}" ${posture}`);
      const client = createDb(database.appUrl, { max: 4, searchPath: database.schema });
      try {
        await body(await organization(name), client);
      } finally {
        await client.close();
        await database.admin.unsafe(`alter role "${database.ownerRole}" nobypassrls`);
      }
    };

    test("removes the links of every provider, and only those of this workspace", async () => {
      await inOrganization(async (on, client) => {
        const linked: Awaited<ReturnType<typeof linkMine>>[] = [];
        for (const source of providers) linked.push(await linkMine(client, as(on), source));
        linked.push(await linkMine(client, as(on, on.team, on.owner.subject)));
        const elsewhere = await linkMine(client, as(on, on.other));
        const stored = await createVault(client.db, as(on), { ownerKind: "user", name: "Stored" });
        expect(await left(...linked)).toEqual(linked.map(() => kept));

        const audited = async () =>
          (
            await database.admin`select row_to_json(event)::text as row
              from (select id, action, target_id, metadata from audit_events) event`
          ).map((event) => String(event.row));
        const before = await audited();

        // The same answer as for a workspace in which nobody linked anything.
        const empty = await organization();
        expect(await remove(client, on)).toEqual(await remove(client, empty));

        expect(await left(...linked)).toEqual(linked.map(() => gone));
        expect(await left(elsewhere)).toEqual([kept]);
        expect(await left({ vault: stored.id })).toEqual([
          { vault: 1, items: 0, authority: "active", connection: 0 },
        ]);
        const homes = await database.admin`select id from workspaces
          where id in ${database.admin([on.member.home, on.owner.home, on.other])}`;
        expect(homes).toHaveLength(3);
        // Nothing new is written about the vaults that an administrator could read.
        const added = (await audited()).filter((row) => !before.includes(row));
        expect(added.filter((row) => linked.some((link) => row.includes(link.vault)))).toEqual([]);
      });
    }, 120_000);

    test("removes what turns in other workspaces recorded about the connection", async () => {
      await inOrganization(async (on, client) => {
        const mine = await linkMine(client, as(on));
        const elsewhere = await linkMine(client, as(on, on.other));
        const { admin } = database;
        const record = async (workspaceId: string, connection: string) =>
          await admin.begin(async (tx) => {
            await tx`set local session_replication_role = replica`;
            await tx`insert into turn_connection_authority_snapshots (account_id, workspace_id,
                session_id, turn_id, server_id, connection_id, connection_generation,
                origin_workspace_id, provider_domain, connection_kind, authority_scope,
                authority_source, session_visibility, session_authority_epoch, canonical_snapshot,
                snapshot_digest, owner_subject_id)
              values (${on.accountId}, ${workspaceId}, ${crypto.randomUUID()},
                ${crypto.randomUUID()}, 'tools', ${connection}, 1, ${on.team}, '1password.com',
                'api_key', 'legacy_user', 'legacy_user_compatibility', 'workspace_shared', 1,
                '{}'::jsonb, ${Buffer.alloc(32)}, ${on.member.subject})`;
          });
        await record(on.other, mine.connection);
        await record(on.member.home, mine.connection);
        await record(on.other, elsewhere.connection);
        expect(await remove(client, on)).toMatchObject({ status: "deleted" });
        const snapshots = await admin`select connection_id from turn_connection_authority_snapshots
          where account_id = ${on.accountId}`;
        expect(snapshots.map((row) => row.connection_id)).toEqual([elsewhere.connection]);
        expect(await left(mine, elsewhere)).toEqual([gone, kept]);
      });
    }, 60_000);

    test("a deletion that fails leaves the link, the items and the connection", async () => {
      await inOrganization(async (on, client) => {
        const mine = await linkMine(client, as(on));
        await expect(remove(client, on)).rejects.toThrow();
        expect(await left(mine)).toEqual([kept]);
      }, "Fails");
    }, 60_000);

    test("is refused as busy while a row it removes is in use, and changes nothing", async () => {
      await inOrganization(async (on, client) => {
        const mine = await linkMine(client, as(on));
        const empty = await organization();
        // The use of a secret locks its item, but not the vault; an old name, only itself.
        await database.admin`insert into vault_item_name_aliases (vault_id, account_id, name_key, item_id)
          select vault_id, account_id, 'old door', id from vault_items where vault_id = ${mine.vault}`;
        for (const [lock, column, id] of [
          ["connections", "id", mine.connection],
          ["vaults", "id", mine.vault],
          ["vault_items", "vault_id", mine.vault],
          ["vault_item_name_aliases", "vault_id", mine.vault],
        ] as const)
          await database.admin.begin(async (tx) => {
            await tx`select 1 from ${tx(lock)} where ${tx(column)} = ${id} for update`;
            expect(await remove(client, on)).toEqual({ status: "live_sandboxes" });
            expect(await left(mine)).toEqual([kept]);
            // Another organization is not held up.
            if (lock === "vaults")
              expect(await remove(client, empty)).toMatchObject({ status: "deleted" });
          });
        expect(await remove(client, on)).toMatchObject({ status: "deleted" });
        expect(await left(mine)).toEqual([gone]);
      });
    }, 60_000);

    test("a vault linked just before the deletion goes with it", async () => {
      await inOrganization(async (on, client) => {
        const connection = await connect(client, as(on), "onepassword");
        let commit = () => {};
        const held = new Promise<void>((resolve) => (commit = resolve));
        let linked = (_: string) => {};
        const vault = new Promise<string>((resolve) => (linked = resolve));
        const linking = client.db.transaction(async (tx) => {
          const inside = { ...client, db: tx } as unknown as DbClient;
          linked(await linkThrough(inside, as(on), "onepassword", connection));
          await held;
        });
        const mine = { vault: await vault, connection };
        const deleting = remove(client, on);
        await untilWaiting(1);
        commit();
        await linking;
        expect(await deleting).toMatchObject({ status: "deleted" });
        expect(await left(mine)).toEqual([gone]);
      });
    }, 60_000);

    test("a vault can't be linked while the deletion runs", async () => {
      await inOrganization(async (on, client) => {
        const connection = await connect(client, as(on), "onepassword");
        let deleting: ReturnType<typeof remove> | undefined;
        let linking: Promise<unknown> | undefined;
        await database.admin.begin(async (tx) => {
          await tx`select pg_advisory_xact_lock(${SLOW})`;
          deleting = remove(client, on);
          await untilWaiting(1);
          linking = linkThrough(client, as(on), "onepassword", connection).then(
            () => "linked",
            () => "refused",
          );
          await untilWaiting(2);
        });
        expect(await deleting).toMatchObject({ status: "deleted" });
        expect(await linking).toBe("refused");
        const vaults =
          await database.admin`select 1 from vaults where account_id = ${on.accountId}`;
        expect(vaults).toHaveLength(0);
      }, "Slow");
    }, 60_000);

    test("keeps the caller's scope and closes the access it used", async () => {
      await inOrganization(async (on, client) => {
        const mine = await linkMine(client, as(on));
        const scope = {
          "opengeni.account_id": on.accountId,
          "opengeni.workspace_id": on.team,
          "opengeni.subject_id": on.owner.subject,
          lock_timeout: "7s",
        };
        await client.db.transaction(async (tx) => {
          for (const [name, value] of Object.entries(scope))
            await tx.execute(sql`select set_config(${name}, ${value}, true)`);
          await tx.execute(sql`select opengeni_private.complete_workspace_temporal_connector_cleanups(
            ${on.accountId}::uuid, ${on.team}::uuid)`);
          for (const [name, value] of Object.entries(scope)) {
            const [row] = await rawRows<{ value: string }>(
              tx as unknown as DbClient["db"],
              sql`select current_setting(${name}) as value`,
            );
            expect(row!.value).toBe(value);
          }
        });
        expect(await left(mine)).toEqual([{ ...gone, connection: 1 }]);
        const open = await database.admin`
          select 1 from opengeni_private.maintenance_claim_capabilities
          union all select 1 from opengeni_private.organization_tenancy_inventory_capabilities
          union all select 1 from opengeni_private.vault_authority_capabilities`;
        expect(open).toHaveLength(0);
      });
    }, 60_000);
  });
