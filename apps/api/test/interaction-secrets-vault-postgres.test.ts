// The vault-backed interaction port against PostgreSQL (0739): agent-owned
// passkeys are saved as vault items, leased to one browser at a time (Q-32),
// sign counts only move forward (D20), and Browser references resolve through
// the real resolver. A connected password manager's login that holds a passkey
// (0986) is found by a passkey search and leased with key material read live
// from the provider, and its sign count is written back where allowed.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import {
  type AccessGrant,
  allAgentCapabilities,
  type BrowserPasskeyCredentialMaterial,
  parseSecretReference,
  referenceKey,
  type SecretPrincipal,
} from "@opengeni/contracts";
import { createVaultService, syncLinkedProviderVault, toVaultItem } from "@opengeni/core";
import {
  claimSessionWorkForAttempt,
  createDb,
  createSession,
  createVault,
  encryptEnvironmentValue,
  ensureDefaultVault,
  ensureManagedAccessForUser,
  getVault,
  getVaultItem,
  initializeSessionStartAtomically,
  linkProviderVault,
  listVaultItems,
  loadVaultPasskeys,
  setSecretApprovalRules,
  setSessionVaultPolicy,
  updatePasskeySignCount,
  updateVault,
  upsertVaultItem,
  type DbClient,
} from "@opengeni/db";
import {
  createProviderCallBudget,
  createVaultProviderRegistry,
  type ProviderPasskey,
  VaultProviderError,
} from "@opengeni/vaults";
import { createFakeVaultProvider } from "@opengeni/vaults/testing/fake-provider";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import {
  CONNECTED_PASSKEY_MAX_AGE_MS,
  createVaultInteractionSecretsPort,
} from "../src/interaction-secrets-vault";

setDefaultTimeout(180_000);

const key = new Uint8Array(32).fill(11);
let shared: SharedTestDatabase | null = null;
let client: DbClient | null = null;

beforeAll(async () => {
  shared = await acquireSharedTestDatabase("interaction-secrets-vault");
  if (!shared) {
    if (process.env.OPENGENI_REQUIRE_REAL_DB === "1")
      throw new Error("Real PostgreSQL is required");
    return;
  }
}, 180_000);

const LOAD_VAULT_PASSKEYS =
  "opengeni_private.load_vault_passkeys_v1(jsonb, text, integer, text, bigint, integer)";

/** The one-call load is withheld from the runtime for one release, so both
 * ways of loading serve. A client learns once that it is granted. */
async function offerPasskeyLoad(offered: boolean): Promise<void> {
  if (!shared) return;
  await shared.admin.unsafe(
    `${offered ? "grant" : "revoke"} execute on function ${LOAD_VAULT_PASSKEYS}
      ${offered ? "to" : "from"} opengeni_app`,
  );
  await client?.close();
  client = createDb(shared.appUrl, { max: 4 });
}

afterAll(async () => {
  await client?.close().catch(() => undefined);
  await shared?.release();
}, 180_000);

async function agentAttempt(): Promise<{
  principal: Extract<SecretPrincipal, { kind: "attempt" }>;
  subjectId: string;
  grant: AccessGrant;
}> {
  const db = client!.db;
  const userId = `w4-passkeys-${crypto.randomUUID()}`;
  const access = await ensureManagedAccessForUser(db, {
    userId,
    email: `${userId}@example.test`,
    name: "Passkeys",
  });
  const grant = access.workspaceGrants[0]!;
  const subjectId = `user:${userId}`;
  const principal = await startAttempt({ ...grant, subjectId });
  return { subjectId, principal, grant: { ...grant, subjectId } };
}

async function startAttempt(grant: {
  accountId: string;
  workspaceId: string;
  subjectId: string;
}): Promise<Extract<SecretPrincipal, { kind: "attempt" }>> {
  const db = client!.db;
  const { subjectId } = grant;
  const session = await createSession(db, {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId,
    initialMessage: "log in",
    resources: [],
    metadata: {},
    model: "scripted-model",
    reasoningEffort: "medium",
    latencyMode: "standard",
    sandboxBackend: "none",
    createdBy: { kind: "subject", subjectId },
    subjectId,
  });
  const started = await initializeSessionStartAtomically(db, {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId,
    sessionId: session.id,
    reasoningEffortFallback: "low",
    createdEventPayload: {},
  });
  if (!started.turn) throw new Error("initial turn was not created");
  const attemptId = crypto.randomUUID();
  const claimed = await claimSessionWorkForAttempt(db, grant.workspaceId, {
    sessionId: session.id,
    workflowId: `session-${session.id}`,
    workflowRunId: crypto.randomUUID(),
    dispatchId: crypto.randomUUID(),
    attemptId,
    trigger: { kind: "next" },
  });
  if (claimed.action !== "claimed") throw new Error(`claim failed: ${claimed.reason}`);
  return {
    kind: "attempt",
    accountId: grant.accountId,
    workspaceId: grant.workspaceId,
    sessionId: session.id,
    turnId: claimed.turn.id,
    attemptId,
    executionGeneration: claimed.turn.executionGeneration,
  };
}

const credential: BrowserPasskeyCredentialMaterial = {
  rpId: "localhost",
  credentialId: "Y3JlZGVudGlhbC1pZC0xMjM0NTY",
  userHandle: "dXNlci1oYW5kbGU",
  userName: "alice",
  userDisplayName: "Alice",
  privateKey: "TUlHSEFnRUFNQk1HQnlxR1NNNDlBZ0VHQ0NxR1NNNDlBd0VIQkcwd2F3SUJBUVFn",
  signCount: 1,
};

/** An attempt with one hosted passkey and one in a connected password manager. */
async function browserUser() {
  const db = client!.db;
  const { principal, subjectId } = await agentAttempt();
  const scope = { accountId: principal.accountId, workspaceId: principal.workspaceId };
  const context = { kind: "subject" as const, ...scope, subjectId };
  const host = createFakeVaultProvider({
    capabilities: { passkeys: true },
    vaults: [
      {
        externalVaultId: "logins",
        name: "Logins",
        items: [
          {
            name: "Connected",
            type: "login",
            websites: ["https://example.com"],
            fields: [{ name: "username", value: "carol" }],
            passkeys: [
              {
                credentialId: "Y29ubmVjdGVk",
                rpId: "example.com",
                userHandle: "dXNlci1oYW5kbGU",
                userName: "carol",
                userDisplayName: "Carol",
                privateKey: "connected-key",
                signCount: 1,
                backupEligibility: false,
                backupState: false,
              },
            ],
          },
        ],
      },
    ],
  });
  const readPasskeys = host.readPasskeys!.bind(host);
  const provider = {
    reads: 0,
    reachable: true,
    /** Happens once, while the next passkey is being read. */
    meanwhile: null as (() => Promise<void>) | null,
    connection: null as string | null,
    context: null as Parameters<typeof readPasskeys>[0] | null,
  };
  host.readPasskeys = async (...args) => {
    provider.reads += 1;
    provider.context = args[0];
    const { meanwhile } = provider;
    provider.meanwhile = null;
    await meanwhile?.();
    if (!provider.reachable) throw new VaultProviderError("provider_unavailable", "no answer");
    return await readPasskeys(...args);
  };
  const providers = createVaultProviderRegistry({
    host: async () => host,
    external: async (connectionId) => {
      provider.connection = connectionId;
      return host;
    },
  });
  /** Who the password managers were opened for. */
  const openedFor: Array<string | null> = [];
  const withPort = (offersProviders = true) =>
    createVaultInteractionSecretsPort({
      db,
      encryptionKey: key,
      ...(offersProviders
        ? {
            providersFor: (_workspaceId, onBehalfOf) => {
              openedFor.push(onBehalfOf);
              return providers;
            },
          }
        : {}),
    });
  const store = withPort().passkeys!;
  const hosted = await store.saveRegistered(principal, { credential, origin: null });
  openedFor.length = 0;
  const connect = async () => {
    const vault = await linkProviderVault(db, context, {
      ownerKind: "workspace",
      name: "Logins",
      source: "host",
      providerVaultRef: "logins",
      mode: "read_write",
    });
    await syncLinkedProviderVault({ db, context, vaultId: vault.id, providers, force: true });
    const { items } = await listVaultItems(db, context, { vaultId: vault.id });
    return { vaultId: vault.id, itemId: items[0]!.id };
  };
  /** What an action finds, given the tag its browser confirmed. */
  const lease = async (held: string | null, holder = "browser-a", who = principal) => {
    provider.reads = 0;
    const { credentials, tag } = await store.leaseUnlessHeld!(who, holder, 600, held);
    return {
      users: credentials?.map(({ userName }) => userName).sort() ?? null,
      tag,
      reads: provider.reads,
    };
  };
  return {
    db,
    principal,
    subjectId,
    scope,
    context,
    store,
    withPort,
    openedFor,
    hosted,
    provider,
    connect,
    lease,
  };
}

