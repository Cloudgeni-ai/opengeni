// Moving and copying vault items over HTTP through the composed API, against
// PostgreSQL: a connected (remote bridge) vault is installed, linked and
// synced through its configured provider factory, and every move or copy
// between it and a hosted vault goes through that same provider. A move whose
// copy was saved but whose original could not be archived reports the copy as
// saved, so it is never repeated.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import type { Settings } from "@opengeni/config";
import {
  signDelegatedAccessToken,
  type Permission,
  type VaultProviderCredentials,
} from "@opengeni/contracts";
import type { ExternalVaultProviderFactories } from "@opengeni/core";
import { createDb, type DbClient } from "@opengeni/db";
import { createProviderCallBudget, VaultProviderError } from "@opengeni/vaults";
import { createFakeVaultProvider } from "@opengeni/vaults/testing/fake-provider";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { testSettings } from "@opengeni/testing/settings";
import { createApp } from "../src/app";

const delegationSecret = randomBytes(32).toString("hex");
const encryptionKey = randomBytes(32).toString("base64");
const signingSecret = randomBytes(32).toString("hex");
let shared: SharedTestDatabase | null;
let client: DbClient;
let settings: Settings;

beforeAll(async () => {
  shared = await acquireSharedTestDatabase("api-vault-move-routes");
  if (!shared) {
    if (process.env.OPENGENI_REQUIRE_REAL_DB === "1")
      throw new Error("Real PostgreSQL is required");
    return;
  }
  client = createDb(shared.appUrl);
  settings = testSettings({
    productAccessMode: "managed",
    delegationSecret,
    environmentsEncryptionKey: encryptionKey,
    publicBaseUrl: "https://app.example.test",
  }) as Settings;
}, 180_000);
afterAll(async () => {
  await client?.close();
  await shared?.release();
});

type Scope = { accountId: string; workspaceId: string };

async function scope(): Promise<Scope> {
  const [account] = await shared!.admin<
    { id: string }[]
  >`insert into managed_accounts (name) values ('vault move test') returning id`;
  const [workspace] = await shared!.admin<
    { id: string }[]
  >`insert into workspaces (account_id, name) values (${account!.id}, 'vault move test') returning id`;
  await shared!
    .admin`insert into workspace_inference_controls (workspace_id, account_id) values (${workspace!.id}, ${account!.id})`;
  await shared!
    .admin`insert into organization_memberships (account_id, subject_id, status, personal_workspace_id) values (${account!.id}, 'person-a', 'active', ${workspace!.id})`;
  await shared!
    .admin`insert into workspace_memberships (account_id, workspace_id, subject_id, subject_label, role, permissions)
    values (${account!.id}, ${workspace!.id}, 'person-a', 'person-a', 'member', ${shared!.admin.json([...GRANTED, "workspace:admin"])})`;
  return { accountId: account!.id, workspaceId: workspace!.id };
}

/** What the person may do; `secrets:use` lets the test reveal values it checks. */
const GRANTED: Permission[] = [
  "connections:read",
  "connections:write",
  "secrets:list",
  "secrets:write",
  "secrets:use",
];
const ADMIN: Permission[] = [...GRANTED, "workspace:admin"];

const SHOP_PASSKEY = {
  credentialId: "c2hvcC1wYXNza2V5",
  rpId: "shop.test",
  userHandle: "YWxpY2U",
  userName: "alice",
  userDisplayName: "Alice",
  privateKey: "c2hvcC1rZXk",
  signCount: 4,
  backupEligibility: false,
  backupState: false,
};

/**
 * The app with a remote bridge factory over one fake provider that keeps its
 * state across requests, as a configured bridge would.
 */
