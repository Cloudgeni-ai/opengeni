// A turn's commands against a connected Bitwarden vault, through the worker's
// real provider registry, resolver and database: hundreds of commands keep
// their secrets and reach the server a few times, and access taken away in
// Opengeni stops the next command. The server is the wire-level fake.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import {
  parseSecretReference,
  SecretSaveInput,
  secretValueAtDispatch,
  type SecretPrincipal,
  type SecretResolver,
} from "@opengeni/contracts";
import {
  createSecretResolver,
  createVaultService,
  externalVaultConnectionMetadata,
  syncLinkedProviderVault,
} from "@opengeni/core";
import {
  createConnection,
  createDb,
  encryptEnvironmentValue,
  ensureManagedAccessForUser,
  getConnectionMetadata,
  getVault,
  linkProviderVault,
  listVaultItems,
  revokeConnection,
  updateConnection,
  type DbClient,
  type VaultDbContext,
} from "@opengeni/db";
import { testSettings } from "@opengeni/testing/settings";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { createFakeVaultProvider } from "@opengeni/vaults/testing/fake-provider";
import { BITWARDEN_OPERATIONS, connectBitwarden } from "@opengeni/vaults-bitwarden";
import {
  FAKE_CLIENT_ID,
  FAKE_CLIENT_SECRET,
  FAKE_MASTER_PASSWORD,
  FAKE_SERVER,
  FakeBitwarden,
} from "../../../packages/vaults-bitwarden/test/fake-server";
import { createAttemptVaultAccess } from "../src/activities/agent-turn/secret-resolver";
import { createNativeExternalVaultFactories } from "../src/external-vault-providers";

setDefaultTimeout(180_000);

const key = Buffer.alloc(32, 7);
const settings = testSettings({ environmentsEncryptionKey: key.toString("base64") });
const SHELL = { surface: "shell", toolName: "exec_command" } as const;
// Built at runtime so tooling never treats it as a live reference.
const reference = (path: string) => parseSecretReference(["{{secret", `${path}}}`].join(":"))!;

let shared: SharedTestDatabase | null = null;
let client: DbClient | null = null;

beforeAll(async () => {
  shared = await acquireSharedTestDatabase("bitwarden-attempt-reads");
  if (!shared) {
    if (process.env.OPENGENI_REQUIRE_REAL_DB === "1")
      throw new Error("Real PostgreSQL is required");
    return;
  }
  client = createDb(shared.appUrl, { max: 4 });
}, 180_000);

afterAll(async () => {
  await client?.close().catch(() => undefined);
  await shared?.release();
}, 180_000);

async function person() {
  const db = client!.db;
  const userId = `bitwarden-reads-${crypto.randomUUID()}`;
  const access = await ensureManagedAccessForUser(db, {
    userId,
    email: `${userId}@example.test`,
    name: "Reader",
  });
  const grant = access.workspaceGrants[0]!;
  const scope = { accountId: grant.accountId, workspaceId: grant.workspaceId };
  const subjectId = `user:${userId}`;
  const context: VaultDbContext = { kind: "subject", ...scope, subjectId };
  const principal: SecretPrincipal = {
    kind: "human",
    ...scope,
    subjectId,
    verifiedHuman: true,
    viaApiKey: false,
  };
  return { db, scope, subjectId, context, principal };
}

/** A workspace connection to the fake server, as connecting it in Opengeni stores it. */
async function connectFake(
  p: Awaited<ReturnType<typeof person>>,
  fake: FakeBitwarden,
  fetch: (url: string, init: RequestInit) => Promise<Response> = fake.fetch,
) {
  const { credentials } = await connectBitwarden(
    {
      serverUrl: FAKE_SERVER,
      clientId: FAKE_CLIENT_ID,
      clientSecret: FAKE_CLIENT_SECRET,
      masterPassword: FAKE_MASTER_PASSWORD,
    },
    { fetch: fake.fetch },
  );
  const connection = await createConnection(p.db, {
    ...p.scope,
    subjectId: null,
    providerDomain: "vault:bitwarden",
    kind: "api_key",
    status: "active",
    credentialEncrypted: encryptEnvironmentValue(
      key,
      JSON.stringify({ provider: "bitwarden", ...credentials }),
    ),
    grantedScopes: [],
    expiresAt: null,
    metadata: externalVaultConnectionMetadata({
      version: 1,
      provider: "bitwarden",
      ownership: "workspace",
      accountId: null,
      accountName: null,
      label: null,
      verifiedAt: new Date().toISOString(),
      operations: BITWARDEN_OPERATIONS,
    }),
    createdBySubjectId: p.subjectId,
  });
  const access = createAttemptVaultAccess({
    db: p.db,
    settings,
    workspaceId: p.scope.workspaceId,
    subjectId: p.subjectId,
    hostVaultProvider: null,
    onePasswordVaultProvider: null,
    externalVaultProviders: createNativeExternalVaultFactories(settings, {
      bitwarden: { fetch },
    }),
  });
  return { connection, access };
}