const withoutDatabase =
  !process.env.OPENGENI_TEST_PG_URL && process.env.OPENGENI_REQUIRE_REAL_DB !== "1";

/** An attempt whose person has a connected vault with one login, which takes
 * their new secrets once `choose` has run. */
async function chosenVaultUser() {
  const db = client!.db;
  const { principal, subjectId, grant } = await agentAttempt();
  const scope = { accountId: principal.accountId, workspaceId: principal.workspaceId };
  const context = { kind: "subject" as const, ...scope, subjectId };
  const vaults = [
    {
      externalVaultId: "mine",
      name: "Mine",
      items: [
        {
          name: "Site",
          type: "login" as const,
          websites: ["https://login.example.test"],
          fields: [
            { name: "username", value: "alice" },
            { name: "password", kind: "concealed" as const, value: "Plain-Password-1" },
          ],
        },
      ],
    },
  ];
  const host = createFakeVaultProvider({
    capabilities: { passkeys: true },
    savesPasskeys: true,
    vaults,
  });
  const connected = { provider: host };
  const providers = createVaultProviderRegistry({ host: async () => connected.provider });
  const vault = await linkProviderVault(db, context, {
    ownerKind: "user",
    name: "Mine",
    source: "host",
    providerVaultRef: "mine",
    mode: "read_write",
  });
  await syncLinkedProviderVault({ db, context, vaultId: vault.id, providers, force: true });
  const logged: Array<{ event: string; fields: Record<string, unknown> }> = [];
  const newStore = () =>
    createVaultInteractionSecretsPort({
      db,
      encryptionKey: key,
      providersFor: () => providers,
      log: (event, fields) => logged.push({ event, fields }),
    }).passkeys!;
  const choose = async () => {
    const { generation } = await getVault(db, context, { vaultId: vault.id });
    await updateVault(db, context, {
      vaultId: vault.id,
      expectedGeneration: generation,
      takesNewSecrets: true,
    });
  };
  /** Each login in the connected vault, with how many passkeys it has. */
  const names = async () =>
    (await host.listItems({ connectionId: null, budget: createProviderCallBudget(5) }, "mine"))
      .map(({ name, passkeys }) => [name, passkeys?.length ?? 0])
      .sort();
  /** The passkeys in the person's Private vault, archived ones left out. */
  const hostedPasskeys = async () => {
    const { id: vaultId } = await ensureDefaultVault(db, context, {
      workspaceId: scope.workspaceId,
      ownerKind: "user",
    });
    const { items } = await listVaultItems(db, context, { vaultId });
    return items.filter(({ type, archivedAt }) => type === "passkey" && archivedAt === null);
  };
  return {
    db,
    principal,
    grant,
    scope,
    context,
    vaults,
    host,
    connected,
    providers,
    vault,
    logged,
    newStore,
    choose,
    names,
    hostedPasskeys,
  };
}

