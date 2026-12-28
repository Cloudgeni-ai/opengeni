// Provider vault links (W5, 0739 W5 section): link_provider_vault and
// provider_vault_sync_target as the application role, plus the mirror and
// sync-status routines they feed. The routines run as a restricted owner, so
// row security applies to them as in production.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import {
  acquireRestrictedRuntimeTestDatabase,
  type RestrictedRuntimeTestDatabase,
} from "@opengeni/testing/shared-pg";
import {
  advanceConnectionCacheEpochs,
  createConnection,
  createDb,
  createVault,
  createWorkspace,
  encryptEnvironmentValue,
  ensureManagedAccessForUser,
  getProviderVaultSyncTarget,
  getVault,
  isVaultError,
  linkProviderVault,
  listVaultItems,
  setVaultSyncStatus,
  upsertVaultItem,
  type DbClient,
  type VaultDbContext,
} from "../src";
import { upsertProviderVaultItems } from "./helpers/workspace-rows";

setDefaultTimeout(180_000);

const key = Buffer.alloc(32, 9);
let shared: RestrictedRuntimeTestDatabase | null = null;
let client: DbClient | null = null;

beforeAll(async () => {
  shared = await acquireRestrictedRuntimeTestDatabase("vaults-provider-links");
  if (!shared) {
    if (process.env.OPENGENI_REQUIRE_REAL_DB === "1")
      throw new Error("Real PostgreSQL is required");
    return;
  }
  client = createDb(shared.appUrl, { max: 4, searchPath: shared.schema });
}, 180_000);

afterAll(async () => {
  await client?.close().catch(() => undefined);
  await shared?.release();
});

async function expectVaultError(promise: Promise<unknown>, code: string) {
  try {
    await promise;
  } catch (error) {
    if (!isVaultError(error)) throw error;
    expect(error.code as string).toBe(code);
    return;
  }
  throw new Error(`expected ${code}`);
}

async function world() {
  const db = client!.db;
  const user = `vault-links-${crypto.randomUUID()}`;
  const access = await ensureManagedAccessForUser(db, {
    userId: user,
    email: `${user}@example.test`,
    name: "Vault links",
  });
  const accountId = access.workspaceGrants[0]!.accountId;
  const subjectId = `user:${user}`;
  const workspace = await createWorkspace(db, { accountId, name: "Vault links" });
  const context: VaultDbContext = {
    kind: "subject",
    accountId,
    workspaceId: workspace.id,
    subjectId,
  };
  const connection = async (personal: boolean, ownership?: "organization") =>
    await createConnection(db, {
      accountId,
      workspaceId: workspace.id,
      subjectId: personal ? subjectId : null,
      providerDomain: "1password.com",
      kind: "api_key",
      credentialEncrypted: encryptEnvironmentValue(key, JSON.stringify({ token: "redacted" })),
      grantedScopes: [],
      expiresAt: null,
      metadata: {
        credentialRole: "onepassword_service_account",
        planTier: "family",
        ...(ownership ? { ownership } : {}),
      },
      createdBySubjectId: subjectId,
    });
  return { db, accountId, subjectId, workspaceId: workspace.id, context, connection };
}

