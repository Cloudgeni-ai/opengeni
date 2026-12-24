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
  getVault,
  linkProviderVault,
  revokeConnection,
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
async function connectFake(p: Awaited<ReturnType<typeof person>>, fake: FakeBitwarden) {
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
      bitwarden: { fetch: fake.fetch },
    }),
  });
  return { connection, access };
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