/** Two linked vaults on one connection, and a server whose answers the test can hold up. */
async function twoVaults() {
  const p = await person();
  const fake = await FakeBitwarden.create();
  const teams = [fake.addCollection("Team 0"), fake.addCollection("Team 1")];
  let before: (path: string) => Promise<void> = async () => {};
  const { connection, access } = await connectFake(p, fake, async (url, init) => {
    const path = new URL(url).pathname;
    const answer = await fake.fetch(url, init);
    await before(path);
    return answer;
  });
  const vaults: { id: string }[] = [];
  const sync = (index: number, force = true) =>
    syncLinkedProviderVault({
      db: p.db,
      encryptionKey: key,
      context: p.context,
      vaultId: vaults[index]!.id,
      providers: access.providers,
      force,
    });
  for (const [index, providerVaultRef] of teams.entries()) {
    vaults.push(
      await linkProviderVault(p.db, p.context, {
        ownerKind: "workspace",
        name: `Linked ${index}`,
        source: "bitwarden",
        providerConnectionId: connection.id,
        providerVaultRef,
        mode: "read_write",
      }),
    );
    await sync(index);
  }
  const service = createVaultService({ db: p.db, encryptionKey: key, providers: access.providers });
  return {
    p,
    fake,
    teams,
    sync,
    hold: (next: typeof before) => (before = next),
    save: (index: number, item: string) =>
      service.saveForAgent(
        p.principal,
        SecretSaveInput.parse({
          item,
          vault: `Linked ${index}`,
          type: "login",
          fields: [{ name: "password", value: "v" }],
          mode: "create",
        }),
      ),
    listed: async (index: number) =>
      (await listVaultItems(p.db, p.context, { vaultId: vaults[index]!.id })).items
        .map((item) => item.name)
        .sort(),
  };
}

async function value(resolver: SecretResolver, path: string) {
  const resolved = await resolver.resolve([reference(path)], SHELL);
  return await secretValueAtDispatch([...resolved.values()][0]!);
}