describe.skipIf(!process.env.OPENGENI_TEST_PG_URL && process.env.OPENGENI_REQUIRE_REAL_DB !== "1")(
  "provider vault links",
  () => {
    test("links a 1Password vault, mirrors metadata and reports sync state", async () => {
      const w = await world();
      const sharedConnection = await w.connection(false);
      const linked = await linkProviderVault(w.db, w.context, {
        ownerKind: "workspace",
        name: "OpenGeni Test RW",
        source: "onepassword",
        providerConnectionId: sharedConnection.id,
        providerVaultRef: "vaultrw0001",
        mode: "read_write",
      });
      expect(linked).toMatchObject({
        source: "onepassword",
        mode: "read_write",
        providerConnectionId: sharedConnection.id,
        providerVaultRef: "vaultrw0001",
        syncStatus: "syncing",
        itemCount: 0,
      });
      expect(await getProviderVaultSyncTarget(w.db, w.context, linked.id)).toEqual({
        vaultId: linked.id,
        workspaceId: w.workspaceId,
        source: "onepassword",
        mode: "read_write",
        providerConnectionId: sharedConnection.id,
        providerVaultRef: "vaultrw0001",
        providerContentVersion: null,
        providerCacheEpoch: "0",
        rateLimitedUntil: null,
      });

      await upsertProviderVaultItems(w.db, w.context, {
        vaultId: linked.id,
        contentVersion: "12",
        items: [
          {
            providerItemRef: "item0001",
            providerVersion: "3",
            type: "login",
            name: "Test Login",
            websites: ["https://example.test"],
            primaryFieldRef: "password",
            fields: [
              { providerFieldRef: "username", name: "username", kind: "text" },
              { providerFieldRef: "password", name: "password", kind: "concealed" },
              { providerFieldRef: "TOTP_1", name: "one-time password", kind: "totp" },
            ],
          },
        ],
      });
      const page = await listVaultItems(w.db, w.context, { vaultId: linked.id });
      expect(page.items.map((item) => item.name)).toEqual(["Test Login"]);

      // Mirror names are sticky per provider item: a later same-named item
      // takes the next suffix, whatever its position in the provider listing.
      const github = (ref: string) => ({
        providerItemRef: ref,
        providerVersion: "1",
        type: "api_key" as const,
        name: "GitHub",
        fields: [
          { providerFieldRef: "credential", name: "credential", kind: "concealed" as const },
        ],
      });
      const mirror = async (refs: string[]) => {
        await upsertProviderVaultItems(w.db, w.context, {
          vaultId: linked.id,
          contentVersion: "12",
          items: refs.map((ref) =>
            ref === "item0001"
              ? {
                  providerItemRef: "item0001",
                  providerVersion: "3",
                  type: "login" as const,
                  name: "Test Login",
                  fields: [
                    { providerFieldRef: "password", name: "password", kind: "concealed" as const },
                  ],
                }
              : github(ref),
          ),
        });
        const rows = await shared!.admin<{ ref: string; name: string }[]>`
          select provider_item_ref as ref, name from vault_items where vault_id = ${linked.id}`;
        return Object.fromEntries(rows.map((row) => [row.ref, row.name]));
      };
      expect(await mirror(["item0001", "gh-zzz"])).toMatchObject({ "gh-zzz": "GitHub" });
      expect(await mirror(["item0001", "gh-aaa", "gh-zzz"])).toMatchObject({
        "gh-zzz": "GitHub",
        "gh-aaa": "GitHub (2)",
      });
      expect(await mirror(["item0001", "gh-zzz", "gh-aaa"])).toMatchObject({
        "gh-zzz": "GitHub",
        "gh-aaa": "GitHub (2)",
      });
      // The first one leaving frees the base name for nobody else's reference.
      expect(await mirror(["item0001", "gh-aaa"])).toMatchObject({ "gh-aaa": "GitHub (2)" });
      await mirror(["item0001"]);
      const target = await getProviderVaultSyncTarget(w.db, w.context, linked.id);
      expect(target.providerContentVersion).toBe("12");
      // Every complete mirror replacement (six so far) advances the durable cache epoch.
      expect(target.providerCacheEpoch).toBe("6");

      const until = new Date(Date.now() + 60_000).toISOString();
      await setVaultSyncStatus(w.db, w.context, {
        vaultId: linked.id,
        status: "rate_limited",
        errorCode: "provider_rate_limited",
        errorMessage: "429",
        rateLimitedUntil: until,
      });
      const limited = await getProviderVaultSyncTarget(w.db, w.context, linked.id);
      expect(new Date(limited.rateLimitedUntil!).getTime()).toBe(new Date(until).getTime());

      // Items in a connected vault change only through the provider.
      await expectVaultError(
        upsertVaultItem(w.db, w.context, {
          vaultId: linked.id,
          name: "Direct",
          type: "api_key",
          fields: [],
        }),
        "vault_read_only",
      );
    });

    test("a write advances the epoch of every vault on its connection, also ones the writer can't see", async () => {
      const w = await world();
      const [connection, otherConnection] = [await w.connection(true), await w.connection(true)];
      const elsewhere = await createWorkspace(w.db, { accountId: w.accountId, name: "Elsewhere" });
      const link = (name: string, connectionId: string, allowed: string[] | null = null) =>
        linkProviderVault(w.db, w.context, {
          ownerKind: "user",
          name,
          source: "onepassword",
          providerConnectionId: connectionId,
          providerVaultRef: `ref-${name}`,
          mode: "read_write",
          availability: { allowedWorkspaceIds: allowed, allowPersonalWorkspaces: true },
        });
      const written = await link("Written", connection.id);
      const sibling = await link("Sibling", connection.id);
      const hidden = await link("Hidden", connection.id, [elsewhere.id]);
      const unrelated = await link("Unrelated", otherConnection.id);
      await expectVaultError(getVault(w.db, w.context, { vaultId: hidden.id }), "vault_not_found");
      const rows = async () =>
        Object.fromEntries(
          (
            await shared!.admin<{ name: string; epoch: string; rest: string }[]>`
              select name, provider_cache_epoch::text as epoch,
                (to_jsonb(vaults) - 'provider_cache_epoch')::text as rest
              from vaults where owner_kind = 'user' and account_id = ${w.accountId}
                and source = 'onepassword'`
          ).map((row) => [row.name, row]),
        );
      const before = await rows();
      const target = await getProviderVaultSyncTarget(w.db, w.context, sibling.id);
      // Two writes at once, through two of the vaults.
      await Promise.all(
        [written, sibling].map((vault) => advanceConnectionCacheEpochs(w.db, w.context, vault.id)),
      );
      const after = await rows();
      const moved = (name: string) => Number(after[name]!.epoch) - Number(before[name]!.epoch);
      expect(["Written", "Sibling", "Hidden", "Unrelated"].map(moved)).toEqual([2, 2, 2, 0]);
      for (const [name, row] of Object.entries(before)) expect(after[name]!.rest).toBe(row.rest);
      // A refresh of the sibling that began before the write no longer applies.
      await expectVaultError(
        setVaultSyncStatus(w.db, w.context, {
          vaultId: sibling.id,
          status: "ok",
          expectedCacheEpoch: target.providerCacheEpoch!,
        }),
        "provider_conflict",
      );
      await expectVaultError(
        advanceConnectionCacheEpochs(w.db, w.context, hidden.id),
        "vault_not_found",
      );
      expect(unrelated.id).not.toBe(written.id);
    });

    test("a write locks its connection's vaults by id, whatever order they are stored in", async () => {
      const w = await world();
      const connection = await w.connection(true);
      const ids: string[] = [];
      for (const name of ["One", "Two"]) {
        const vault = await linkProviderVault(w.db, w.context, {
          ownerKind: "user",
          name,
          source: "onepassword",
          providerConnectionId: connection.id,
          providerVaultRef: `ref-${name}`,
          mode: "read_write",
        });
        ids.push(vault.id);
      }
      const [low, high] = [...ids].sort() as [string, string];
      const admin = shared!.admin;
      // Store the lower id last, so that a plain update meets the higher one first.
      const stored = async () =>
        (
          await admin<{ id: string }[]>`
            select id from vaults where id in (${low}, ${high}) order by ctid`
        ).map((row) => row.id);
      for (let round = 0; round < 500 && (await stored())[1] !== low; round += 1)
        await admin`update vaults set updated_at = now() where id = ${low}`;
      expect(await stored()).toEqual([high, low]);

      let writing!: Promise<unknown>;
      await admin.begin(async (tx) => {
        await tx`select 1 from vaults where id = ${low} for update`;
        writing = advanceConnectionCacheEpochs(w.db, w.context, high);
        for (;;) {
          const [waiting] = await admin<{ n: number }[]>`
            select count(*)::int as n from pg_locks l join pg_stat_activity a using (pid)
            where not l.granted and a.datname = current_database()`;
          if (waiting!.n > 0) break;
          await Bun.sleep(20);
        }
        // It waits for the lower id and holds nothing a delete in id order needs.
        await tx`select 1 from vaults where id = ${high} for update nowait`;
      });
      await writing;
    });

    test("refuses duplicates, foreign connections and personal tokens for shared vaults", async () => {
      const w = await world();
      const sharedConnection = await w.connection(false);
      const personalConnection = await w.connection(true);
      await linkProviderVault(w.db, w.context, {
        ownerKind: "workspace",
        name: "RO",
        source: "onepassword",
        providerConnectionId: sharedConnection.id,
        providerVaultRef: "vaultro0001",
        mode: "read_only",
      });
      await expectVaultError(
        linkProviderVault(w.db, w.context, {
          ownerKind: "workspace",
          name: "RO again",
          source: "onepassword",
          providerConnectionId: sharedConnection.id,
          providerVaultRef: "vaultro0001",
          mode: "read_only",
        }),
        "vault_name_conflict",
      );
      await expectVaultError(
        linkProviderVault(w.db, w.context, {
          ownerKind: "workspace",
          name: "Unknown connection",
          source: "onepassword",
          providerConnectionId: crypto.randomUUID(),
          providerVaultRef: "vaultx",
          mode: "read_only",
        }),
        "vault_not_found",
      );
      await expectVaultError(
        linkProviderVault(w.db, w.context, {
          ownerKind: "workspace",
          name: "Personal token, shared vault",
          source: "onepassword",
          providerConnectionId: personalConnection.id,
          providerVaultRef: "vaultp0001",
          mode: "read_only",
        }),
        "vault_permission_denied",
      );
      const mine = await linkProviderVault(w.db, w.context, {
        ownerKind: "user",
        name: "My 1Password",
        source: "onepassword",
        providerConnectionId: personalConnection.id,
        providerVaultRef: "vaultp0001",
        mode: "read_write",
      });
      expect(mine.ownerKind).toBe("user");
      await expectVaultError(
        linkProviderVault(w.db, w.context, {
          ownerKind: "organization",
          name: "Org without admin",
          source: "host",
          providerVaultRef: "host-vault",
          mode: "read_only",
        }),
        "vault_permission_denied",
      );
    });

    test("links an organization vault through an organization connection", async () => {
      const w = await world();
      const connection = await w.connection(false, "organization");
      const linked = await linkProviderVault(w.db, w.context, {
        ownerKind: "organization",
        name: "Company",
        source: "onepassword",
        providerConnectionId: connection.id,
        providerVaultRef: "vaultorg001",
        mode: "read_only",
        allowOrganization: true,
      });
      expect(linked).toMatchObject({
        ownerKind: "organization",
        providerConnectionId: connection.id,
      });
    });

    test("a link waits for a workspace deletion without blocking it", async () => {
      const w = await world();
      const connection = await w.connection(false);
      let linking!: Promise<unknown>;
      // The deletion holds the workspace row before it removes the connection.
      await shared!.admin.begin(async (tx) => {
        await tx`select id from workspaces where id = ${w.workspaceId} for update`;
        linking = linkProviderVault(w.db, w.context, {
          ownerKind: "workspace",
          name: "Too late",
          source: "onepassword",
          providerConnectionId: connection.id,
          providerVaultRef: "vaultlate01",
          mode: "read_only",
        });
        linking.catch(() => undefined);
        for (let attempt = 0; ; attempt += 1) {
          const waiting = await shared!.admin`
            select 1 from pg_stat_activity
            where datname = current_database() and wait_event_type = 'Lock'
              and query ilike '%link_provider_vault%'`;
          if (waiting.length > 0) break;
          if (attempt === 200) throw new Error("the link did not wait");
          await Bun.sleep(25);
        }
        await tx`delete from connections where id = ${connection.id}`;
      });
      await expectVaultError(linking, "vault_not_found");
    });

    test("links cloud secret stores read-only through their own connections", async () => {
      const w = await world();
      for (const source of ["awssecretsmanager", "azurekeyvault", "gcpsecretmanager"] as const) {
        const connection = await createConnection(w.db, {
          accountId: w.accountId,
          workspaceId: w.workspaceId,
          subjectId: null,
          providerDomain: `vault:${source}`,
          kind: "api_key",
          credentialEncrypted: encryptEnvironmentValue(key, JSON.stringify({ provider: source })),
          grantedScopes: [],
          expiresAt: null,
          metadata: {
            credentialRole: "external_vault_provider",
            vaultProvider: {
              provider: source,
              version: 1,
              verificationStatus: "ready",
              ownership: "workspace",
            },
          },
          createdBySubjectId: w.subjectId,
        });
        const linked = await linkProviderVault(w.db, w.context, {
          ownerKind: "workspace",
          name: `Cloud ${source}`,
          source,
          providerConnectionId: connection.id,
          providerVaultRef: "store-1",
          mode: "read_only",
        });
        expect(linked).toMatchObject({
          source,
          mode: "read_only",
          providerConnectionId: connection.id,
        });
        // Another provider's connection never links as this one.
        await expectVaultError(
          linkProviderVault(w.db, w.context, {
            ownerKind: "workspace",
            name: `Cloud ${source} 2`,
            source: source === "azurekeyvault" ? "gcpsecretmanager" : "azurekeyvault",
            providerConnectionId: connection.id,
            providerVaultRef: "store-2",
            mode: "read_only",
          }),
          "vault_not_found",
        );
      }
    });

    test("links host vaults without a connection; hosted vaults have no sync target", async () => {
      const w = await world();
      const host = await linkProviderVault(w.db, w.context, {
        ownerKind: "workspace",
        name: "Host secrets",
        source: "host",
        providerConnectionId: crypto.randomUUID(),
        providerVaultRef: "host-vault",
        mode: "read_only",
      });
      expect(host).toMatchObject({ source: "host", providerConnectionId: null });
      const hosted = await createVault(w.db, w.context, { name: "Hosted", ownerKind: "workspace" });
      await expectVaultError(
        getProviderVaultSyncTarget(w.db, w.context, hosted.id),
        "vault_permission_denied",
      );
      await expectVaultError(
        getProviderVaultSyncTarget(w.db, w.context, crypto.randomUUID()),
        "vault_not_found",
      );
    });
  },
);