describe.skipIf(withoutDatabase).each(["item by item", "in one call"])(
  "vault-backed interaction secrets (PostgreSQL), passkeys loaded %s",
  (way) => {
    beforeAll(() => offerPasskeyLoad(way === "in one call"));

    for (const backupEligibility of [undefined, false, true]) {
      test(`passkeys: save, lease, count and release with backup eligibility ${backupEligibility}`, async () => {
        if (!client) return;
        const db = client.db;
        const { principal } = await agentAttempt();
        const port = createVaultInteractionSecretsPort({ db, encryptionKey: key });
        const store = port.passkeys!;
        const storedCredential = {
          ...credential,
          ...(backupEligibility === undefined
            ? {}
            : { backupEligibility, backupState: backupEligibility }),
        };

        const { itemId } = await store.saveRegistered(principal, {
          credential: storedCredential,
          origin: "http://localhost:47423",
        });
        const row = await getVaultItem(db, { kind: "principal", principal }, { itemId });
        expect(row.type).toBe("passkey");
        expect(row.name).toBe("localhost passkey for alice");
        expect(row.websites).toEqual(["http://localhost:47423"]);
        expect(row.fields.map((field) => [field.name, field.kind]).sort()).toEqual(
          [
            ["credentialId", "text"],
            ["privateKey", "concealed"],
            ["rpId", "text"],
            ["userHandle", "text"],
            ["userName", "text"],
            ...(backupEligibility === undefined
              ? []
              : [
                  ["backupEligibility", "text"],
                  ["backupState", "text"],
                ]),
          ].sort(),
        );
        expect(Number(row.passkeySignCount)).toBe(1);

        // A second registration for the same user gets a distinct name.
        const second = await store.saveRegistered(principal, {
          credential: { ...credential, credentialId: "c2Vjb25kLWNyZWRlbnRpYWw", signCount: 0 },
          origin: null,
        });
        const secondRow = await getVaultItem(
          db,
          { kind: "principal", principal },
          {
            itemId: second.itemId,
          },
        );
        expect(secondRow.name).toBe("localhost passkey for alice nRpYWw");
        expect(secondRow.websites).toEqual(["https://localhost"]);

        const leased = await store.lease(principal, "browser-a", 600);
        expect(leased.map((entry) => entry.itemId).sort()).toEqual([itemId, second.itemId].sort());
        const first = leased.find((entry) => entry.itemId === itemId)!;
        expect(first).toEqual({ ...storedCredential, userDisplayName: null, itemId });

        // The most recent holder takes over, so a passkey registered in one
        // browser works at once in another.
        const takenOver = await store.lease(principal, "browser-b", 600);
        expect(takenOver.map((entry) => entry.itemId).sort()).toEqual(
          [itemId, second.itemId].sort(),
        );

        await store.updateSignCount(principal, itemId, 7);
        await store.updateSignCount(principal, itemId, 3);
        const renewed = await store.lease(principal, "browser-a", 600);
        expect(renewed.find((entry) => entry.itemId === itemId)?.signCount).toBe(7);

        // Releasing a holder that no longer holds anything leaves the current lease.
        await store.release("browser-b");
        const kept = await getVaultItem(db, { kind: "principal", principal }, { itemId });
        expect(kept.passkeyLeasedUntil).not.toBeNull();

        await store.release("browser-a");
        const taken = await store.lease(principal, "browser-b", 600);
        expect(taken.map((entry) => entry.itemId).sort()).toEqual([itemId, second.itemId].sort());
        await store.release("browser-b");
      });
    }

    test("hosted passkeys: field approval rules gate only the passkey's own fields", async () => {
      if (!client) return;
      const db = client.db;
      const { principal, subjectId } = await agentAttempt();
      const scope = { accountId: principal.accountId, workspaceId: principal.workspaceId };
      const logs: Array<[string, Record<string, unknown>]> = [];
      const port = createVaultInteractionSecretsPort({
        db,
        encryptionKey: key,
        log: (event, fields) => logs.push([event, fields]),
      });
      const store = port.passkeys!;
      const { itemId } = await store.saveRegistered(principal, { credential, origin: null });
      const row = await getVaultItem(db, { kind: "principal", principal }, { itemId });
      const rule = { itemId, vaultId: row.vaultId, item: false, subjectId };
      const leaseLogs = () => logs.filter(([event]) => event === "browser.passkey.leased");

      expect(await store.lease(principal, "browser-a", 600)).toHaveLength(1);
      expect(leaseLogs().at(-1)![1]).toEqual({
        holder: "browser-a",
        loaded: [{ itemId, rpId: "localhost" }],
        skipped: [],
      });
      // An unchanged outcome is logged once per browser.
      await store.lease(principal, "browser-a", 600);
      expect(leaseLogs()).toHaveLength(1);

      // Asking before the private key is used is asking before the passkey is.
      await setSecretApprovalRules(db, scope, { ...rule, fieldKeys: ["privatekey"] });
      expect(await store.lease(principal, "browser-a", 600)).toEqual([]);
      expect(leaseLogs().at(-1)![1]).toEqual({
        holder: "browser-a",
        loaded: [],
        skipped: [{ itemId, reason: "approval_required" }],
      });
      await setSecretApprovalRules(db, scope, { ...rule, fieldKeys: [] });
      await store.release("browser-a");
    });

    test("connected password manager passkeys: found, leased live, counted back", async () => {
      if (!client) return;
      const db = client.db;
      const { principal, subjectId } = await agentAttempt();
      const scope = { accountId: principal.accountId, workspaceId: principal.workspaceId };
      const context = { kind: "subject" as const, ...scope, subjectId };
      const providerPasskey: ProviderPasskey = {
        // base64url with both URL-safe characters, as providers store it.
        credentialId: "-_-_cHJvdmlkZXI",
        rpId: "example.com",
        userHandle: "dXNlci1oYW5kbGU",
        userName: "alice@example.com",
        userDisplayName: "Alice",
        privateKey: credential.privateKey,
        signCount: 4,
        backupEligibility: true,
        backupState: true,
      };
      const host = createFakeVaultProvider({
        capabilities: { passkeys: true },
        vaults: [
          {
            externalVaultId: "logins",
            name: "Logins",
            items: [
              {
                name: "Example",
                type: "login",
                websites: ["https://example.com"],
                fields: [
                  { name: "username", value: "alice@example.com" },
                  { name: "password", kind: "concealed", value: "Provider-Password-1" },
                ],
                passkeys: [providerPasskey],
              },
              {
                name: "Plain",
                type: "login",
                fields: [{ name: "password", kind: "concealed", value: "Plain-Password-1" }],
              },
            ],
          },
        ],
      });
      const providers = createVaultProviderRegistry({ host: async () => host });
      const vault = await linkProviderVault(db, context, {
        ownerKind: "workspace",
        name: "Logins",
        source: "host",
        providerVaultRef: "logins",
        mode: "read_write",
      });
      const sync = async () =>
        await syncLinkedProviderVault({ db, context, vaultId: vault.id, providers, force: true });
      await sync();
      const passkeyItems = async () =>
        (await listVaultItems(db, context, { vaultId: vault.id, type: "passkey" })).items;

      // The login is found as a passkey, with metadata only: no key material
      // is stored here.
      const [item, ...others] = await passkeyItems();
      expect(others).toHaveLength(0);
      expect(item!.name).toBe("Example");
      expect(item!.type).toBe("login");
      expect(item!.providerPasskeys).toEqual([
        { credentialId: "-_-_cHJvdmlkZXI", rpId: "example.com", userName: "alice@example.com" },
      ]);
      const [stored] = await shared!.admin`
        select row_to_json(i)::text as row from vault_items i where id = ${item!.id}`;
      expect(stored!.row).not.toContain(credential.privateKey);
      const service = createVaultService({ db, encryptionKey: key, providers });
      const search = await service.searchForAgent(principal, { type: "passkey", limit: 20 });
      expect(search.items.map((entry) => [entry.item.name, entry.item.hasPasskey])).toEqual([
        ["Example", true],
      ]);

      const logs: string[] = [];
      const leases: Array<Record<string, unknown>> = [];
      const port = createVaultInteractionSecretsPort({
        db,
        encryptionKey: key,
        providersFor: () => providers,
        log: (event, fields) => {
          logs.push(event);
          if (event === "browser.passkey.leased") leases.push(fields);
        },
      });
      const store = port.passkeys!;
      const leased = await store.lease(principal, "browser-a", 600);
      expect(leased).toEqual([{ ...providerPasskey, itemId: item!.id }]);

      // The browser reports the credential id in padded standard base64.
      const ctx = { connectionId: null, budget: createProviderCallBudget(10) };
      const [external] = (await host.listItems(ctx, "logins")).filter(
        (meta) => meta.name === "Example",
      );
      const providerCount = async () =>
        (await host.readPasskeys!(ctx, "logins", external!.externalItemId))[0]!.signCount;
      const recordedCount = async () =>
        Number((await getVaultItem(db, context, { itemId: item!.id })).passkeySignCount);
      await store.updateSignCount(principal, item!.id, 9, "+/+/cHJvdmlkZXI=");
      expect(await providerCount()).toBe(9);
      expect(await recordedCount()).toBe(9);
      await store.updateSignCount(principal, item!.id, 5, "+/+/cHJvdmlkZXI=");
      expect(await providerCount()).toBe(9);
      expect((await store.lease(principal, "browser-a", 600))[0]!.signCount).toBe(9);

      // A read-only link never writes to the provider; the count recorded here
      // keeps rising so the next sign-in stays valid.
      await shared!.admin`update vaults set mode = 'read_only' where id = ${vault.id}`;
      await store.updateSignCount(principal, item!.id, 12, "+/+/cHJvdmlkZXI=");
      expect(await providerCount()).toBe(9);
      expect(await recordedCount()).toBe(12);
      expect((await store.lease(principal, "browser-a", 600))[0]!.signCount).toBe(12);
      await shared!.admin`update vaults set mode = 'read_write' where id = ${vault.id}`;

      // An unreachable or withholding provider skips its passkeys, logged,
      // without failing the lease.
      const readPasskeys = host.readPasskeys!;
      host.readPasskeys = async () => {
        throw new VaultProviderError("provider_permission_denied", "secrets are hidden");
      };
      expect(await store.lease(principal, "browser-a", 600)).toEqual([]);
      expect(logs).toContain("browser.passkey.provider_read_failed");
      expect(leases.at(-1)).toEqual({
        holder: "browser-a",
        loaded: [],
        skipped: [{ itemId: item!.id, reason: "provider_read_failed" }],
      });
      host.readPasskeys = readPasskeys;

      // An item that needs a person's approval for each use is not loaded.
      const rule = { itemId: item!.id, vaultId: vault.id, subjectId };
      await setSecretApprovalRules(db, scope, { ...rule, item: true, fieldKeys: [] });
      expect(await store.lease(principal, "browser-a", 600)).toEqual([]);
      expect(leases.at(-1)).toEqual({
        holder: "browser-a",
        loaded: [],
        skipped: [{ itemId: item!.id, reason: "approval_required" }],
      });
      // Asking before the login's password is used does not hold back its
      // passkey, which the password manager holds apart from the password.
      await setSecretApprovalRules(db, scope, { ...rule, item: false, fieldKeys: ["password"] });
      expect(await store.lease(principal, "browser-a", 600)).toEqual([
        { ...providerPasskey, signCount: 12, itemId: item!.id },
      ]);
      expect(leases.at(-1)).toEqual({
        holder: "browser-a",
        loaded: [{ itemId: item!.id, rpId: "example.com" }],
        skipped: [],
      });
      await setSecretApprovalRules(db, scope, { ...rule, item: false, fieldKeys: [] });
      expect(await store.lease(principal, "browser-a", 600)).toHaveLength(1);
      await store.release("browser-a");

      // A listing that does not report passkeys keeps them; one that reports
      // none clears them.
      const list = host.listItems.bind(host);
      host.listItems = async (...args) =>
        (await list(...args)).map(({ passkeys: _passkeys, ...meta }) => ({
          ...meta,
          version: `${meta.version}-unreported`,
        }));
      await sync();
      expect((await passkeyItems()).map((row) => row.id)).toEqual([item!.id]);
      host.listItems = async (...args) =>
        (await list(...args)).map((meta) => ({
          ...meta,
          version: `${meta.version}-removed`,
          passkeys: [],
        }));
      await sync();
      expect(await passkeyItems()).toEqual([]);
      expect(await store.lease(principal, "browser-a", 600)).toEqual([]);
    });

    test("a new passkey goes to the vault chosen for new secrets, or stays here and says why", async () => {
      if (!client || !shared) return;
      const {
        db,
        principal,
        context,
        vaults,
        host,
        connected,
        vault,
        logged,
        newStore,
        choose,
        names,
        hostedPasskeys,
      } = await chosenVaultUser();
      const store = newStore();
      let made = 0;
      const register = async (userName: string, from = store) => {
        made += 1;
        const fresh = {
          ...credential,
          rpId: "example.test",
          userName,
          credentialId: `-_${userName}${made}`,
        };
        const { itemId } = await from.saveRegistered(principal, {
          // Browsers report padded standard base64.
          credential: { ...fresh, credentialId: `+/${userName}${made}==` },
          origin: "https://app.example.test",
        });
        const row = await getVaultItem(db, { kind: "principal", principal }, { itemId: itemId! });
        return {
          row,
          credentialId: fresh.credentialId,
          notice: await from.keptHereNotice!(principal, row.id),
        };
      };
      // Nothing is chosen yet.
      const before = await register("before");
      expect(before.row).toMatchObject({ vaultSource: "opengeni", type: "passkey" });
      expect(before.notice).toBeNull();
      await choose();

      // The one login for this site and account takes it, and it loads from there.
      const onLogin = await register("alice");
      expect(onLogin.row).toMatchObject({ vaultId: vault.id, name: "Site", type: "login" });
      expect(onLogin.notice).toBeNull();
      const leased = await store.lease(principal, "browser-a", 600);
      expect(leased.find(({ itemId }) => itemId === onLogin.row.id)).toEqual({
        ...credential,
        rpId: "example.test",
        credentialId: onLogin.credentialId,
        itemId: onLogin.row.id,
        backupEligibility: false,
        backupState: false,
      });
      // Without one, or when it already holds a passkey, a new login does.
      const secondOne = await register("alice");
      expect(secondOne.row).toMatchObject({ vaultId: vault.id, type: "login" });
      expect(secondOne.row.id).not.toBe(onLogin.row.id);
      const newLogin = await register("bob");
      expect(newLogin.row).toMatchObject({
        vaultId: vault.id,
        name: "example.test passkey for bob",
        websites: ["https://app.example.test"],
      });
      const inVault = await names();
      expect(inVault.map(([, passkeys]) => passkeys)).toEqual([1, 1, 1]);
      // Saving the same one again, as after an unknown outcome, makes no second copy.
      const again = await store.saveRegistered(principal, {
        credential: {
          ...credential,
          rpId: "example.test",
          userName: "bob",
          credentialId: newLogin.credentialId,
        },
        origin: "https://app.example.test",
      });
      expect(again.itemId).toBe(newLogin.row.id);
      expect(await names()).toEqual(inVault);
      // Once a copy there has been read back, none is left here.
      expect((await hostedPasskeys()).map(({ id }) => id)).toEqual([before.row.id]);

      // Whatever the vault refuses is kept here, with the reason on the item.
      const keptHere = async (userName: string, reason: string, from = store) => {
        const { row, notice, credentialId } = await register(userName, from);
        const whyHere = `New secrets go to Mine, but it didn't take this passkey: ${reason}.`;
        expect(row).toMatchObject({ vaultSource: "opengeni", type: "passkey" });
        expect(toVaultItem(row, key).passkey).toMatchObject({ rpId: "example.test", whyHere });
        expect(notice).toBe(
          `The passkey just registered for example.test is saved as "${row.name}" in ${row.vaultName}. ${whyHere} It works in this browser as it is. Tell the person where it is; secret_move moves it once that vault can take it.`,
        );
        expect(logged.at(-1)).toEqual({
          event: "browser.passkey.kept_here",
          fields: { rpId: "example.test", whyHere },
        });
        const loaded = await from.lease(principal, "browser-a", 600);
        const mine = loaded.find(({ itemId }) => itemId === row.id);
        expect(mine?.credentialId).toBe(`+/${credentialId.slice(2)}==`);
        expect(await names()).toEqual(inVault);
      };
      const savePasskey = host.savePasskey!;
      for (const [code, message] of [
        ["provider_unavailable", "The server did not answer."],
        ["provider_permission_denied", "You may only read this folder."],
      ] as const) {
        host.savePasskey = async () => {
          throw new VaultProviderError(code, message);
        };
        await keptHere(`carol-${code}`, message.slice(0, -1));
      }
      // A vault that says it was saved, but doesn't have it.
      host.savePasskey = async (_ctx, _vaultId, _input) => {
        const [first] = await host.listItems(
          { connectionId: null, budget: createProviderCallBudget(5) },
          "mine",
        );
        return { externalItemId: first!.externalItemId };
      };
      await keptHere("dave", "Mine accepted the passkey but did not give the same one back");
      host.savePasskey = savePasskey;

      await shared.admin`update vaults set mode = 'read_only' where id = ${vault.id}`;
      await keptHere("erin", "vault is read-only");
      await shared.admin`update vaults set mode = 'read_write' where id = ${vault.id}`;

      const policy = async (value: Parameters<typeof setSessionVaultPolicy>[2]["policy"]) =>
        await setSessionVaultPolicy(db, context, { sessionId: principal.sessionId, policy: value });
      await policy({ mode: "selected", vaultIds: [before.row.vaultId] });
      await keptHere(
        "frank",
        "this chat's own list of vaults leaves it out. The person can add it there, or choose another vault for new secrets",
      );
      await policy({ mode: "all" });

      // A chat without secrets never loads a connected passkey: it would be
      // gone from the browser the moment it was saved there.
      await shared.admin`
        update sessions set agent_config = ${shared.admin.json({
          version: 1,
          from: "none",
          capabilities: { ...allAgentCapabilities(), secrets: false },
          unavailable: [],
          identity: null,
          renderer: "opengeni",
          source: "request",
        })} where id = ${principal.sessionId}`;
      await keptHere("grace", "this chat may not use secrets from password managers", newStore());
      await shared.admin`update sessions set agent_config = null where id = ${principal.sessionId}`;

      // A vault that can't store passkeys at all changes nothing.
      connected.provider = createFakeVaultProvider({ capabilities: { passkeys: true }, vaults });
      const plain = await register("heidi");
      expect(plain.row).toMatchObject({ vaultSource: "opengeni", type: "passkey" });
      expect(plain.notice).toBeNull();
      expect(plain.row.fields.map(({ name }) => name)).not.toContain("whyHere");
    });

    for (const [what, endTurn] of [
      [
        "ends",
        async (sessionId: string) => {
          await shared!.admin`
            update sessions set status = 'idle', active_turn_id = null where id = ${sessionId}`;
        },
      ],
      [
        "is stopped",
        async (sessionId: string, attemptId: string) => {
          const [receipt] = await shared!.admin<{ id: string }[]>`
            insert into session_command_receipts (
              account_id, workspace_id, actor_type, actor_subject_id, action,
              target_session_id, target_turn_id, operation_key, canonical_request_hash
            )
            select account_id, workspace_id, 'human', 'user:test', 'session.queue.steer',
              id, active_turn_id, ${crypto.randomUUID()}, 'stop'
            from sessions where id = ${sessionId}
            returning id`;
          await shared!.admin`
            insert into session_attempt_interruptions (
              account_id, workspace_id, session_id, operation_id, attempt_id, kind, control_revision
            )
            select account_id, workspace_id, id, ${receipt!.id}, ${attemptId}, 'steer', 1
            from sessions where id = ${sessionId}`;
        },
      ],
    ] as const) {
      for (const answer of ["no answer", "a saved passkey"] as const) {
        test(`a new passkey is not lost when the turn ${what} before the chosen vault gives ${answer}`, async () => {
          if (!client || !shared) return;
          const { db, principal, context, host, providers, vault, logged, ...user } =
            await chosenVaultUser();
          await user.choose();
          const savePasskey = host.savePasskey!.bind(host);
          host.savePasskey = async (...args) => {
            // By now it is safe here, whatever becomes of the turn or the API.
            expect(await user.hostedPasskeys()).toHaveLength(1);
            const saved = answer === "no answer" ? null : await savePasskey(...args);
            await endTurn(principal.sessionId, principal.attemptId);
            if (!saved) throw new VaultProviderError("provider_unavailable", "no answer");
            return saved;
          };
          const fresh = { ...credential, rpId: "example.test", credentialId: "LV9hbGljZQ" };
          const { itemId } = await user.newStore().saveRegistered(principal, {
            credential: fresh,
            origin: "https://app.example.test",
          });
          const [here, ...more] = await user.hostedPasskeys();
          expect(more).toEqual([]);
          expect(here!.id).toBe(itemId!);
          expect(logged.at(-1)).toMatchObject({
            event: "browser.passkey.move_unfinished",
            fields: { itemId },
          });
          expect(await user.names()).toEqual([["Site", answer === "no answer" ? 0 : 1]]);

          // Move finishes it, and finds a copy that is already there.
          host.savePasskey = savePasskey;
          const moved = await createVaultService({
            db,
            encryptionKey: key,
            providers,
          }).moveItem(
            {
              grant: user.grant,
              accountAdmin: true,
            },
            context.workspaceId,
            here!.id,
            { targetVaultId: vault.id, mode: "move" },
          );
          expect(moved.vaultId).toBe(vault.id);
          expect(await user.hostedPasskeys()).toEqual([]);
          expect(await user.names()).toEqual([["Site", 1]]);
        });
      }
    }

    test("a save that an API restart cut short is finished, unless the vault refused it", async () => {
      if (!client) return;
      const { principal, host, ...user } = await chosenVaultUser();
      const fresh = { ...credential, rpId: "example.test", credentialId: "LV9hbGljZQ" };
      const input = { credential: fresh, origin: "https://app.example.test" };
      // As the restart left it: saved here, and nothing tried yet.
      const { itemId } = await user.newStore().saveRegistered(principal, input);
      await user.choose();
      const store = user.newStore();
      const finished = await store.finishRegistered!(principal, { ...input, itemId: itemId! });
      expect(finished.itemId).not.toBe(itemId);
      expect(await user.hostedPasskeys()).toEqual([]);
      expect(await user.names()).toEqual([["Site", 1]]);
      // Asked again, it stays where it is.
      expect(
        await store.finishRegistered!(principal, { ...input, itemId: finished.itemId! }),
      ).toEqual(finished);

      let asked = 0;
      host.savePasskey = async () => {
        asked += 1;
        throw new VaultProviderError("provider_unavailable", "no answer");
      };
      const second = {
        ...input,
        credential: { ...fresh, credentialId: "LV9ib2I", userName: "bob" },
      };
      const kept = await store.saveRegistered(principal, second);
      expect(await store.keptHereNotice!(principal, kept.itemId!)).toContain("no answer");
      expect(await store.finishRegistered!(principal, { ...second, itemId: kept.itemId! })).toEqual(
        kept,
      );
      expect(asked).toBe(1);
    });

    test("a second copy here is archived once the vault's copy has the higher count", async () => {
      if (!client) return;
      const { db, principal, context, host, vault, logged, ...user } = await chosenVaultUser();
      await user.choose();
      const store = user.newStore();
      const savePasskey = host.savePasskey!.bind(host);
      // Saved there, but the answer never came: both copies exist.
      host.savePasskey = async (...args) => {
        await savePasskey(...args);
        throw new VaultProviderError("provider_unavailable", "no answer");
      };
      const fresh = { ...credential, rpId: "example.test", credentialId: "+/9hbGljZQ==" };
      const input = { credential: fresh, origin: "https://app.example.test" };
      const { itemId: here } = await store.saveRegistered(principal, input);
      // Another passkey here has nothing to do with it.
      host.savePasskey = async () => {
        throw new VaultProviderError("provider_unavailable", "no answer");
      };
      const { itemId: other } = await store.saveRegistered(principal, {
        credential: { ...fresh, credentialId: "LV9ib2I", userName: "bob" },
        origin: input.origin,
      });
      const hosted = async () => (await user.hostedPasskeys()).map(({ id }) => id).sort();
      expect(await hosted()).toEqual([here!, other!].sort());
      await updatePasskeySignCount(db, context, { itemId: here!, count: 7 });
      const { items } = await listVaultItems(db, context, { vaultId: vault.id });
      const { id: there } = items.find(({ name }) => name === "Site")!;
      const again = async () =>
        await store.finishRegistered!(principal, { ...input, itemId: there });

      const readPasskeys = host.readPasskeys!.bind(host);
      const refusals: Array<NonNullable<typeof host.readPasskeys>> = [
        async () => {
          throw new VaultProviderError("provider_unavailable", "no answer");
        },
        async () => [],
        async (...args) =>
          (await readPasskeys(...args)).map((passkey) => ({ ...passkey, privateKey: "another" })),
      ];
      for (const refusal of refusals) {
        host.readPasskeys = refusal;
        expect(await again()).toEqual({ itemId: there });
        expect(await hosted()).toEqual([here!, other!].sort());
        expect(logged.at(-1)!.event).toBe("browser.passkey.second_copy_kept");
      }
      host.readPasskeys = readPasskeys;

      expect(await again()).toEqual({ itemId: there });
      expect(await hosted()).toEqual([other!]);
      const ctx = { connectionId: null, budget: createProviderCallBudget(10) };
      const [site] = (await host.listItems(ctx, "mine")).filter(({ name }) => name === "Site");
      expect(await readPasskeys(ctx, "mine", site!.externalItemId)).toMatchObject([
        { signCount: 7 },
      ]);
      expect(await again()).toEqual({ itemId: there });
      expect(await hosted()).toEqual([other!]);
    });

    test("a login that asks before each use gets no new passkey, so the browser keeps it", async () => {
      if (!client) return;
      const { db, principal, scope, context, vault, ...user } = await chosenVaultUser();
      await user.choose();
      const { items } = await listVaultItems(db, context, { vaultId: vault.id });
      const [site] = items;
      const rules = {
        itemId: site!.id,
        vaultId: vault.id,
        fieldKeys: [],
        subjectId: context.subjectId,
      };
      await setSecretApprovalRules(db, scope, { ...rules, item: true });
      const store = user.newStore();
      const { itemId } = await store.saveRegistered(principal, {
        credential: { ...credential, rpId: "example.test", credentialId: "LV9hbGljZQ" },
        origin: "https://app.example.test",
      });
      expect(itemId).not.toBe(site!.id);
      expect(await user.names()).toEqual([
        ["Site", 0],
        ["example.test passkey for alice", 1],
      ]);
      const leased = await store.lease(principal, "browser-a", 600);
      expect(leased.map((each) => each.itemId)).toEqual([itemId!]);
    });

    test("one load opens a connected vault's provider once for all its passkeys", async () => {
      if (!client) return;
      const db = client.db;
      const { principal, subjectId } = await agentAttempt();
      const context = {
        kind: "subject" as const,
        accountId: principal.accountId,
        workspaceId: principal.workspaceId,
        subjectId,
      };
      const passkey = (name: string): ProviderPasskey => ({
        credentialId: Buffer.from(name).toString("base64url"),
        rpId: "example.com",
        userHandle: "dXNlci1oYW5kbGU",
        userName: `${name}@example.com`,
        userDisplayName: name,
        privateKey: credential.privateKey,
        signCount: 1,
        backupEligibility: false,
        backupState: false,
      });
      const names = ["alice", "bob"];
      const host = createFakeVaultProvider({
        capabilities: { passkeys: true },
        vaults: [
          {
            externalVaultId: "logins",
            name: "Logins",
            items: names.map((name) => ({
              name,
              type: "login" as const,
              websites: ["https://example.com"],
              fields: [{ name: "username", value: `${name}@example.com` }],
              passkeys: [passkey(name)],
            })),
          },
        ],
      });
      const readPasskeys = host.readPasskeys!.bind(host);
      let reads = 0;
      host.readPasskeys = async (...args) => {
        reads += 1;
        return await readPasskeys(...args);
      };
      let opened = 0;
      let failNextOpen = false;
      const providers = createVaultProviderRegistry({
        host: async () => {
          opened += 1;
          if (failNextOpen) {
            failNextOpen = false;
            throw new VaultProviderError("provider_unavailable", "no answer");
          }
          return host;
        },
      });
      const vault = await linkProviderVault(db, context, {
        ownerKind: "workspace",
        name: "Logins",
        source: "host",
        providerVaultRef: "logins",
        mode: "read_only",
      });
      await syncLinkedProviderVault({ db, context, vaultId: vault.id, providers, force: true });
      const port = createVaultInteractionSecretsPort({
        db,
        encryptionKey: key,
        providersFor: () => providers,
      });
      const load = async () => {
        opened = 0;
        reads = 0;
        const credentials = await port.passkeys!.lease(principal, "browser-once", 600);
        return { users: credentials.map((entry) => entry.userDisplayName).sort(), opened, reads };
      };
      expect(await load()).toEqual({ users: names, opened: 1, reads: 2 });
      // The next load opens the vault and reads both items again.
      expect(await load()).toEqual({ users: names, opened: 1, reads: 2 });
      // A vault that did not open costs one item; the next one tries again.
      failNextOpen = true;
      const partial = await load();
      expect(partial.users).toHaveLength(1);
      expect(partial).toMatchObject({ opened: 2, reads: 1 });
      await port.passkeys!.release("browser-once");
    });

    test("one load reads every passkey it may use, in as few transactions for many as for one", async () => {
      if (!client || !shared) return;
      const db = client.db;
      const { principal, subjectId } = await agentAttempt();
      const scope = { accountId: principal.accountId, workspaceId: principal.workspaceId };
      const context = { kind: "subject" as const, ...scope, subjectId };
      const connectedNames = ["carol", "dave", "erin"];
      const host = createFakeVaultProvider({
        capabilities: { passkeys: true },
        vaults: [
          {
            externalVaultId: "logins",
            name: "Logins",
            items: connectedNames.map((name) => ({
              name,
              type: "login" as const,
              websites: ["https://example.com"],
              fields: [{ name: "username", value: `${name}@example.com` }],
              passkeys: [
                {
                  credentialId: Buffer.from(name).toString("base64url"),
                  rpId: `${name}.example.com`,
                  userHandle: "dXNlci1oYW5kbGU",
                  userName: name,
                  userDisplayName: name,
                  privateKey: `key-of-${name}`,
                  signCount: 1,
                  backupEligibility: false,
                  backupState: false,
                },
              ],
            })),
          },
        ],
      });
      let onOpen = async () => {};
      const providers = createVaultProviderRegistry({
        host: async () => {
          await onOpen();
          return host;
        },
      });
      const logs: Array<[string, Record<string, unknown>]> = [];
      const port = createVaultInteractionSecretsPort({
        db,
        encryptionKey: key,
        providersFor: () => providers,
        log: (event, fields) => logs.push([event, fields]),
      });
      const store = port.passkeys!;
      const lease = async () => {
        const transaction = spyOn(db, "transaction");
        try {
          const credentials = await store.lease(principal, "browser-many", 600);
          return { credentials, transactions: transaction.mock.calls.length };
        } finally {
          transaction.mockRestore();
        }
      };
      const register = async (user: string) => {
        const registered = {
          ...credential,
          credentialId: `id-${user}`,
          userName: user,
          privateKey: `key-of-${user}`,
        };
        return await store.saveRegistered(principal, { credential: registered, origin: null });
      };

      await register("alice");
      const hostedOnce = await lease();
      expect(hostedOnce.credentials.map(({ userName }) => userName)).toEqual(["alice"]);
      const guarded = await register("bob");
      await register("frank");
      const hosted = await lease();
      expect(hosted.credentials.map(({ userName }) => userName).sort()).toEqual([
        "alice",
        "bob",
        "frank",
      ]);
      // Each passkey comes with its own stored values.
      for (const { userName, credentialId, privateKey } of hosted.credentials) {
        expect(credentialId).toBe(`id-${userName}`);
        expect(privateKey).toBe(`key-of-${userName}`);
      }
      expect(hosted.transactions).toBe(hostedOnce.transactions);

      const vault = await linkProviderVault(db, context, {
        ownerKind: "workspace",
        name: "Logins",
        source: "host",
        providerVaultRef: "logins",
        mode: "read_only",
      });
      await syncLinkedProviderVault({ db, context, vaultId: vault.id, providers, force: true });
      const guardedRow = await getVaultItem(db, context, { itemId: guarded.itemId });
      await setSecretApprovalRules(db, scope, {
        itemId: guarded.itemId,
        vaultId: guardedRow.vaultId,
        item: true,
        fieldKeys: [],
        subjectId,
      });
      // One that needs approval from before its first load: nothing reads its
      // stored values, so the chat that made it may still erase it for good.
      const unread = await register("grace");
      const unreadRow = await getVaultItem(db, context, { itemId: unread.itemId });
      await setSecretApprovalRules(db, scope, {
        itemId: unread.itemId,
        vaultId: unreadRow.vaultId,
        item: true,
        fieldKeys: [],
        subjectId,
      });
      await shared.admin`
        insert into vault_item_chat_origins
          (item_id, account_id, vault_id, session_id, created_via, item_generation)
        values (${unread.itemId}, ${principal.accountId}, ${unreadRow.vaultId},
          ${principal.sessionId}, 'secret_save', ${unreadRow.generation})`;
      const secretReads = async () => {
        const [row] = await shared!.admin`
          select count(*)::int as reads from audit_events
          where account_id = ${principal.accountId} and action = 'vault.secret.read'`;
        return row!["reads"] as number;
      };
      const readsBefore = await secretReads();
      const mixed = await lease();
      expect(await secretReads()).toBe(readsBefore);
      const origins = await shared.admin`
        select item_id from vault_item_chat_origins where item_id = ${unread.itemId}`;
      expect(origins).toHaveLength(1);
      // Three connected logins: who the attempt acts for, their vault and their
      // references, each read once, and afterwards which may still be used.
      expect(mixed.transactions).toBe(hosted.transactions + (way === "in one call" ? 1 : 6));
      expect(mixed.credentials.map(({ userName }) => userName).sort()).toEqual([
        "alice",
        "carol",
        "dave",
        "erin",
        "frank",
      ]);
      const { items } = await listVaultItems(db, context, { vaultId: vault.id });
      for (const { id, name } of items) {
        expect(mixed.credentials.find(({ itemId }) => itemId === id)).toMatchObject({
          rpId: `${name}.example.com`,
          privateKey: `key-of-${name}`,
        });
      }
      const { skipped } = logs.at(-1)![1] as { skipped: Array<{ itemId: string }> };
      expect(skipped).toHaveLength(2);
      for (const { itemId } of [guarded, unread])
        expect(skipped).toContainEqual({ itemId, reason: "approval_required" });

      // An item that goes away while the vault opens costs only its own passkey.
      const gone = items.find(({ name }) => name === "dave")!;
      onOpen = async () => {
        await shared!.admin`delete from vault_items where id = ${gone.id}`;
      };
      const without = await lease();
      expect(without.credentials.map(({ userName }) => userName).sort()).toEqual([
        "alice",
        "carol",
        "erin",
        "frank",
      ]);
      const gonesReason = way === "in one call" ? "no_longer_allowed" : "provider_read_failed";
      expect(logs.at(-1)![1]).toMatchObject({
        skipped: expect.arrayContaining([{ itemId: gone.id, reason: gonesReason }]),
      });

      // So does one withdrawn meanwhile, though its value was already read.
      const [alice] = hosted.credentials.filter(({ userName }) => userName === "alice");
      onOpen = async () => {
        await shared!.admin`update vault_items set archived_at = now() where id = ${alice!.itemId}`;
      };
      expect((await lease()).credentials.map(({ userName }) => userName).sort()).toEqual([
        "carol",
        "erin",
        "frank",
      ]);
      expect(logs.at(-1)![1]).toMatchObject({
        skipped: expect.arrayContaining([{ itemId: alice!.itemId, reason: "no_longer_allowed" }]),
      });
      // And one a person must approve from now on, connected or not.
      const erin = items.find(({ name }) => name === "erin")!;
      const frank = hosted.credentials.find(({ userName }) => userName === "frank")!;
      onOpen = async () => {
        for (const itemId of [erin.id, frank.itemId]) {
          const { vaultId } = await getVaultItem(db, context, { itemId });
          const rule = { itemId, vaultId, item: true, fieldKeys: [], subjectId };
          await setSecretApprovalRules(db, scope, rule);
        }
      };
      expect((await lease()).credentials.map(({ userName }) => userName)).toEqual(["carol"]);
      await store.release("browser-many");
    });

    test("whether a chat uses connected passkeys follows its secrets setting, older ones included", async () => {
      if (!client || !shared) return;
      const { principal, withPort, connect } = await browserUser();
      await connect();
      const config = (from: "all" | "none", secrets?: boolean) => {
        const capabilities: Record<string, unknown> = { ...allAgentCapabilities() };
        delete capabilities["secrets"];
        return {
          version: 1,
          from,
          capabilities: { ...capabilities, ...(secrets === undefined ? {} : { secrets }) },
          unavailable: [],
          identity: null,
          renderer: "opengeni",
          source: "request",
        };
      };
      for (const [stored, users] of [
        [null, ["alice", "carol"]],
        // Frozen before secrets became a capability.
        [config("all"), ["alice", "carol"]],
        [config("none"), ["alice"]],
        [config("all", false), ["alice"]],
        [config("none", true), ["alice", "carol"]],
        // Not readable as a configuration at all.
        [{ from: "none" }, ["alice", "carol"]],
      ] as const) {
        await shared.admin`
          update sessions set agent_config = ${stored === null ? null : shared.admin.json(stored)}
          where id = ${principal.sessionId}`;
        // A new port, as one remembers the setting for half a minute.
        const { passkeys } = withPort();
        const leased = await passkeys!.lease(principal, "browser-a", 600);
        expect(leased.map(({ userName }) => userName).sort()).toEqual([...users]);
      }
    });

    test("references in actions resolve through the real resolver, TOTP included", async () => {
      if (!client) return;
      const db = client.db;
      const { principal, subjectId } = await agentAttempt();
      const context = {
        kind: "subject" as const,
        accountId: principal.accountId,
        workspaceId: principal.workspaceId,
        subjectId,
      };
      const vault = await createVault(db, context, { name: "Logins", ownerKind: "workspace" });
      await upsertVaultItem(db, context, {
        vaultId: vault.id,
        name: "Fake TOTP",
        type: "login",
        fields: [
          ["username", "text", "totp-user"],
          ["password", "concealed", "Fake-Login-Totp-Password-2"],
          ["one-time password", "totp", "JBSWY3DPEHPK3PXP"],
        ].map(([name, kind, value]) => ({
          name: name!,
          kind: kind as "text" | "concealed" | "totp",
          valueEncrypted: encryptEnvironmentValue(Buffer.from(key), value!),
          valueSize: Buffer.byteLength(value!),
        })),
      });
      const port = createVaultInteractionSecretsPort({ db, encryptionKey: key });
      const resolver = await port.resolverFor(principal);
      expect(resolver?.enabled).toBe(true);
      const refs = ["{{secret:Fake TOTP/password}}", "{{secret:Fake TOTP/otp}}"].map((raw) =>
        parseSecretReference(raw),
      );
      const resolved = await resolver!.resolve(refs, {
        surface: "browser",
        toolName: "browser_act",
        operationId: crypto.randomUUID(),
      });
      expect(resolved.get(referenceKey(refs[0]!))?.material).toEqual({
        type: "text",
        value: "Fake-Login-Totp-Password-2",
      });
      expect(resolved.get(referenceKey(refs[1]!))?.material.type).toBe("totp");
    });
  },
);