describe.skipIf(!process.env.OPENGENI_TEST_PG_URL && process.env.OPENGENI_REQUIRE_REAL_DB !== "1")(
  "connected vaults in one turn (PostgreSQL)",
  () => {
    test("200 commands and repeated refreshes of ten vaults stay cheap; revoking stops the next command", async () => {
      const p = await person();
      const fake = await FakeBitwarden.create();
      const teams = Array.from({ length: 9 }, (_, index) => fake.addCollection(`Team ${index}`));
      fake.addCipher(fake.login("Token", { password: "personal-value" }));
      fake.addCipher(fake.login("Deploy", { password: "team-value" }, fake.orgKey, fake.orgId), [
        teams[0]!,
      ]);
      const { connection, access } = await connectFake(p, fake);
      for (const [index, providerVaultRef] of ["personal", ...teams].entries()) {
        const vault = await linkProviderVault(p.db, p.context, {
          ownerKind: "workspace",
          name: `Linked ${index}`,
          source: "bitwarden",
          providerConnectionId: connection.id,
          providerVaultRef,
          mode: "read_only",
        });
        const synced = await syncLinkedProviderVault({
          db: p.db,
          encryptionKey: key,
          context: p.context,
          vaultId: vault.id,
          providers: access.providers,
        });
        expect(synced.status).toBe("synced");
      }
      const service = createVaultService({
        db: p.db,
        encryptionKey: key,
        providers: access.providers,
      });
      const resolver = createSecretResolver(
        { db: p.db, encryptionKey: key, providers: access.providers },
        p.principal,
        { capabilityEnabled: true, attemptBudget: access.attemptBudget },
      );
      fake.requests.length = 0;
      const started = Date.now();
      for (let command = 0; command < 200; command += 1) {
        if (command % 50 === 25)
          await service.searchForAgent(p.principal, { query: "Token", limit: 5, refresh: true });
        expect(await value(resolver, "Linked 0/Token/password")).toBe("personal-value");
        expect(await value(resolver, "Linked 1/Deploy/password")).toBe("team-value");
      }
      const periods = Math.floor((Date.now() - started) / 30_000) + 1;
      const count = (part: string) => fake.requests.filter((entry) => entry.includes(part)).length;
      // Two items: once per period, and once after each of the four refreshes.
      expect(count("/details")).toBeLessThanOrEqual(2 * (periods + 4));
      expect(count("/api/sync")).toBeLessThanOrEqual(4);
      if (process.env.OPENGENI_PRINT_COUNTS === "1")
        console.log({
          seconds: Math.round((Date.now() - started) / 1_000),
          sync: count("/api/sync"),
          item: count("/details"),
          profile: count("/profile"),
          revision: count("/revision-date"),
        });

      await revokeConnection(p.db, p.scope.workspaceId, connection.id, p.subjectId);
      await expect(value(resolver, "Linked 0/Token/password")).rejects.toThrow();
    });

    test("a write through one linked vault takes effect through the other one with the same item", async () => {
      const p = await person();
      const fake = await FakeBitwarden.create();
      const teams = [fake.addCollection("Team 0"), fake.addCollection("Team 1")];
      fake.addCipher(fake.login("Deploy", { password: "old" }, fake.orgKey, fake.orgId), teams);
      const { connection, access } = await connectFake(p, fake);
      const vaults = [];
      for (const [index, providerVaultRef] of teams.entries()) {
        const vault = await linkProviderVault(p.db, p.context, {
          ownerKind: "workspace",
          name: `Linked ${index}`,
          source: "bitwarden",
          providerConnectionId: connection.id,
          providerVaultRef,
          mode: "read_write",
        });
        vaults.push(vault);
        await syncLinkedProviderVault({
          db: p.db,
          encryptionKey: key,
          context: p.context,
          vaultId: vault.id,
          providers: access.providers,
        });
      }
      const resolver = createSecretResolver(
        { db: p.db, encryptionKey: key, providers: access.providers },
        p.principal,
        { capabilityEnabled: true, attemptBudget: access.attemptBudget },
      );
      expect(await value(resolver, "Linked 1/Deploy/password")).toBe("old");
      const epoch = async () =>
        BigInt((await getVault(p.db, p.context, { vaultId: vaults[1]!.id })).providerCacheEpoch!);
      const before = await epoch();
      const service = createVaultService({
        db: p.db,
        encryptionKey: key,
        providers: access.providers,
      });
      await service.saveForAgent(
        p.principal,
        SecretSaveInput.parse({
          item: "Deploy",
          vault: "Linked 0",
          fields: [{ name: "password", value: "new" }],
        }),
      );
      // What every other process checks before it uses an answer it kept.
      expect(await epoch()).toBeGreaterThan(before);
      expect(await value(resolver, "Linked 1/Deploy/password")).toBe("new");
    });

    test("items saved at once in two vaults of one connection, or in one vault, are all listed", async () => {
      const it = await twoVaults();
      // A server that takes its time, so that each write lands during the other's refresh.
      it.hold(async (path) => {
        await Bun.sleep(path.endsWith("/sync") ? 400 : 60);
      });
      const saved = await Promise.all([it.save(0, "In zero"), it.save(1, "In one")]);
      expect(saved.map((entry) => entry.item.name)).toEqual(["In zero", "In one"]);
      await Promise.all([it.save(0, "First"), it.save(0, "Second")]);
      expect(await it.listed(0)).toEqual(["First", "In zero", "Second"]);
      expect(await it.listed(1)).toEqual(["In one"]);
    });

    test("a vault refreshed while another one on its connection is written still gets its news", async () => {
      const it = await twoVaults();
      it.fake.addCipher(it.fake.login("News", {}, it.fake.orgKey, it.fake.orgId), [it.teams[1]!]);
      const read = Promise.withResolvers<void>();
      const written = Promise.withResolvers<void>();
      let held = false;
      it.hold(async (path) => {
        // After the account's download, which the write would otherwise wait for.
        if (held || !path.endsWith("/config")) return;
        held = true;
        read.resolve();
        await written.promise;
      });
      const refreshing = it.sync(1);
      await read.promise;
      await it.save(0, "Written meanwhile");
      written.resolve();
      expect(await refreshing).toMatchObject({ status: "synced", overtaken: true });
      expect(await it.listed(1)).toEqual(["News"]);
    });

    test("a refused sign-in is remembered for the connection's version, and connecting again ends it", async () => {
      const p = await person();
      const fake = await FakeBitwarden.create();
      fake.addCipher(fake.login("Token", { password: "p" }));
      let refusing = false;
      let refused = 0;
      const { connection, access } = await connectFake(p, fake, async (url, init) => {
        if (refusing && url.endsWith("/connect/token")) {
          refused += 1;
          return new Response(JSON.stringify({ error: "invalid_client" }), { status: 400 });
        }
        return fake.fetch(url, init);
      });
      const vault = await linkProviderVault(p.db, p.context, {
        ownerKind: "workspace",
        name: "Linked",
        source: "bitwarden",
        providerConnectionId: connection.id,
        providerVaultRef: "personal",
        mode: "read_only",
      });
      await syncLinkedProviderVault({
        db: p.db,
        encryptionKey: key,
        context: p.context,
        vaultId: vault.id,
        providers: access.providers,
      });
      const resolver = createSecretResolver(
        { db: p.db, encryptionKey: key, providers: access.providers },
        p.principal,
        { capabilityEnabled: true, attemptBudget: access.attemptBudget },
      );
      fake.revokeTokens();
      refusing = true;
      const used = () => value(resolver, "Linked/Token/password");
      for (let command = 0; command < 20; command += 1) await expect(used()).rejects.toThrow();
      expect(refused).toBe(1);
      refusing = false;
      await expect(used()).rejects.toThrow();
      // Connected again in another process: only the stored version tells this one.
      const stored = await getConnectionMetadata(
        p.db,
        p.scope.workspaceId,
        connection.id,
        p.subjectId,
      );
      const [row] = await shared!.admin<{ credential: string }[]>`
        select credential_encrypted as credential from connections where id = ${connection.id}`;
      const updated = await updateConnection(p.db, {
        workspaceId: p.scope.workspaceId,
        connectionId: connection.id,
        visibleToSubjectId: p.subjectId,
        expectedVersion: stored!.version,
        credentialEncrypted: row!.credential,
      });
      expect(updated!.version).toBeGreaterThan(stored!.version);
      expect(await used()).toBe("p");
    });

    test("the turn's own request limit says so, and is not mistaken for the vault's", async () => {
      const p = await person();
      const host = createFakeVaultProvider({
        vaults: [
          {
            externalVaultId: "company",
            name: "Company",
            items: [{ name: "Key", type: "api_key", fields: [{ name: "value", value: "v" }] }],
          },
        ],
      });
      const access = createAttemptVaultAccess({
        db: p.db,
        settings,
        workspaceId: p.scope.workspaceId,
        subjectId: p.subjectId,
        hostVaultProvider: host,
        onePasswordVaultProvider: null,
      });
      const vault = await linkProviderVault(p.db, p.context, {
        ownerKind: "workspace",
        name: "Company",
        source: "host",
        providerVaultRef: "company",
        mode: "read_only",
      });
      await syncLinkedProviderVault({
        db: p.db,
        context: p.context,
        vaultId: vault.id,
        providers: access.providers,
      });
      const resolver = createSecretResolver(
        { db: p.db, encryptionKey: key, providers: access.providers },
        p.principal,
        { capabilityEnabled: true, attemptBudget: access.attemptBudget },
      );
      for (let command = 0; command < 50; command += 1)
        expect(await value(resolver, "Company/Key")).toBe("v");
      const failures = await value(resolver, "Company/Key").then(
        () => null,
        (error: { failures: unknown }) => error.failures,
      );
      expect(failures).toEqual([
        {
          raw: reference("Company/Key").raw,
          code: "provider_rate_limited",
          attemptLimit: 50,
          message:
            "this turn has used its 50 requests to connected vaults; the vault itself is not limiting requests, and waiting does not help. Run the remaining steps that need the secret in the next turn",
        },
      ]);
    });
  },
);