function fixture(options: { savesPasskeys?: boolean } = {}) {
  const fake = createFakeVaultProvider({
    capabilities: { passkeys: true },
    ...options,
    vaults: [
      {
        externalVaultId: "remote-vault",
        name: "Remote",
        items: [
          {
            name: "Deploy key",
            type: "api_key",
            fields: [{ name: "value", value: "deploy-secret" }],
          },
          { name: "Release token", type: "api_key", fields: [{ name: "value", value: "release" }] },
          { name: "Old token", type: "api_key", fields: [{ name: "value", value: "old-secret" }] },
        ],
      },
      {
        externalVaultId: "other-vault",
        name: "Other",
        items: [
          {
            name: "Shop",
            type: "login",
            websites: ["https://shop.test"],
            fields: [
              { name: "username", value: "alice" },
              { name: "password", kind: "concealed", value: "Plain-Password-1" },
            ],
            passkeys: [SHOP_PASSKEY],
          },
        ],
      },
    ],
  });
  const archiveUpstream = fake.archiveItem!.bind(fake);
  let archiveFailure: VaultProviderError | null = null;
  const factories: ExternalVaultProviderFactories = {
    external: async ({ credentials }) => ({
      provider: {
        ...fake,
        id: "external" as const,
        validate: async () => ({ accountId: "bridge-account", accountName: "Bridge" }),
        async archiveItem(ctx, externalVaultId, externalItemId) {
          if (archiveFailure) {
            fake.calls.push({
              op: "archiveItem",
              connectionId: ctx.connectionId,
              externalVaultId,
              externalItemId,
            });
            throw archiveFailure;
          }
          await archiveUpstream(ctx, externalVaultId, externalItemId);
        },
      },
      credentials: credentials as Extract<VaultProviderCredentials, { provider: "external" }>,
    }),
  };
  const app = createApp({
    settings,
    db: client.db,
    bus: {} as never,
    workflowClient: {} as never,
    managedAuth: null,
    externalVaultProviders: factories,
  } as never);
  async function request(
    target: Scope,
    path: string,
    method = "GET",
    body?: unknown,
    permissions: Permission[] = GRANTED,
  ) {
    const token = await signDelegatedAccessToken(delegationSecret, {
      ...target,
      subjectId: "person-a",
      permissions,
      principalKind: "human_session",
      exp: Math.floor(Date.now() / 1000) + 3600,
    });
    return app.request(`/v1/workspaces/${target.workspaceId}${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  }
  async function json<T>(response: Response, status: number): Promise<T> {
    const text = await response.text();
    if (response.status !== status) {
      throw new Error(`expected ${status}, got ${response.status}: ${text}`);
    }
    return JSON.parse(text) as T;
  }
  /** Installs a workspace bridge connection, links its vault read-write and makes a hosted vault. */
  async function world() {
    const target = await scope();
    const installed = await json<{ connectionId: string }>(
      await request(target, "/vault-providers/connections", "POST", {
        ownership: "workspace",
        credentials: {
          provider: "external",
          endpoint: "https://vault.example.test/resolve",
          signingSecret,
        },
      }),
      201,
    );
    const remote = await json<{ id: string }>(
      await request(target, "/vaults/link", "POST", {
        provider: "external",
        connectionId: installed.connectionId,
        externalVaultId: "remote-vault",
        ownerKind: "workspace",
        mode: "read_write",
        name: "Remote",
      }),
      201,
    );
    const team = await json<{ id: string }>(
      await request(target, "/vaults", "POST", { name: "Team", ownerKind: "workspace" }),
      201,
    );
    const other = async () =>
      await json<{ id: string }>(
        await request(target, "/vaults/link", "POST", {
          provider: "external",
          connectionId: installed.connectionId,
          externalVaultId: "other-vault",
          ownerKind: "workspace",
          mode: "read_write",
          name: "Other",
        }),
        201,
      );
    return { target, remote, team, other };
  }
  type Item = {
    id: string;
    name: string;
    vaultId: string;
    archivedAt: string | null;
    fields: Array<{ id: string; name: string }>;
  };
  async function items(target: Scope, vaultId: string) {
    return (
      await json<{ items: Array<{ id: string; name: string; archivedAt: string | null }> }>(
        await request(target, `/vaults/${vaultId}/items`),
        200,
      )
    ).items;
  }
  async function itemNamed(target: Scope, vaultId: string, name: string) {
    const summary = (await items(target, vaultId)).find((item) => item.name === name);
    if (!summary) throw new Error(`${name} is not listed`);
    return await json<Item>(await request(target, `/vaults/${vaultId}/items/${summary.id}`), 200);
  }
  async function reveal(target: Scope, item: Item) {
    const field = item.fields.find((candidate) => candidate.name === "value")!;
    return (
      await json<{ value: string }>(
        await request(
          target,
          `/vaults/${item.vaultId}/items/${item.id}/fields/${field.id}/reveal`,
          "POST",
          {},
          // Values are checked as an admin: password-manager items and copies
          // a member could only use are hidden from members (docs/secrets.md,
          // "Who can see a value"); these tests are about the move itself.
          ADMIN,
        ),
        200,
      )
    ).value;
  }
  /** The names the provider itself still lists (archived items are not listed). */
  const providerNames = async () =>
    (
      await fake.listItems(
        { connectionId: "inspection", budget: createProviderCallBudget(50) },
        "remote-vault",
      )
    ).map((item) => item.name);
  return {
    fake,
    request,
    json,
    world,
    items,
    itemNamed,
    reveal,
    providerNames,
    archives: () => fake.calls.filter((call) => call.op === "archiveItem"),
    writes: () => fake.calls.filter((call) => call.op === "writeItem"),
    failArchive: (failure: VaultProviderError | null) => {
      archiveFailure = failure;
    },
  };
}

describe.skipIf(!process.env.OPENGENI_TEST_PG_URL && process.env.OPENGENI_REQUIRE_REAL_DB !== "1")(
  "moving vault items over HTTP through configured providers",
  () => {
    test("copies and moves from a connected vault into a hosted one", async () => {
      if (!shared) return;
      const f = fixture();
      const { target, remote, team } = await f.world();

      // Copy: the hosted copy holds the provider's value; the original stays.
      // A member can't see password-manager values, so their copy is use-only.
      const deploy = await f.itemNamed(target, remote.id, "Deploy key");
      const copied = await f.json<{ id: string; vaultId: string; name: string }>(
        await f.request(target, `/vaults/${remote.id}/items/${deploy.id}/move`, "POST", {
          targetVaultId: team.id,
          mode: "copy",
        }),
        200,
      );
      expect(copied).toMatchObject({ vaultId: team.id, name: "Deploy key" });
      const memberCopy = await f.itemNamed(target, team.id, "Deploy key");
      expect(memberCopy).toMatchObject({ useOnly: true, canReveal: false });
      const refused = await f.request(
        target,
        `/vaults/${team.id}/items/${memberCopy.id}/fields/${memberCopy.fields[0]!.id}/reveal`,
        "POST",
        {},
        ADMIN,
      );
      expect(refused.status).toBe(403);
      expect(await refused.text()).not.toContain("deploy-secret");
      // An admin's copy can be seen, and holds the provider's value.
      await f.json(
        await f.request(
          target,
          `/vaults/${remote.id}/items/${deploy.id}/move`,
          "POST",
          { targetVaultId: team.id, mode: "copy", newName: "Deploy key (admin)" },
          ADMIN,
        ),
        200,
      );
      expect(await f.reveal(target, await f.itemNamed(target, team.id, "Deploy key (admin)"))).toBe(
        "deploy-secret",
      );
      expect(f.archives()).toHaveLength(0);
      expect(await f.providerNames()).toContain("Deploy key");

      // Move (as an admin, so the value can be checked): saved in the hosted
      // vault, then the original is archived upstream.
      const release = await f.itemNamed(target, remote.id, "Release token");
      const moved = await f.json<{ id: string; vaultId: string }>(
        await f.request(
          target,
          `/vaults/${remote.id}/items/${release.id}/move`,
          "POST",
          { targetVaultId: team.id, mode: "move" },
          ADMIN,
        ),
        200,
      );
      expect(moved.vaultId).toBe(team.id);
      expect(await f.reveal(target, await f.itemNamed(target, team.id, "Release token"))).toBe(
        "release",
      );
      expect(f.archives()).toHaveLength(1);
      expect(f.archives()[0]).toMatchObject({ externalVaultId: "remote-vault" });
      expect(await f.providerNames()).not.toContain("Release token");

      // The copy was saved but the provider refused to archive the original:
      // the response says so (saved, not archived) with both sides' IDs.
      f.failArchive(new VaultProviderError("provider_unavailable", "bridge offline"));
      const old = await f.itemNamed(target, remote.id, "Old token");
      const response = await f.request(
        target,
        `/vaults/${remote.id}/items/${old.id}/move`,
        "POST",
        {
          targetVaultId: team.id,
          mode: "move",
        },
        ADMIN,
      );
      const body = (await response.json()) as {
        error: string;
        message: string;
        details: Record<string, unknown>;
      };
      expect(response.status).toBe(503);
      expect(body.error).toBe("provider_unavailable");
      const saved = await f.itemNamed(target, team.id, "Old token");
      expect(body.details).toEqual({
        saved: true,
        sourceArchived: false,
        vaultId: team.id,
        itemId: saved.id,
        sourceItemId: old.id,
        sourceVaultId: remote.id,
      });
      expect(body.message).toContain("Do not move it again");
      expect(await f.reveal(target, saved)).toBe("old-secret");
      expect(f.archives()).toHaveLength(2);
      expect(await f.providerNames()).toContain("Old token");
      expect((await f.itemNamed(target, remote.id, "Old token")).archivedAt).toBeNull();
    }, 60_000);

    test("copies and moves from a hosted vault into a connected one", async () => {
      if (!shared) return;
      const f = fixture();
      const { target, remote, team } = await f.world();
      const create = async (name: string, value: string) =>
        await f.json<{ id: string }>(
          await f.request(target, `/vaults/${team.id}/items`, "POST", {
            type: "api_key",
            name,
            fields: [{ name: "value", kind: "concealed", value }],
          }),
          201,
        );
      const shared1 = await create("Shared token", "shared-secret");
      const moving = await create("Moving token", "moving-secret");

      await f.json(
        await f.request(target, `/vaults/${team.id}/items/${shared1.id}/move`, "POST", {
          targetVaultId: remote.id,
          mode: "copy",
        }),
        200,
      );
      await f.json(
        await f.request(target, `/vaults/${team.id}/items/${moving.id}/move`, "POST", {
          targetVaultId: remote.id,
          mode: "move",
        }),
        200,
      );
      // Both were written through the provider and read back from it.
      expect(f.writes()).toHaveLength(2);
      expect(await f.reveal(target, await f.itemNamed(target, remote.id, "Shared token"))).toBe(
        "shared-secret",
      );
      expect(await f.reveal(target, await f.itemNamed(target, remote.id, "Moving token"))).toBe(
        "moving-secret",
      );
      // The copied original stays; the moved one is archived (recoverably) in the hosted vault.
      const hosted = await f.items(target, team.id);
      expect(hosted.map((item) => item.name)).toContain("Shared token");
      expect(hosted.map((item) => item.name)).not.toContain("Moving token");
    }, 60_000);

    describe("a login that holds a passkey", () => {
      const inspection = () => ({
        connectionId: "inspection",
        budget: createProviderCallBudget(50),
      });
      async function withLogin(options: { savesPasskeys?: boolean } = { savesPasskeys: true }) {
        const f = fixture(options);
        const { target, remote, team, other } = await f.world();
        const from = await other();
        const shop = await f.itemNamed(target, from.id, "Shop");
        const move = async (targetVaultId: string, mode = "move") =>
          await f.request(
            target,
            `/vaults/${from.id}/items/${shop.id}/move`,
            "POST",
            { targetVaultId, mode },
            ADMIN,
          );
        const passkeysIn = async (vault: "remote-vault" | "other-vault") => {
          const items = await f.fake.listItems(inspection(), vault);
          const logins = items.filter(({ name, archivedAt }) => name === "Shop" && !archivedAt);
          return await Promise.all(
            logins.map((item) => f.fake.readPasskeys!(inspection(), vault, item.externalItemId)),
          );
        };
        return { ...f, target, remote, team, shop, move, passkeysIn };
      }

      test("moves with it, in one write, before the original is archived", async () => {
        if (!shared) return;
        const f = await withLogin();
        // The count kept here can be ahead of the one in the password manager.
        await shared.admin`update vault_items set passkey_sign_count = 6 where id = ${f.shop.id}`;
        const moved = await f.json<{ vaultId: string; hasPasskey: boolean; type: string }>(
          await f.move(f.remote.id),
          200,
        );
        expect(moved).toMatchObject({ vaultId: f.remote.id, type: "login", hasPasskey: true });
        expect(f.writes()).toHaveLength(1);
        expect(await f.passkeysIn("remote-vault")).toEqual([[{ ...SHOP_PASSKEY, signCount: 6 }]]);
        expect(await f.passkeysIn("other-vault")).toEqual([]);
      }, 60_000);

      test("stays where the other vault can't keep its passkey, and can be copied", async () => {
        if (!shared) return;
        const f = await withLogin();
        const refused = await f.move(f.team.id);
        expect(refused.status).toBeGreaterThanOrEqual(400);
        expect(await refused.json()).toMatchObject({
          error: "vault_operation_unsupported",
          message:
            "Shop holds a passkey, which Opengeni can't save with it in Team, so nothing was moved. A copy leaves the passkey on the original.",
        });
        expect(await f.items(f.target, f.team.id)).toEqual([]);
        expect((await f.move(f.team.id, "copy")).status).toBe(200);
        expect(await f.passkeysIn("other-vault")).toEqual([[SHOP_PASSKEY]]);

        const unable = await withLogin({});
        expect(await (await unable.move(unable.remote.id)).json()).toMatchObject({
          error: "vault_operation_unsupported",
        });
        expect(unable.writes()).toEqual([]);
        expect(await unable.passkeysIn("other-vault")).toEqual([[SHOP_PASSKEY]]);
      }, 60_000);

      test("stays when its passkey isn't given out, or isn't given back the same", async () => {
        if (!shared) return;
        const f = await withLogin();
        const readPasskeys = f.fake.readPasskeys!;
        f.fake.readPasskeys = async () => [];
        expect(await (await f.move(f.remote.id)).json()).toMatchObject({
          error: "vault_operation_unsupported",
          message:
            "Other doesn't give out the passkey of Shop, so nothing was moved. A copy leaves the passkey on the original.",
        });
        expect(f.writes()).toEqual([]);

        f.fake.readPasskeys = async (ctx, vault, item) => {
          const read = await readPasskeys(ctx, vault, item);
          return vault === "other-vault"
            ? read
            : read.map((passkey) => ({ ...passkey, privateKey: "another" }));
        };
        const body = (await (await f.move(f.remote.id)).json()) as {
          message: string;
          details: Record<string, unknown>;
        };
        expect(body.message).toBe(
          "Saved Shop in Remote, but could not confirm its passkey there (Remote accepted the passkey but did not give the same one back), so the original in Other was kept. Do not move it again: archive the copy in Remote first.",
        );
        expect(body.details).toMatchObject({ saved: true, sourceArchived: false });
        expect(f.archives()).toEqual([]);
        f.fake.readPasskeys = readPasskeys;
        expect(await f.passkeysIn("other-vault")).toEqual([[SHOP_PASSKEY]]);
      }, 60_000);
    });

    describe("a passkey moving into a connected vault", () => {
      const credentialId = "+/9hbGljZQ==";
      const privateKey = "TUlHSEFnRUFNQk1H";
      const user = createHash("sha256").update("person-a").digest("base64");
      const inspection = () => ({
        connectionId: "inspection",
        budget: createProviderCallBudget(50),
      });
      async function withPasskey(options: { savesPasskeys?: boolean } = { savesPasskeys: true }) {
        const f = fixture(options);
        const { target, remote, team } = await f.world();
        const text = (name: string, value: string) => ({ name, kind: "text", value });
        const passkey = await f.json<{ id: string }>(
          await f.request(target, `/vaults/${team.id}/items`, "POST", {
            type: "passkey",
            name: "example.test passkey for alice",
            websites: ["https://login.example.test"],
            fields: [
              text("rpId", "example.test"),
              text("credentialId", credentialId),
              text("userHandle", user),
              text("userName", "alice"),
              text("backupEligibility", "true"),
              text("backupState", "true"),
              text("whyHere", "New secrets go to Remote, but it was away."),
              { name: "privateKey", kind: "concealed", value: privateKey },
            ],
          }),
          201,
        );
        await shared!.admin`update vault_items set passkey_sign_count = 9 where id = ${passkey.id}`;
        const move = async (mode = "move") =>
          await f.request(
            target,
            `/vaults/${team.id}/items/${passkey.id}/move`,
            "POST",
            { targetVaultId: remote.id, mode },
            ADMIN,
          );
        const refusal = async (response: Response) => {
          const { error, message } = (await response.json()) as { error: string; message: string };
          return { status: response.status, error, message };
        };
        const hosted = async () => (await f.items(target, team.id)).map(({ name }) => name);
        /** What the provider itself holds, by login name. */
        const upstream = async () => {
          const found = [];
          for (const { name, externalItemId, passkeys } of await f.fake.listItems(
            inspection(),
            "remote-vault",
          )) {
            if (!passkeys?.length) continue;
            const read = await f.fake.readPasskeys!(inspection(), "remote-vault", externalItemId);
            found.push(...read.map((entry) => ({ name, ...entry })));
          }
          return found;
        };
        return { ...f, target, remote, team, passkey, move, refusal, hosted, upstream };
      }
      const moved = {
        name: "example.test passkey for alice",
        rpId: "example.test",
        credentialId: "-_9hbGljZQ",
        userHandle: user.replace(/\+/gu, "-").replace(/\//gu, "_").replace(/=+$/u, ""),
        userName: "alice",
        userDisplayName: "alice",
        privateKey,
        signCount: 9,
        backupEligibility: true,
        backupState: true,
      };

      test("arrives as the same passkey, and only then is the original archived", async () => {
        if (!shared) return;
        const f = await withPasskey();
        // A second copy would count its sign-ins apart.
        expect(await f.refusal(await f.move("copy"))).toMatchObject({
          error: "vault_operation_unsupported",
          message: "a passkey can't be copied to a connected vault; move it instead",
        });
        expect(await f.upstream()).toEqual([]);

        // A browser signs in with the original while its copy is being read back.
        const readPasskeys = f.fake.readPasskeys!;
        f.fake.readPasskeys = async (...args) => {
          const read = await readPasskeys(...args);
          await shared!
            .admin`update vault_items set passkey_sign_count = 12 where id = ${f.passkey.id}`;
          return read;
        };
        const result = await f.json<{ vaultId: string; name: string; passkey: unknown }>(
          await f.move(),
          200,
        );
        f.fake.readPasskeys = readPasskeys;
        expect(result).toMatchObject({ vaultId: f.remote.id, name: moved.name });
        expect(await f.upstream()).toEqual([{ ...moved, signCount: 12 }]);
        expect(await f.hosted()).toEqual([]);
        const [original] = await shared.admin`
          select archived_at from vault_items where id = ${f.passkey.id}`;
        expect(original!["archived_at"]).not.toBeNull();
      }, 60_000);

      test("joins the only login for its site and account", async () => {
        if (!shared) return;
        const f = await withPasskey();
        await f.json(
          await f.request(f.target, `/vaults/${f.remote.id}/items`, "POST", {
            type: "login",
            name: "Example",
            websites: ["https://example.test"],
            fields: [
              { name: "username", kind: "text", value: "Alice" },
              { name: "password", kind: "concealed", value: "Plain-Password-1" },
            ],
          }),
          201,
        );
        expect(await f.json<{ name: string }>(await f.move(), 200)).toMatchObject({
          name: "Example",
        });
        expect(await f.upstream()).toEqual([{ ...moved, name: "Example" }]);
      }, 60_000);

      test("keeps the original when the vault can't take it or gives another one back", async () => {
        if (!shared) return;
        const unable = await withPasskey({});
        expect(await unable.refusal(await unable.move())).toMatchObject({
          error: "vault_operation_unsupported",
          message: "Opengeni can't save passkeys in Remote, so this one stays in Team",
        });
        expect(await unable.hosted()).toEqual([moved.name]);

        const f = await withPasskey();
        const { readPasskeys, savePasskey } = f.fake;
        f.fake.savePasskey = async () => {
          throw new VaultProviderError("provider_unavailable", "The server did not answer.");
        };
        expect(await f.refusal(await f.move())).toMatchObject({ error: "provider_unavailable" });
        expect(await f.hosted()).toEqual([moved.name]);
        f.fake.savePasskey = savePasskey!;
        f.fake.readPasskeys = async (...args) =>
          (await readPasskeys!(...args)).map((entry) => ({ ...entry, privateKey: "another" }));
        expect(await f.refusal(await f.move())).toMatchObject({
          error: "provider_outcome_unknown",
        });
        expect(await f.hosted()).toEqual([moved.name]);

        // The vault has it by now: moving again finishes without a second copy.
        f.fake.readPasskeys = readPasskeys!;
        expect((await f.move()).status).toBe(200);
        expect(await f.upstream()).toEqual([moved]);
        expect(await f.hosted()).toEqual([]);
      }, 60_000);
    });

    test("moves keep their permission and path checks", async () => {
      if (!shared) return;
      const f = fixture();
      const { target, remote, team } = await f.world();
      const deploy = await f.itemNamed(target, remote.id, "Deploy key");
      const body = { targetVaultId: team.id, mode: "move" };
      const readOnly = await f.request(
        target,
        `/vaults/${remote.id}/items/${deploy.id}/move`,
        "POST",
        body,
        ["secrets:list"],
      );
      expect(readOnly.status).toBe(403);
      // The item must live in the vault the path names.
      const wrongPath = await f.request(
        target,
        `/vaults/${team.id}/items/${deploy.id}/move`,
        "POST",
        body,
      );
      expect(wrongPath.status).toBe(404);
      expect(f.archives()).toHaveLength(0);
      expect(f.writes()).toHaveLength(0);
      expect((await f.items(target, team.id)).map((item) => item.name)).toEqual([]);
    }, 60_000);
  },
);