/** Every column of the rows a passkey load reads that its fingerprint leaves
 * out, because it changes nothing a browser gets. A new column is in the
 * fingerprint by itself. */
const LEFT_OUT: Record<string, string[]> = {
  vault_items: ["last_used_at", "username_hint_encrypted"],
  vault_item_fields: [],
  secret_approval_rules: [],
  vaults: [
    "last_synced_at",
    "provider_freshness",
    "rate_limited_until",
    "sync_error_code",
    "sync_error_message",
    "sync_status",
    "updated_at",
  ],
  connections: [
    "claude_usage_snapshot",
    "credential_encrypted",
    "last_error",
    "last_refresh_at",
    "last_used_at",
    "list_pricing",
    "oauth_client",
    "price_basis_azure_deployment",
    "price_basis_model_id",
    "updated_at",
  ],
};

/** Another value of a column's type. */
function changedValue(column: string, type: string): string {
  const name = `"${column}"`;
  switch (type) {
    case "uuid":
      return "gen_random_uuid()";
    case "text":
      return `coalesce(${name}, '') || 'x'`;
    case "boolean":
      return `not coalesce(${name}, false)`;
    case "integer":
    case "bigint":
      return `coalesce(${name}, 0) + 1`;
    case "timestamp with time zone":
      return `coalesce(${name}, now()) + interval '1 day'`;
    case "jsonb":
      return `case jsonb_typeof(${name}) when 'array' then ${name} || '[{"changed":true}]'
        else coalesce(${name}, '{}') || '{"changed":true}' end`;
    case "text[]":
      return `coalesce(${name}, '{}') || 'x'::text`;
    case "uuid[]":
      return `coalesce(${name}, '{}') || gen_random_uuid()`;
    default:
      throw new Error(`say how to change a ${type} (${column})`);
  }
}

describe.skipIf(withoutDatabase)("passkeys loaded again only when something changed", () => {
  beforeAll(() => offerPasskeyLoad(true));

  const older = (tag: string, ms: number) => {
    const [version, readAt, fingerprint] = tag.split(".");
    return `${version}.${Number(readAt) - ms}.${fingerprint}`;
  };

  test("an unchanged set is neither read nor loaded, and says when it was read", async () => {
    if (!client) return;
    const { db, connect, lease } = await browserUser();
    await connect();
    const first = await lease(null);
    expect(first).toMatchObject({ users: ["alice", "carol"], reads: 1 });
    // The tag holds a version, a time and a hash: nothing of a passkey.
    expect(first.tag).toMatch(/^1\.\d{13}\.[0-9a-f]{64}$/u);
    const transaction = spyOn(db, "transaction");
    try {
      expect(await lease(first.tag)).toEqual({ users: null, tag: first.tag, reads: 0 });
      expect(transaction.mock.calls).toHaveLength(1);
      // A load reads the database three times: the rows with their fingerprint,
      // the stored values those rows name by version, and, once the password
      // manager has answered, what may still be used. Whatever else a load comes
      // to read must be in the fingerprint (migration 2217).
      transaction.mockClear();
      expect((await lease(null)).users).toEqual(["alice", "carol"]);
      expect(transaction.mock.calls).toHaveLength(3);
    } finally {
      transaction.mockRestore();
    }
    // Anything that is not a tag of this format loads in full.
    const [, readAt, fingerprint] = first.tag!.split(".");
    for (const other of [
      "",
      "x",
      `0.${readAt}.${fingerprint}`,
      `1.${readAt}`,
      `1.soon.${fingerprint}`,
      `${first.tag}.x`,
      `1.${readAt}.${"0".repeat(64)}`,
    ]) {
      expect((await lease(other)).users).toEqual(["alice", "carol"]);
    }
  });

  test("a connected password manager is read again a minute after it was read", async () => {
    if (!client) return;
    const { connect, lease, provider, store, withPort, principal, hosted } = await browserUser();
    // Hosted passkeys change only here, so they have no age.
    const alone = await lease(null);
    expect((await lease(older(alone.tag!, 24 * 3_600_000))).users).toBeNull();

    const { itemId } = await connect();
    const { tag } = await lease(alone.tag);
    // Nearly a minute old: kept, and no action in between made it younger.
    const nearly = older(tag!, CONNECTED_PASSKEY_MAX_AGE_MS - 20_000);
    expect(await lease(nearly)).toEqual({ users: null, tag: nearly, reads: 0 });
    const due = older(tag!, CONNECTED_PASSKEY_MAX_AGE_MS);
    const again = await lease(due);
    expect(again).toMatchObject({ users: ["alice", "carol"], reads: 1 });
    expect(Number(again.tag!.split(".")[1])).toBeGreaterThanOrEqual(Number(tag!.split(".")[1]));
    // A time still to come is no reason to keep anything.
    expect((await lease(older(tag!, -60_000))).users).toEqual(["alice", "carol"]);

    // A set that lacks a passkey its manager did not give is never kept.
    provider.reachable = false;
    expect(await lease(null)).toMatchObject({ users: ["alice"], tag: null });
    provider.reachable = true;
    // Nor one from a process that reaches no password managers.
    const { passkeys: withoutProviders } = withPort(false);
    const short = await withoutProviders!.leaseUnlessHeld!(principal, "browser-a", 600, null);
    expect(short.credentials?.map(({ userName }) => userName)).toEqual(["alice"]);
    expect(short.tag).toBeNull();

    // A used passkey ends the set in every browser that holds it.
    for (const [used, credentialId] of [
      [itemId, "Y29ubmVjdGVk"],
      [hosted.itemId, credential.credentialId],
    ] as const) {
      const a = (await lease(null, "browser-a")).tag;
      const b = (await lease(null, "browser-b")).tag;
      expect((await lease(a, "browser-a")).users).toBeNull();
      expect((await lease(b, "browser-b")).users).toBeNull();
      await store.updateSignCount(principal, used, 9, credentialId);
      expect((await lease(a, "browser-a")).users).toEqual(["alice", "carol"]);
      expect((await lease(b, "browser-b")).users).toEqual(["alice", "carol"]);
    }
  });

  test("what an attempt may use is worked out at every action", async () => {
    if (!client || !shared) return;
    const user = await browserUser();
    const { db, principal, subjectId, scope, context, lease } = user;
    const { itemId, vaultId } = await user.connect();
    let { tag } = await lease(null);
    const expectLoad = async (users: string[]) => {
      const next = await lease(tag);
      expect(next.users).toEqual(users);
      tag = next.tag;
      expect((await lease(tag)).users).toBeNull();
    };

    // A new rule asks a person before each use, so the passkey goes at once.
    const rule = { itemId, vaultId, subjectId, fieldKeys: [] };
    await setSecretApprovalRules(db, scope, { ...rule, item: true });
    await expectLoad(["alice"]);
    await setSecretApprovalRules(db, scope, { ...rule, item: false });
    await expectLoad(["alice", "carol"]);

    // Secrets switched off in the chat.
    const secrets = async (enabled: boolean) =>
      await shared!.admin`
        update sessions set agent_config = jsonb_set(coalesce(agent_config, '{}'), '{capabilities}',
          ${shared!.admin.json({ secrets: enabled })}) where id = ${principal.sessionId}`;
    await secrets(false);
    await expectLoad(["alice"]);
    await secrets(true);
    await expectLoad(["alice", "carol"]);

    // Archived, and taken back.
    const archive = async (archived: boolean) =>
      await shared!.admin`
        update vault_items set archived_at = ${archived ? new Date() : null}
        where id = ${user.hosted.itemId}`;
    await archive(true);
    await expectLoad(["carol"]);
    await archive(false);
    await expectLoad(["alice", "carol"]);

    // An organization vault that stops working in this workspace.
    const organization = await createVault(db, context, {
      name: "Shared logins",
      ownerKind: "organization",
      allowOrganization: true,
    });
    const moved = await getVaultItem(db, context, { itemId: user.hosted.itemId });
    await shared.admin`
      update vault_items set vault_id = ${organization.id} where id = ${moved.id}`;
    let { generation } = organization;
    const share = async (everywhere: boolean) => {
      const updated = await updateVault(db, context, {
        vaultId: organization.id,
        expectedGeneration: Number(generation),
        availability: {
          allowedWorkspaceIds: everywhere ? null : [],
          allowPersonalWorkspaces: everywhere,
        },
        allowOrganization: true,
      });
      generation = updated.generation;
    };
    await share(true);
    await expectLoad(["alice", "carol"]);
    await share(false);
    await expectLoad(["carol"]);

    // Another attempt of the same person never takes over a set.
    const other = await startAttempt({ ...scope, subjectId });
    expect((await lease(tag, "browser-a", other)).users).toEqual(["carol"]);
  });

  test("a password manager is opened for the person, with its vault's connection and epoch", async () => {
    if (!client || !shared) return;
    const { principal, subjectId, connect, lease, openedFor, provider } = await browserUser();
    const { vaultId } = await connect();
    const [connection] = await shared.admin`
      insert into connections (account_id, workspace_id, provider_domain, kind, status,
        credential_encrypted, authority_scope, origin_workspace_id)
      values (${principal.accountId}, ${principal.workspaceId}, 'example.com', 'api_key',
        'active', 'sealed', 'workspace', ${principal.workspaceId})
      returning id`;
    const connectionId = connection!["id"] as string;
    await shared.admin`
      update vaults set source = 'external', provider_connection_id = ${connectionId},
        provider_cache_epoch = 7
      where id = ${vaultId}`;
    expect(await lease(null)).toMatchObject({ users: ["alice", "carol"], reads: 1 });
    expect(openedFor).toEqual([subjectId]);
    expect(provider.connection).toBe(connectionId);
    expect(provider.context).toMatchObject({ connectionId, cacheEpoch: "7" });
  });

  test("a set that changed while a password manager was read is not marked as held", async () => {
    if (!client || !shared) return;
    const { connect, hosted, lease, provider } = await browserUser();
    await connect();
    provider.meanwhile = async () => {
      await shared!.admin`
        update vault_items set passkey_sign_count = 5 where id = ${hosted.itemId}`;
    };
    expect(await lease(null)).toMatchObject({ users: ["alice", "carol"], tag: null });
    // Nothing changes this time.
    expect((await lease(null)).tag).not.toBeNull();
  });

  test("without the grant or the routine every action loads as before, until it is back", async () => {
    if (!client || !shared) return;
    const { db, principal, connect, lease, store } = await browserUser();
    await connect();
    const now = spyOn(Date, "now");
    const both = ["alice", "carol"];
    const later = (ms: number) =>
      now.mockReturnValue(performance.timeOrigin + performance.now() + ms);
    const routine = "function opengeni_private.load_vault_passkeys_v1";
    const signature = LOAD_VAULT_PASSKEYS.slice(LOAD_VAULT_PASSKEYS.indexOf("("));
    const [open] = await shared.admin`
      select has_function_privilege('public', ${LOAD_VAULT_PASSKEYS}, 'execute') as everyone`;
    expect(open!["everyone"]).toBe(false);
    try {
      let elapsed = 0;
      for (const [withdraw, restore] of [
        [
          `revoke execute on ${routine}${signature} from opengeni_app`,
          `grant execute on ${routine}${signature} to opengeni_app`,
        ],
        [
          `alter ${routine}${signature} rename to load_vault_passkeys_gone`,
          `alter function opengeni_private.load_vault_passkeys_gone${signature}
            rename to load_vault_passkeys_v1`,
        ],
      ] as const) {
        const { tag } = await lease(null);
        expect((await lease(tag)).users).toBeNull();
        await shared.admin.unsafe(withdraw);
        try {
          // The call that finds out loads the old way itself.
          expect(await lease(tag)).toMatchObject({ users: both, tag: null });
          expect(await lease(tag)).toMatchObject({ users: both, tag: null });
        } finally {
          await shared.admin.unsafe(restore);
        }
        // Asked about once a minute, not at every action.
        expect(await lease(tag)).toMatchObject({ users: both, tag: null });
        elapsed += 61_000;
        later(elapsed);
        expect((await lease(null)).tag).not.toBeNull();
      }
    } finally {
      now.mockRestore();
    }

    // A refusal by the vault itself is an answer, not a missing grant.
    const transaction = spyOn(db, "transaction");
    try {
      const refused = store.leaseUnlessHeld!(principal, "browser-a", 0, null);
      expect(await refused.catch((error: unknown) => error)).toMatchObject({
        name: "VaultError",
        code: "vault_permission_denied",
      });
      expect(transaction.mock.calls).toHaveLength(1);
    } finally {
      transaction.mockRestore();
    }
  });

  test("a value that changed after the rows were read is not marked as theirs", async () => {
    if (!client || !shared) return;
    const { db, context, hosted, lease } = await browserUser();
    const row = await getVaultItem(db, context, { itemId: hosted.itemId });
    const transaction = db.transaction.bind(db);
    let transactions = 0;
    const spy = spyOn(db, "transaction").mockImplementation((async (
      ...args: Parameters<typeof transaction>
    ) => {
      const result = await transaction(...args);
      transactions += 1;
      if (transactions === 1) {
        const field = row.fields.find(({ name }) => name === "privateKey")!;
        await shared!.admin`
          insert into vault_field_versions
          select (jsonb_populate_record(first, '{"version": 2}')).*
          from vault_field_versions first where first.field_id = ${field.id} and first.version = 1`;
        await shared!.admin`
          update vault_item_fields set current_version = 2 where id = ${field.id}`;
      }
      return result;
    }) as typeof db.transaction);
    try {
      expect(await lease(null)).toMatchObject({ users: ["alice"], tag: null });
    } finally {
      spy.mockRestore();
    }
    expect((await lease(null)).tag).not.toBeNull();
  });

  test("a lease is written when another browser holds it or half its time is gone", async () => {
    if (!client || !shared) return;
    const { hosted, lease } = await browserUser();
    const written = async () => {
      const [row] = await shared!.admin`
        select holder, xmin::text as writer from vault_passkey_leases
        where item_id = ${hosted.itemId}`;
      return row as { holder: string; writer: string };
    };
    const { tag } = await lease(null, "browser-a");
    const first = await written();
    expect(first.holder).toBe("browser-a");
    await lease(tag, "browser-a");
    expect(await written()).toEqual(first);
    // The set is unchanged, and the lease still moves to who acts last.
    expect((await lease(tag, "browser-b")).users).toBeNull();
    const second = await written();
    expect(second.holder).toBe("browser-b");
    await shared.admin`
      update vault_passkey_leases set expires_at = now() + interval '4 minutes'
      where item_id = ${hosted.itemId}`;
    const aged = await written();
    expect((await lease(tag, "browser-b")).users).toBeNull();
    expect((await written()).writer).not.toBe(aged.writer);
  });

  test("every column of the rows a load reads is in the fingerprint, or listed as left out", async () => {
    if (!client || !shared) return;
    const { db, principal, subjectId, scope, hosted, connect } = await browserUser();
    const { itemId, vaultId } = await connect();
    await setSecretApprovalRules(db, scope, {
      itemId,
      vaultId,
      subjectId,
      item: false,
      fieldKeys: ["password"],
    });
    const ctx = { kind: "principal" as const, principal };
    const input = { holder: "browser-a", ttlSeconds: 600, held: null, connectedMaxAgeMs: 60_000 };
    const loaded = (await loadVaultPasskeys(db, ctx, input))!;
    // What a load takes from the database beside the item itself. An addition
    // here must be in the fingerprint too.
    expect(Object.keys(loaded).sort()).toEqual([
      "fingerprint",
      "itemIds",
      "items",
      "readAtMs",
      "secretsEnabled",
      "subjectId",
    ]);
    expect(Object.keys(loaded.items![0]!).sort()).toEqual([
      "approvalFieldKeys",
      "item",
      "providerCacheEpoch",
      "providerConnectionId",
      "providerItemRef",
      "providerVaultRef",
    ]);

    const undo = new Error("undo");
    const connectionId = crypto.randomUUID();
    const targets: Record<string, string> = {
      vault_items: `id = '${itemId}'`,
      vault_item_fields: `item_id = '${hosted.itemId}' and name = 'userName'`,
      secret_approval_rules: `item_id = '${itemId}'`,
      vaults: `id = '${vaultId}'`,
      connections: `id = '${connectionId}'`,
    };
    const unnoticed: Record<string, string[]> = {};
    await shared.admin
      .begin(async (tx) => {
        // Any value goes: only here, and undone below.
        await tx`set local session_replication_role = replica`;
        await tx`select set_config('opengeni.account_id', ${principal.accountId}, true),
          set_config('opengeni.workspace_id', ${principal.workspaceId}, true)`;
        const checks = await tx`
          select conrelid::regclass::text as owner, quote_ident(conname) as name from pg_constraint
          where contype = 'c' and conrelid::regclass::text = any(${Object.keys(targets)})`;
        for (const { owner, name } of checks)
          await tx.unsafe(`alter table ${owner} drop constraint ${name}`);
        await tx`
          insert into connections (id, account_id, workspace_id, provider_domain, kind, status,
            credential_encrypted, authority_scope, origin_workspace_id)
          values (${connectionId}, ${principal.accountId}, ${principal.workspaceId}, 'example.com',
            'api_key', 'active', 'sealed', 'workspace', ${principal.workspaceId})`;
        await tx`update vaults set provider_connection_id = ${connectionId} where id = ${vaultId}`;
        const fingerprint = async (sql: typeof tx) => {
          const [row] = await sql`select opengeni_private.load_vault_passkeys_v1(
            ${sql.json(principal)}, 'browser-a', 600, null, null, 60000) ->> 'fingerprint' as value`;
          return row!["value"] as string;
        };
        const before = await fingerprint(tx);
        expect(await fingerprint(tx)).toBe(before);
        for (const [table, row] of Object.entries(targets)) {
          const columns = await tx`
            select attname as name, format_type(atttypid, atttypmod) as type from pg_attribute
            where attrelid = ${table}::regclass and attnum > 0 and not attisdropped
              and attgenerated = '' order by attname`;
          expect(columns.length).toBeGreaterThan(4);
          unnoticed[table] = [];
          for (const { name, type } of columns) {
            await tx
              .savepoint(async (step) => {
                const changed = await step.unsafe(
                  `update ${table} set "${name}" = ${changedValue(name, type)} where ${row}`,
                );
                expect(changed.count).toBe(1);
                if ((await fingerprint(step as typeof tx)) === before) unnoticed[table]!.push(name);
                throw undo;
              })
              .catch((error: unknown) => {
                if (error !== undo) throw error;
              });
          }
        }
        // Stored values are never in it, not even encrypted: their version is.
        await tx`update vault_field_versions set value_encrypted = 'other' where field_id in (
          select id from vault_item_fields where item_id = ${hosted.itemId})`;
        expect(await fingerprint(tx)).toBe(before);
        throw undo;
      })
      .catch((error: unknown) => {
        if (error !== undo) throw error;
      });
    expect(unnoticed).toEqual(LEFT_OUT);
  });
});
