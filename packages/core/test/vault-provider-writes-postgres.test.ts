// Agent writes into connected vaults (W5, OP-3): secret_save and secret_delete
// on a read-write host-linked vault go through the provider, then the mirror
// refreshes; a read-only link refuses with vault_read_only.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { parseSecretReference, SecretSaveInput, type SecretPrincipal } from "@opengeni/contracts";
import {
  claimSessionWorkForAttempt,
  createDb,
  createSession,
  createVault,
  ensureManagedAccessForUser,
  getVault,
  getVaultItem,
  initializeSessionStartAtomically,
  linkProviderVault,
  setSessionVaultPolicy,
  type DbClient,
  type VaultDbContext,
} from "@opengeni/db";
import {
  createProviderCallBudget,
  createVaultProviderRegistry,
  sshPublicKeyFromPrivateKey,
  type ProviderWriteItem,
  type VaultProvider,
  VaultProviderError,
} from "@opengeni/vaults";
import { createFakeVaultProvider } from "@opengeni/vaults/testing/fake-provider";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { createSecretResolver, createVaultService, isVaultError } from "../src/domain/vaults";
import { syncLinkedProviderVault } from "../src/domain/vaults/provider-sync";

setDefaultTimeout(180_000);

let shared: SharedTestDatabase | null = null;
let client: DbClient | null = null;

/**
 * Use a value by reference, the way browser typing and tools do. Agents never
 * see connected-vault values (nobody saved them in Opengeni, and agents get no
 * admin visibility), but they can always use them.
 */
async function useValue(
  deps: { db: DbClient["db"]; encryptionKey: Uint8Array },
  principal: SecretPrincipal,
  providers: ReturnType<typeof createVaultProviderRegistry>,
  reference: string,
): Promise<string> {
  const resolver = createSecretResolver(deps, principal, {
    capabilityEnabled: true,
    providersForSubject: () => providers,
  });
  const resolved = await resolver.resolve(
    [parseSecretReference(["{{secret", `${reference}}}`].join(":"))],
    {
      surface: "browser",
      toolName: "browser_act",
    },
  );
  const material = [...resolved.values()][0]!.material as { value: string };
  return material.value;
}

beforeAll(async () => {
  shared = await acquireSharedTestDatabase("vault-provider-writes");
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

describe.skipIf(!process.env.OPENGENI_TEST_PG_URL && process.env.OPENGENI_REQUIRE_REAL_DB !== "1")(
  "connected vault writes for agents",
  () => {
    test("secret_save and secret_delete write through a read-write link", async () => {
      if (!client) return;
      const db = client.db;
      const userId = `vault-provider-writes-${crypto.randomUUID()}`;
      const access = await ensureManagedAccessForUser(db, {
        userId,
        email: `${userId}@example.test`,
        name: "Provider writes",
      });
      const grant = access.workspaceGrants[0]!;
      const subjectId = `user:${userId}`;
      const context: VaultDbContext = {
        kind: "subject",
        accountId: grant.accountId,
        workspaceId: grant.workspaceId,
        subjectId,
      };
      const principal: SecretPrincipal = {
        kind: "human",
        accountId: grant.accountId,
        workspaceId: grant.workspaceId,
        subjectId,
        verifiedHuman: true,
        viaApiKey: false,
      };
      const host = createFakeVaultProvider({
        vaults: [
          { externalVaultId: "host-rw", name: "Host RW" },
          { externalVaultId: "host-ro", name: "Host RO", readOnly: true },
        ],
      });
      const providers = createVaultProviderRegistry({ host: async () => host });
      const service = createVaultService({ db, encryptionKey: null, providers });
      const ctx = { connectionId: null, budget: createProviderCallBudget(20) };

      const rw = await linkProviderVault(db, context, {
        ownerKind: "workspace",
        name: "Host RW",
        source: "host",
        providerVaultRef: "host-rw",
        mode: "read_write",
      });
      const ro = await linkProviderVault(db, context, {
        ownerKind: "workspace",
        name: "Host RO",
        source: "host",
        providerVaultRef: "host-ro",
        mode: "read_only",
      });
      for (const vault of [rw, ro]) {
        await syncLinkedProviderVault({ db, context, vaultId: vault.id, providers, force: true });
      }

      const saved = await service.saveForAgent(
        principal,
        SecretSaveInput.parse({
          item: "Agent login",
          vault: "Host RW",
          username: "agent",
          websites: ["https://agent.example.test"],
          fields: [{ name: "password", generate: { length: 20 } }],
          mode: "create",
        }),
      );
      expect(saved.generatedFields).toEqual(["password"]);
      expect(saved.item).toMatchObject({ name: "Agent login", vaultId: rw.id, username: null });
      const [providerItem] = await host.listItems(ctx, "host-rw");
      expect(providerItem).toMatchObject({
        name: "Agent login",
        websites: ["https://agent.example.test"],
      });
      const [password] = await host.readFields(ctx, "host-rw", providerItem!.externalItemId, [
        providerItem!.fields.find((field) => field.name === "password")!.externalFieldId,
      ]);
      expect(password!.material).toMatchObject({ type: "text" });
      expect((password!.material as { value: string }).value).toHaveLength(20);

      const updated = await service.saveForAgent(
        principal,
        SecretSaveInput.parse({
          item: "Agent login",
          vault: "Host RW",
          fields: [{ name: "note", kind: "text", value: "rotated by the agent" }],
          mode: "update",
        }),
      );
      expect(updated.item.id).toBe(saved.item.id);
      expect((await host.listItems(ctx, "host-rw"))[0]!.fields.map((f) => f.name)).toContain(
        "note",
      );

      try {
        await service.saveForAgent(
          principal,
          SecretSaveInput.parse({
            item: "Nope",
            vault: "Host RO",
            fields: [{ name: "value", value: "x" }],
          }),
        );
        throw new Error("expected vault_read_only");
      } catch (error) {
        expect(isVaultError(error) && error.code).toBe("vault_read_only");
      }
      expect(await host.listItems(ctx, "host-ro")).toEqual([]);

      const archived = await service.deleteForAgent(principal, {
        reference: "Host RW/Agent login",
      });
      expect(archived.archived).toBe(true);
      expect(await host.listItems(ctx, "host-rw")).toEqual([]);
    });

    test("new secrets go to the connected vault a person chose, or are refused", async () => {
      if (!client) return;
      const db = client.db;
      const userId = `vault-new-secrets-${crypto.randomUUID()}`;
      const access = await ensureManagedAccessForUser(db, {
        userId,
        email: `${userId}@example.test`,
        name: "New secrets",
      });
      const grant = access.workspaceGrants[0]!;
      const { accountId, workspaceId } = grant;
      const subjectId = `user:${userId}`;
      const context: VaultDbContext = { kind: "subject", accountId, workspaceId, subjectId };
      const principal: SecretPrincipal = {
        kind: "human",
        accountId,
        workspaceId,
        subjectId,
        verifiedHuman: true,
        viaApiKey: false,
      };
      const actor = { grant, accountAdmin: false };
      const host = createFakeVaultProvider({
        vaults: [
          { externalVaultId: "one", name: "One" },
          { externalVaultId: "two", name: "Two" },
          { externalVaultId: "shared", name: "Team" },
        ],
      });
      let writeFails: VaultProviderError | null = null;
      /** The provider's listings leave the item out for a while. */
      let unlisted = false;
      const providers = createVaultProviderRegistry({
        host: async () =>
          writeFails
            ? {
                ...host,
                writeItem: async () => {
                  throw writeFails;
                },
              }
            : unlisted
              ? {
                  ...host,
                  listItems: async (...input) =>
                    (await host.listItems(...input)).filter((item) => item.name !== "Not listed"),
                }
              : host,
      });
      const service = createVaultService({
        db,
        encryptionKey: new Uint8Array(32).fill(7),
        providers,
      });
      const link = async (name: string, ownerKind: "user" | "workspace") => {
        const vault = await linkProviderVault(db, context, {
          ownerKind,
          name,
          source: "host",
          providerVaultRef: name === "Team" ? "shared" : name.toLowerCase(),
          mode: "read_write",
        });
        await syncLinkedProviderVault({ db, context, vaultId: vault.id, providers, force: true });
        return vault.id;
      };
      const [one, two, team] = [
        await link("One", "user"),
        await link("Two", "user"),
        await link("Team", "workspace"),
      ];
      const choose = async (vaultId: string, takesNewSecrets = true) => {
        const { generation } = await getVault(db, context, { vaultId });
        return await service.update(actor, workspaceId, vaultId, {
          expectedGeneration: generation,
          takesNewSecrets,
        });
      };
      const save = async (item: string, more: Record<string, unknown> = {}) =>
        (
          await service.saveForAgent(
            principal,
            SecretSaveInput.parse({ item, fields: [{ name: "password", value: "p" }], ...more }),
          )
        ).item;
      const refusal = async (work: Promise<unknown>) =>
        await work.then(
          () => null,
          (error) => (isVaultError(error) ? { code: error.code, message: error.message } : error),
        );

      // Without a choice: Private, as before.
      const old = await save("Old login");
      const privateVault = await getVault(db, context, { vaultId: old.vaultId });
      expect(privateVault).toMatchObject({ source: "opengeni", isDefault: true });

      // One choice per person, and the last one counts.
      expect(await choose(one)).toMatchObject({ takesNewSecrets: true });
      await choose(two);
      const listed = await service.list(actor, workspaceId);
      expect(listed.filter((vault) => vault.takesNewSecrets).map((vault) => vault.id)).toEqual([
        two,
      ]);
      expect((await save("New login")).vaultId).toBe(two);
      expect((await save("Same scope", { saveTo: "user" })).vaultId).toBe(two);
      expect((await save("New login", { username: "changed" })).vaultId).toBe(two);
      expect(
        (await host.listItems({ connectionId: null, budget: createProviderCallBudget(5) }, "two"))
          .map((item) => item.name)
          .sort(),
      ).toEqual(["New login", "Same scope"]);

      // What Private has stays there, and other places are untouched by the choice.
      expect((await save("Old login", { username: "changed" })).id).toBe(old.id);
      expect((await save("Named", { vault: "One" })).vaultId).toBe(one);
      const workspaceItem = await save("For all", { saveTo: "workspace" });
      expect([one, two, privateVault.id]).not.toContain(workspaceItem.vaultId);
      expect(
        (
          await save("example.test passkey", {
            type: "passkey",
            fields: [
              { name: "rpId", kind: "text", value: "example.test" },
              { name: "credentialId", kind: "text", value: "AAAA" },
              { name: "privateKey", kind: "concealed", value: "AAAA" },
            ],
          })
        ).vaultId,
      ).toBe(privateVault.id);

      // Unreachable, unavailable here or read-only: refused, and saved nowhere else.
      const text = (reason: string) =>
        `New secrets are saved in Two, which this person chose, and it can't be used now: ${reason}. Nothing was saved. Try again later, or ask the person before saving somewhere else with \`vault\`.`;
      writeFails = new VaultProviderError("provider_unavailable", "The server did not answer.");
      expect(await refusal(save("Lost"))).toEqual({
        code: "provider_unavailable",
        message: text("The server did not answer"),
      });
      // A vault the agent named itself is not the person's choice.
      for (const vault of ["One", "Two"])
        expect(await refusal(save("Lost", { vault }))).toEqual({
          code: "provider_unavailable",
          message: "The server did not answer.",
        });
      // It may have been saved, or was saved but isn't listed: never "Nothing was saved".
      writeFails = new VaultProviderError("provider_outcome_unknown", "No answer.");
      const unknown = await refusal(save("Lost"));
      expect(unknown.code).toBe("provider_outcome_unknown");
      expect(unknown.message).toContain("It may have been applied");
      expect(unknown.message).not.toContain("Nothing was saved");
      writeFails = null;
      unlisted = true;
      const saved = await refusal(save("Not listed"));
      expect(saved.code).toBe("provider_inventory_incomplete");
      expect(saved.message).toContain("Saved Not listed in Two");
      expect(saved.message).not.toContain("Nothing was saved");
      unlisted = false;

      // A chat with its own list of vaults: the choice counts also when the list leaves Private out.
      const session = await createSession(db, {
        accountId,
        workspaceId,
        initialMessage: "save a secret",
        resources: [],
        metadata: {},
        model: "scripted-model",
        reasoningEffort: "medium",
        latencyMode: "standard",
        sandboxBackend: "none",
        createdBy: { kind: "subject", subjectId },
        subjectId,
      });
      await initializeSessionStartAtomically(db, {
        accountId,
        workspaceId,
        sessionId: session.id,
        reasoningEffortFallback: "low",
        createdEventPayload: {},
      });
      const attemptId = crypto.randomUUID();
      const claimed = await claimSessionWorkForAttempt(db, workspaceId, {
        sessionId: session.id,
        workflowId: `session-${session.id}`,
        workflowRunId: crypto.randomUUID(),
        dispatchId: crypto.randomUUID(),
        attemptId,
        trigger: { kind: "next" },
      });
      if (claimed.action !== "claimed") throw new Error(`claim failed: ${claimed.reason}`);
      const inChat = async (item: string, vaultIds: string[]) => {
        await setSessionVaultPolicy(db, context, {
          sessionId: session.id,
          policy: { mode: "selected", vaultIds },
        });
        return await service.saveForAgent(
          {
            kind: "attempt",
            accountId,
            workspaceId,
            sessionId: session.id,
            turnId: claimed.turn.id,
            attemptId,
            executionGeneration: claimed.turn.executionGeneration,
          },
          SecretSaveInput.parse({ item, fields: [{ name: "password", value: "p" }] }),
        );
      };
      expect((await inChat("Only the choice", [two])).item.vaultId).toBe(two);
      const leftOut = {
        code: "secret_save_forbidden",
        message: text(
          "this chat's own list of vaults leaves it out. The person can add it there, or choose another vault for new secrets",
        ),
      };
      expect(await refusal(inChat("Neither", [one]))).toEqual(leftOut);
      expect(await refusal(inChat("Only Private", [privateVault.id]))).toEqual(leftOut);
      const admin = shared!.admin;
      const [other] = await admin<{ id: string }[]>`
        insert into workspaces (account_id, name) values (${accountId}::uuid, 'Elsewhere')
        returning id::text as id`;
      await admin`
        insert into workspace_memberships (account_id, workspace_id, subject_id, role, permissions)
        values (${accountId}::uuid, ${other!.id}::uuid, ${subjectId}, 'member',
          ${JSON.stringify(["sessions:create", "sessions:read", "secrets:use"])}::text::jsonb)`;
      const elsewhere = { ...principal, workspaceId: other!.id };
      const lost = SecretSaveInput.parse({
        item: "Lost",
        fields: [{ name: "password", value: "p" }],
      });
      await admin`update vaults set allowed_workspace_ids = null where id = ${two}::uuid`;
      expect((await service.saveForAgent(elsewhere, lost)).item.vaultId).toBe(two);
      await admin`update vaults set allowed_workspace_ids = '{}' where id = ${two}::uuid`;
      expect(
        await refusal(service.saveForAgent(elsewhere, { ...lost, item: "Lost elsewhere" })),
      ).toEqual({
        code: "secret_save_forbidden",
        message: text(
          "it isn't available in this workspace. The person can add this workspace under Available in… on the vault's page, from a workspace that has it, or choose another vault for new secrets",
        ),
      });
      await admin`update vaults set allowed_workspace_ids = null, mode = 'read_only' where id = ${two}::uuid`;
      expect(await refusal(save("Lost again"))).toEqual({
        code: "secret_save_forbidden",
        message: text("it is read-only"),
      });
      await admin`update vaults set mode = 'read_write' where id = ${two}::uuid`;
      const inPrivate = await service.listItems(actor, workspaceId, privateVault.id, {});
      expect(inPrivate.items.map((item) => item.name).sort()).toEqual([
        "Old login",
        "example.test passkey",
      ]);

      // Only a person's own connected vaults can be chosen.
      expect(await refusal(choose(team))).toMatchObject({ code: "vault_permission_denied" });
      expect(await refusal(choose(privateVault.id))).toMatchObject({
        code: "vault_permission_denied",
      });

      // Ending the choice, or unlinking the vault, goes back to Private.
      await choose(two, false);
      expect((await save("After")).vaultId).toBe(privateVault.id);
      await choose(two);
      await service.remove(actor, workspaceId, two, "Two");
      expect((await save("After unlinking")).vaultId).toBe(privateVault.id);
    });

    test("secret_move and the move route cross into and out of a connected vault", async () => {
      if (!client) return;
      const db = client.db;
      const userId = `vault-provider-move-${crypto.randomUUID()}`;
      const access = await ensureManagedAccessForUser(db, {
        userId,
        email: `${userId}@example.test`,
        name: "Provider moves",
      });
      const grant = access.workspaceGrants[0]!;
      const subjectId = `user:${userId}`;
      const context: VaultDbContext = {
        kind: "subject",
        accountId: grant.accountId,
        workspaceId: grant.workspaceId,
        subjectId,
      };
      const principal: SecretPrincipal = {
        kind: "human",
        accountId: grant.accountId,
        workspaceId: grant.workspaceId,
        subjectId,
        verifiedHuman: true,
        viaApiKey: false,
      };
      const host = createFakeVaultProvider({
        vaults: [
          { externalVaultId: "host-rw", name: "Host RW" },
          { externalVaultId: "host-ro", name: "Host RO", readOnly: true },
        ],
      });
      const providers = createVaultProviderRegistry({ host: async () => host });
      const key = new Uint8Array(32).fill(7);
      const service = createVaultService({ db, encryptionKey: key, providers });
      const ctx = { connectionId: null, budget: createProviderCallBudget(20) };
      const local = await createVault(db, context, { name: "Team", ownerKind: "workspace" });
      const rw = await linkProviderVault(db, context, {
        ownerKind: "workspace",
        name: "Host RW",
        source: "host",
        providerVaultRef: "host-rw",
        mode: "read_write",
      });
      const ro = await linkProviderVault(db, context, {
        ownerKind: "workspace",
        name: "Host RO",
        source: "host",
        providerVaultRef: "host-ro",
        mode: "read_only",
      });
      for (const vault of [rw, ro]) {
        await syncLinkedProviderVault({ db, context, vaultId: vault.id, providers, force: true });
      }

      const saved = await service.saveForAgent(
        principal,
        SecretSaveInput.parse({
          item: "Billing login",
          vault: "Team",
          type: "login",
          username: "ops@example.test",
          fields: [{ name: "password", value: "move-me-correct-horse" }],
          mode: "create",
        }),
      );
      expect(saved.item.vaultId).toBe(local.id);

      // Opengeni -> connected: the value lands in the provider, the source is archived.
      const moved = await service.moveForAgent(principal, {
        reference: "Team/Billing login",
        toVault: "Host RW",
        mode: "move",
      });
      expect(moved.item).toMatchObject({ name: "Billing login", vaultId: rw.id });
      const [providerItem] = await host.listItems(ctx, "host-rw");
      const passwordRef = providerItem!.fields.find((f) => f.name === "password")!;
      const [password] = await host.readFields(ctx, "host-rw", providerItem!.externalItemId, [
        passwordRef.externalFieldId,
      ]);
      expect((password!.material as { value: string }).value).toBe("move-me-correct-horse");
      const original = await getVaultItem(db, context, { itemId: saved.item.id });
      expect(original.archivedAt).not.toBeNull();

      // Browser, run_on and tool-gateway resolvers get providers for the acting subject.
      const seen: Array<string | null> = [];
      const resolver = createSecretResolver({ db, encryptionKey: key }, principal, {
        capabilityEnabled: true,
        providersForSubject: (subject) => {
          seen.push(subject);
          return providers;
        },
      });
      const resolved = await resolver.resolve(
        [parseSecretReference("{{secret:Host RW/Billing login/password}}")],
        { surface: "browser", toolName: "browser_act" },
      );
      expect([...resolved.values()][0]!.material).toEqual({
        type: "text",
        value: "move-me-correct-horse",
      });
      expect(seen).toEqual([subjectId]);

      // Connected -> Opengeni copy keeps the provider item and stores the value locally.
      const copied = await service.moveForAgent(principal, {
        reference: "Host RW/Billing login",
        toVault: "Team",
        mode: "copy",
        newName: "Billing login copy",
      });
      expect(copied.item.vaultId).toBe(local.id);
      expect(await host.listItems(ctx, "host-rw")).toHaveLength(1);
      // The agent couldn't see the connected item, so its copy is use-only.
      await expect(
        service.readForAgent(principal, { reference: "Team/Billing login copy/password" }, [
          "secrets:read",
        ]),
      ).rejects.toMatchObject({
        code: "vault_permission_denied",
        details: expect.objectContaining({ reason: "use_only" }),
      });
      expect(
        await useValue(
          { db, encryptionKey: key },
          principal,
          providers,
          "Team/Billing login copy/password",
        ),
      ).toBe("move-me-correct-horse");

      // A read-only connected vault never receives items, even ones the agent can see.
      await service.saveForAgent(
        principal,
        SecretSaveInput.parse({
          item: "Spare login",
          vault: "Team",
          type: "login",
          fields: [{ name: "password", value: "spare" }],
          mode: "create",
        }),
      );
      await expect(
        service.moveForAgent(principal, {
          reference: "Team/Spare login",
          toVault: "Host RO",
          mode: "move",
        }),
      ).rejects.toMatchObject({ code: "vault_read_only" });
      // A connected item the agent can't see is refused before that.
      await expect(
        service.moveForAgent(principal, {
          reference: "Host RW/Billing login",
          toVault: "Host RO",
          mode: "move",
        }),
      ).rejects.toMatchObject({ code: "vault_permission_denied" });
      expect(await host.listItems(ctx, "host-ro")).toEqual([]);
    });

    test("a connected vault that stores API keys and files gets them; refusals name the operation", async () => {
      if (!client) return;
      const db = client.db;
      const userId = `vault-provider-files-${crypto.randomUUID()}`;
      const access = await ensureManagedAccessForUser(db, {
        userId,
        email: `${userId}@example.test`,
        name: "Provider files",
      });
      const grant = access.workspaceGrants[0]!;
      const actor = { grant, accountAdmin: false };
      const subjectId = `user:${userId}`;
      const context: VaultDbContext = {
        kind: "subject",
        accountId: grant.accountId,
        workspaceId: grant.workspaceId,
        subjectId,
      };
      const principal: SecretPrincipal = {
        kind: "human",
        accountId: grant.accountId,
        workspaceId: grant.workspaceId,
        subjectId,
        verifiedHuman: true,
        viaApiKey: false,
      };
      const operations = {
        createItemTypes: ["login", "api_key", "note", "file"] as const,
        updateItem: true,
        removeField: true,
        archiveItem: true,
        archiveKind: "archive" as const,
        deleteItem: false,
        restoreItem: false,
        readFiles: true,
        writeFiles: true,
        createTotp: true,
        updateTotp: true,
        createVault: false,
        restoreFieldHistory: false,
      };
      const files = createFakeVaultProvider({
        vaults: [{ externalVaultId: "files", name: "Files" }],
        capabilities: {
          operations: { ...operations, createItemTypes: [...operations.createItemTypes] },
        },
        listArchived: true,
      });
      const notes = createFakeVaultProvider({
        vaults: [{ externalVaultId: "notes", name: "Notes" }],
        capabilities: {
          operations: { ...operations, createItemTypes: ["login", "note"], writeFiles: false },
        },
      });
      const providers = createVaultProviderRegistry({
        host: async () => files,
      });
      const notesProviders = createVaultProviderRegistry({ host: async () => notes });
      const key = new Uint8Array(32).fill(9);
      const service = createVaultService({ db, encryptionKey: key, providers });
      const notesService = createVaultService({
        db,
        encryptionKey: key,
        providers: notesProviders,
      });
      const ctx = { connectionId: null, budget: createProviderCallBudget(20) };
      const vault = await linkProviderVault(db, context, {
        ownerKind: "workspace",
        name: "Files",
        source: "host",
        providerVaultRef: "files",
        mode: "read_write",
      });
      await syncLinkedProviderVault({ db, context, vaultId: vault.id, providers, force: true });

      // An API key, as a 1Password export has it: its secret is `credential`.
      const apiKey = await service.saveForAgent(
        principal,
        SecretSaveInput.parse({
          item: "Payments API",
          vault: "Files",
          type: "api_key",
          fields: [{ name: "credential", value: "sk_test_123" }],
          mode: "create",
        }),
      );
      expect(apiKey.item).toMatchObject({ vaultId: vault.id, type: "api_key" });
      // Agents can't see connected-vault values, only use them.
      await expect(
        service.readForAgent(principal, { reference: "Files/Payments API/credential" }, [
          "secrets:read",
        ]),
      ).rejects.toMatchObject({
        code: "vault_permission_denied",
        details: expect.objectContaining({ reason: "use_without_reveal" }),
      });
      const read = async (reference: string) => ({
        value: await useValue({ db, encryptionKey: key }, principal, providers, reference),
      });
      expect((await read("Files/Payments API/credential")).value).toBe("sk_test_123");
      // Another manager names the same secret `password` or `value`; the reference still works.
      expect((await read("Files/Payments API/password")).value).toBe("sk_test_123");
      expect((await read("Files/Payments API/value")).value).toBe("sk_test_123");
      await expect(read("Files/Payments API/token")).rejects.toBeDefined();
      // Two candidates are never guessed between.
      await service.saveForAgent(
        principal,
        SecretSaveInput.parse({
          item: "Two secrets",
          vault: "Files",
          type: "api_key",
          fields: [
            { name: "credential", value: "one" },
            { name: "value", value: "two" },
          ],
          mode: "create",
        }),
      );
      await expect(read("Files/Two secrets/password")).rejects.toBeDefined();
      expect((await read("Files/Two secrets/value")).value).toBe("two");

      // A file item, written through the provider.
      const content = "apiVersion: v1\nkind: Config\n";
      const created = await service.createItem(actor, grant.workspaceId, vault.id, {
        name: "kubeconfig",
        type: "file",
        fields: [
          {
            name: "file",
            kind: "file",
            fileBase64: Buffer.from(content).toString("base64"),
            fileName: "config.yaml",
          },
        ],
      });
      const [providerFile] = (await files.listItems(ctx, "files")).filter(
        (item) => item.name === "kubeconfig",
      );
      expect(providerFile!.fields).toEqual([
        expect.objectContaining({ name: "file", kind: "file" }),
      ]);
      const [bytes] = await files.readFields(ctx, "files", providerFile!.externalItemId, [
        providerFile!.fields[0]!.externalFieldId,
      ]);
      expect(bytes!.material).toEqual({
        type: "bytes",
        value: new Uint8Array(Buffer.from(content)),
      });
      expect(created.fields.map((field) => field.name)).toEqual(["file"]);

      // A file field needs its content.
      await expect(
        service.createItem(actor, grant.workspaceId, vault.id, {
          name: "empty",
          type: "file",
          fields: [{ name: "file", kind: "file", value: "not a file" }],
        }),
      ).rejects.toBeDefined();

      // Archived upstream: still mirrored, marked archived, listed only on request.
      await files.archiveItem(ctx, "files", providerFile!.externalItemId);
      await syncLinkedProviderVault({ db, context, vaultId: vault.id, providers, force: true });
      const active = await service.listItems(actor, grant.workspaceId, vault.id, {});
      expect(active.items.map((item) => item.name).sort()).toEqual(["Payments API", "Two secrets"]);
      const all = await service.listItems(actor, grant.workspaceId, vault.id, {
        includeArchived: true,
      });
      const archived = all.items.find((item) => item.name === "kubeconfig")!;
      expect(archived.archivedAt).not.toBeNull();
      await expect(read("Files/kubeconfig/file")).rejects.toBeDefined();

      // A vault that writes, but not API keys or files, says so instead of claiming read-only.
      const notesVault = await linkProviderVault(db, context, {
        ownerKind: "workspace",
        name: "Notes",
        source: "host",
        providerVaultRef: "notes",
        mode: "read_write",
      });
      await syncLinkedProviderVault({
        db,
        context,
        vaultId: notesVault.id,
        providers: notesProviders,
        force: true,
      });
      await expect(
        notesService.saveForAgent(
          principal,
          SecretSaveInput.parse({
            item: "Key",
            vault: "Notes",
            type: "api_key",
            fields: [{ name: "value", value: "x" }],
            mode: "create",
          }),
        ),
      ).rejects.toMatchObject({
        code: "vault_operation_unsupported",
        details: expect.objectContaining({ operation: "createItem", itemType: "api_key" }),
      });
      await expect(
        notesService.createItem(actor, grant.workspaceId, notesVault.id, {
          name: "Notes file",
          type: "note",
          fields: [{ name: "file", kind: "file", fileBase64: Buffer.from("x").toString("base64") }],
        }),
      ).rejects.toMatchObject({ code: "vault_operation_unsupported" });
      expect(notes.calls.some((call) => call.op === "writeItem")).toBe(false);
    });

    test("cards, identities, SSH keys and categories keep their type in Opengeni and connected vaults", async () => {
      if (!client) return;
      const db = client.db;
      const userId = `vault-provider-types-${crypto.randomUUID()}`;
      const access = await ensureManagedAccessForUser(db, {
        userId,
        email: `${userId}@example.test`,
        name: "Provider types",
      });
      const grant = access.workspaceGrants[0]!;
      const subjectId = `user:${userId}`;
      const context: VaultDbContext = {
        kind: "subject",
        accountId: grant.accountId,
        workspaceId: grant.workspaceId,
        subjectId,
      };
      const principal: SecretPrincipal = {
        kind: "human",
        accountId: grant.accountId,
        workspaceId: grant.workspaceId,
        subjectId,
        verifiedHuman: true,
        viaApiKey: false,
      };
      const host = createFakeVaultProvider({
        vaults: [{ externalVaultId: "typed", name: "Typed" }],
        capabilities: {
          operations: {
            createItemTypes: ["login", "api_key", "note", "file", "card", "identity", "ssh_key"],
            updateItem: true,
            removeField: true,
            archiveItem: true,
            archiveKind: "archive",
            deleteItem: false,
            restoreItem: false,
            readFiles: true,
            writeFiles: true,
            createTotp: true,
            updateTotp: true,
            createVault: false,
            restoreFieldHistory: false,
          },
        },
      });
      const providers = createVaultProviderRegistry({ host: async () => host });
      const key = new Uint8Array(32).fill(5);
      const service = createVaultService({ db, encryptionKey: key, providers });
      const ctx = { connectionId: null, budget: createProviderCallBudget(30) };
      await createVault(db, context, { name: "Team", ownerKind: "workspace" });
      const typed = await linkProviderVault(db, context, {
        ownerKind: "workspace",
        name: "Typed",
        source: "host",
        providerVaultRef: "typed",
        mode: "read_write",
      });
      await syncLinkedProviderVault({ db, context, vaultId: typed.id, providers, force: true });
      const save = (input: Record<string, unknown>) =>
        service.saveForAgent(principal, SecretSaveInput.parse({ mode: "create", ...input }));
      const read = (reference: string) =>
        useValue({ db, encryptionKey: key }, principal, providers, reference);

      // A card in an Opengeni vault: other managers' field names land in the standard slots.
      const card = await save({
        item: "Company card",
        vault: "Team",
        type: "card",
        fields: [
          { name: "cardholder name", kind: "text", value: "Example Corp" },
          { name: "number", value: "4111111111111111" },
          { name: "cvv", value: "123" },
        ],
      });
      expect(card.item.type).toBe("card");
      expect(await read("Team/Company card/security code")).toBe("123");
      // A reference written for another manager's name still resolves.
      expect(await read("Team/Company card/verification number")).toBe("123");

      // A generated SSH key pair: the public key and fingerprint are derived.
      const ssh = await save({
        item: "Deploy key",
        vault: "Team",
        type: "ssh_key",
        fields: [{ name: "private key", generateKey: {} }],
      });
      expect(ssh.item.type).toBe("ssh_key");
      expect(ssh.generatedFields).toContain("private key");
      const privateKey = await read("Team/Deploy key/private key");
      expect(privateKey).toContain("BEGIN OPENSSH PRIVATE KEY");
      const derived = sshPublicKeyFromPrivateKey(privateKey)!;
      expect(await read("Team/Deploy key/public key")).toBe(derived.publicKey);
      expect(await read("Team/Deploy key/fingerprint")).toBe(derived.fingerprint);

      // A category rides along with the type.
      const warehouse = await save({
        item: "Warehouse",
        vault: "Team",
        type: "api_key",
        category: "database",
        fields: [
          { name: "hostname", kind: "text", value: "db.example.test" },
          { name: "password", value: "warehouse-secret" },
        ],
      });
      expect(warehouse.item).toMatchObject({ type: "api_key", category: "database" });

      // Moving to a connected vault keeps every type, category and value.
      for (const name of ["Company card", "Deploy key", "Warehouse"]) {
        await service.moveForAgent(principal, {
          reference: `Team/${name}`,
          toVault: "Typed",
          mode: "move",
        });
      }
      const remote = await host.listItems(ctx, "typed");
      const kinds = Object.fromEntries(
        remote.map((item) => [item.name, [item.type, item.category ?? null]]),
      );
      expect(kinds).toEqual({
        "Company card": ["card", null],
        "Deploy key": ["ssh_key", null],
        Warehouse: ["api_key", "database"],
      });
      expect(await read("Typed/Deploy key/private key")).toBe(privateKey);
      // Moved into a password manager, the agent can still use it but not see it.
      await expect(
        service.readForAgent(principal, { reference: "Typed/Deploy key/private key" }, [
          "secrets:read",
        ]),
      ).rejects.toMatchObject({ code: "vault_permission_denied" });
      expect(await read("Typed/Company card/security code")).toBe("123");
      expect(await read("Typed/Warehouse/password")).toBe("warehouse-secret");

      // An identity with a category, created straight in the connected vault.
      const person = await save({
        item: "Personal details",
        vault: "Typed",
        type: "identity",
        category: "person",
        fields: [
          { name: "first name", kind: "text", value: "Alex" },
          { name: "zip", kind: "text", value: "0150" },
        ],
      });
      expect(person.item).toMatchObject({ type: "identity", category: "person" });
      expect(await read("Typed/Personal details/postal code")).toBe("0150");

      // And back: a copy into the Opengeni vault keeps the type and category.
      const back = await service.moveForAgent(principal, {
        reference: "Typed/Warehouse",
        toVault: "Team",
        mode: "copy",
        newName: "Warehouse copy",
      });
      expect(back.item).toMatchObject({ type: "api_key", category: "database" });
      expect(await read("Team/Warehouse copy/password")).toBe("warehouse-secret");
    });

    test("an update by field id renames the provider's field only when the caller changes the name", async () => {
      if (!client || !shared) return;
      const db = client.db;
      const userId = `vault-provider-rename-${crypto.randomUUID()}`;
      const access = await ensureManagedAccessForUser(db, {
        userId,
        email: `${userId}@example.test`,
        name: "Provider renames",
      });
      const grant = access.workspaceGrants[0]!;
      const context: VaultDbContext = {
        kind: "subject",
        accountId: grant.accountId,
        workspaceId: grant.workspaceId,
        subjectId: `user:${userId}`,
      };
      const field = (externalFieldId: string, name: string) => ({
        externalFieldId,
        name,
        value: `value-of-${externalFieldId}`,
      });
      const host = createFakeVaultProvider({
        vaults: [
          {
            externalVaultId: "host-rw",
            name: "Host RW",
            items: [
              {
                name: "Door",
                fields: [field("k", "Key (1)"), field("a", "pin"), field("b", "pin")],
              },
            ],
          },
        ],
      });
      const providers = createVaultProviderRegistry({ host: async () => host });
      const service = createVaultService({ db, encryptionKey: null, providers });
      const vault = await linkProviderVault(db, context, {
        ownerKind: "workspace",
        name: "Host RW",
        source: "host",
        providerVaultRef: "host-rw",
        mode: "read_write",
      });
      await syncLinkedProviderVault({ db, context, vaultId: vault.id, providers, force: true });

      const actor = { grant, viaApiKey: false } as Parameters<typeof service.updateItem>[0];
      const [item] = await shared.admin<{ id: string }[]>`
        select id from vault_items where vault_id = ${vault.id}`;
      const stored = async () =>
        Object.fromEntries(
          (
            await shared!.admin<{ id: string; ref: string; name: string }[]>`
              select id, provider_field_ref as ref, name from vault_item_fields
              where item_id = ${item!.id}`
          ).map((row) => [row.ref, row]),
        );
      const listed = async () => {
        const ctx = { connectionId: null, budget: createProviderCallBudget(20) };
        const [door] = await host.listItems(ctx, "host-rw");
        return Object.fromEntries(door!.fields.map((f) => [f.externalFieldId, f.name]));
      };
      const update = async (ref: string, name: string) => {
        const [row] = await shared!.admin<{ generation: string }[]>`
          select generation from vault_items where id = ${item!.id}`;
        await service.updateItem(actor, grant.workspaceId, item!.id, {
          expectedGeneration: Number(row!.generation),
          fields: [{ fieldId: (await stored())[ref]!.id, name, value: "changed" }],
        });
      };

      // The stored name differs from the listed one only by its duplicate number: no rename.
      expect((await stored()).b!.name).toBe("pin (2)");
      await update("b", "pin (2)");
      expect(await listed()).toEqual({ k: "Key (1)", a: "pin", b: "pin" });
      // The caller changes only the title's own number: the provider is told it is a rename.
      await update("k", "Key (2)");
      expect(await listed()).toEqual({ k: "Key (2)", a: "pin", b: "pin" });
      expect((await stored()).k!.name).toBe("Key (2)");
      // A change of case only is a rename too, and shows here.
      await update("a", "PIN");
      expect(await listed()).toEqual({ k: "Key (2)", a: "PIN", b: "pin" });
      expect((await stored()).a!.name).toBe("PIN");
    });

    test("a save says what a connected vault can't keep, and tells the provider what stayed", async () => {
      if (!client || !shared) return;
      const db = client.db;
      const userId = `vault-provider-kept-${crypto.randomUUID()}`;
      const access = await ensureManagedAccessForUser(db, {
        userId,
        email: `${userId}@example.test`,
        name: "Provider kept",
      });
      const grant = access.workspaceGrants[0]!;
      const context: VaultDbContext = {
        kind: "subject",
        accountId: grant.accountId,
        workspaceId: grant.workspaceId,
        subjectId: `user:${userId}`,
      };
      const fake = createFakeVaultProvider({
        vaults: [
          {
            externalVaultId: "host-rw",
            name: "Host RW",
            items: [
              {
                name: "Twins",
                fields: ["first", "second"].map((value) => ({
                  externalFieldId: value,
                  name: "pin",
                  value,
                })),
              },
            ],
          },
        ],
      });
      const written: ProviderWriteItem[] = [];
      let reordered = false;
      const host: VaultProvider = {
        ...fake,
        listItems: async (ctx, vaultRef) => {
          const items = await fake.listItems(ctx, vaultRef);
          if (!reordered) return items;
          return items.map((item) => ({ ...item, fields: [...item.fields].reverse() }));
        },
        writeItem: async (ctx, vaultRef, item) => {
          written.push(item);
          return await fake.writeItem(ctx, vaultRef, item);
        },
      };
      const providers = createVaultProviderRegistry({ host: async () => host });
      const service = createVaultService({ db, encryptionKey: null, providers });
      const vault = await linkProviderVault(db, context, {
        ownerKind: "workspace",
        name: "Host RW",
        source: "host",
        providerVaultRef: "host-rw",
        mode: "read_write",
      });
      await syncLinkedProviderVault({ db, context, vaultId: vault.id, providers, force: true });
      const actor = { grant, viaApiKey: false } as Parameters<typeof service.updateItem>[0];
      const refusal = async (work: Promise<unknown>) => {
        const error = await work.then(
          () => null,
          (thrown: unknown) => thrown,
        );
        if (!isVaultError(error)) throw new Error("the save was not refused");
        return [error.code, error.details?.operation];
      };
      const login = {
        type: "login" as const,
        name: "Site",
        websites: ["https://site.example.test"],
        fields: [
          { name: "username", value: "u" },
          { name: "password", value: "p" },
          { name: "pin", value: "1" },
        ],
      };
      const expiresAt = "2031-01-01T00:00:00.000Z";
      const create = (extra: object) =>
        service.createItem(actor, grant.workspaceId, vault.id, { ...login, ...extra });
      const expiry = ["vault_operation_unsupported", "expiresAt"];
      const primary = ["vault_operation_unsupported", "primaryFieldName"];
      expect(await refusal(create({ expiresAt }))).toEqual(expiry);
      expect(await refusal(create({ primaryFieldName: "pin" }))).toEqual(primary);
      expect(written).toEqual([]);

      // What the vault does anyway is no reason to refuse.
      const item = await create({ expiresAt: null, primaryFieldName: "Password" });
      expect(item.primaryFieldId).toBe(item.fields.find(({ name }) => name === "password")!.id);
      expect(written.splice(0)[0]).not.toHaveProperty("unchanged");
      let expectedGeneration = item.generation;
      const update = async (change: object) => {
        const saved = await service.updateItem(actor, grant.workspaceId, item.id, {
          expectedGeneration,
          ...change,
        });
        expectedGeneration = saved.generation;
        return saved;
      };
      expect(await refusal(update({ expiresAt }))).toEqual(expiry);
      expect(await refusal(update({ primaryFieldName: "pin" }))).toEqual(primary);
      expect(await refusal(update({ primaryFieldName: "missing" }))).toEqual(primary);
      expect(written).toEqual([]);
      await update({ expiresAt: null, primaryFieldName: "password", websites: login.websites });
      expect(written.splice(0)[0]!.unchanged).toEqual({ name: true, websites: true });
      await update({ name: "Site two", websites: [] });
      expect(written.splice(0)[0]!.unchanged).toEqual({});
      // The primary is judged as the save leaves the item.
      const password = item.fields.find(({ name }) => name === "password")!;
      const removal = { fields: [{ fieldId: password.id, name: "password", remove: true }] };
      expect(await refusal(update({ ...removal, primaryFieldName: "password" }))).toEqual(primary);
      const left = await update({ ...removal, primaryFieldName: "pin" });
      expect(left.primaryFieldId).toBe(left.fields.find(({ name }) => name === "pin")!.id);

      // Several changes to one field reach the provider as the last one.
      written.length = 0;
      const fieldId = left.fields.find(({ name }) => name === "pin")!.id;
      // The first change's kind still holds: a text field is no pick beside a concealed one.
      const retyped = [
        { fieldId, name: "pin", kind: "text", value: "2" },
        { fieldId, name: "pin", value: "3" },
        { name: "code", kind: "concealed", value: "4" },
      ];
      expect(await refusal(update({ fields: retyped, primaryFieldName: "pin" }))).toEqual(primary);
      expect(written).toEqual([]);
      const sent = async (...fields: object[]) => {
        await update({ fields: fields.map((field) => ({ fieldId, ...field })) });
        return written.splice(0)[0]!.fields.map(({ externalFieldId: _, ...field }) => field);
      };
      expect(await sent({ name: "x", value: "2" }, { name: "pin", value: "3" })).toEqual([
        { name: "pin", kind: "concealed", value: "3" },
      ]);
      expect(
        await sent({ name: "pin", kind: "text", value: "4" }, { name: "pin", value: "5" }),
      ).toEqual([{ name: "pin", kind: "text", value: "5" }]);
      expect(await sent({ name: "x", value: "6" }, { name: "y", value: "7" })).toEqual([
        { name: "y", renamed: true, kind: "text", value: "7" },
      ]);
      const now = await service.getItem(actor, grant.workspaceId, item.id);
      const { name } = now.fields.find((field) => field.id === fieldId)!;
      expect(await sent({ name: "x", value: "8" }, { name, remove: true })).toEqual([
        { name, kind: "text", remove: true },
      ]);

      // The primary field stays its own when same-named fields are reordered.
      const [{ id: twinsId }] = await shared.admin<[{ id: string }]>`
        select id from vault_items where vault_id = ${vault.id} and name = 'Twins'`;
      reordered = true;
      await syncLinkedProviderVault({ db, context, vaultId: vault.id, providers, force: true });
      const twins = await service.getItem(actor, grant.workspaceId, twinsId);
      expect(twins.fields.map((field) => field.name)).toEqual(["pin (2)", "pin"]);
      expect(twins.primaryFieldId).toBe(twins.fields[1]!.id);
      const twin = (primaryFieldName: string, fields: object[] = []) =>
        service.updateItem(actor, grant.workspaceId, twinsId, {
          expectedGeneration: twins.generation,
          fields: fields as never,
          primaryFieldName,
        });
      expect(await refusal(twin("pin (2)"))).toEqual(primary);
      const gone = { fieldId: twins.fields[1]!.id, name: "pin", remove: true };
      expect(await refusal(twin("pin", [gone]))).toEqual(primary);
      const added = { name: "password", kind: "concealed", value: "p" };
      expect(await refusal(twin("pin", [added]))).toEqual(primary);
      await twin("pin");
    });

    test("a connected item's primary field is the asked one, or the save says it is not", async () => {
      if (!client || !shared) return;
      const db = client.db;
      const userId = `vault-provider-primary-${crypto.randomUUID()}`;
      const access = await ensureManagedAccessForUser(db, {
        userId,
        email: `${userId}@example.test`,
        name: "Provider primary",
      });
      const grant = access.workspaceGrants[0]!;
      const context: VaultDbContext = {
        kind: "subject",
        accountId: grant.accountId,
        workspaceId: grant.workspaceId,
        subjectId: `user:${userId}`,
      };
      const fake = createFakeVaultProvider({
        vaults: [{ externalVaultId: "host-rw", name: "Host RW", items: [] }],
      });
      let writes = 0;
      const host: VaultProvider = {
        ...fake,
        writeItem: async (ctx, vaultRef, item) => {
          writes += 1;
          return await fake.writeItem(ctx, vaultRef, item);
        },
      };
      const providers = createVaultProviderRegistry({ host: async () => host });
      const service = createVaultService({ db, encryptionKey: null, providers });
      const vault = await linkProviderVault(db, context, {
        ownerKind: "workspace",
        name: "Host RW",
        source: "host",
        providerVaultRef: "host-rw",
        mode: "read_write",
      });
      await syncLinkedProviderVault({ db, context, vaultId: vault.id, providers, force: true });
      const actor = { grant, viaApiKey: false } as Parameters<typeof service.updateItem>[0];
      type Item = Awaited<ReturnType<typeof service.createItem>>;
      type Field = { name: string; kind: "text" | "concealed"; value: string };
      const text = (name: string): Field => ({ name, kind: "text", value: "v" });
      const concealed = (name: string): Field => ({ name, kind: "concealed", value: "v" });
      let count = 0;
      const create = (
        fields: Field[],
        primaryFieldName?: string,
        type: "login" | "note" = "login",
      ) =>
        service.createItem(actor, grant.workspaceId, vault.id, {
          type,
          name: `Item ${(count += 1)}`,
          fields,
          ...(primaryFieldName ? { primaryFieldName } : {}),
        });
      const update = (item: Item, change: object) =>
        service.updateItem(actor, grant.workspaceId, item.id, {
          expectedGeneration: item.generation,
          ...change,
        });
      const primaryOf = (item: Item) =>
        item.fields.find(({ id }) => id === item.primaryFieldId)?.name;
      const change = (item: Item, name: string, to: object) => ({
        fieldId: item.fields.find((field) => field.name === name)!.id,
        name,
        ...to,
      });
      const failure = async (work: Promise<unknown>) => {
        const error = await work.then(
          () => null,
          (thrown: unknown) => thrown,
        );
        if (!isVaultError(error)) throw new Error("the save did not fail");
        return [error.code, error.details?.operation, error.details?.saved];
      };
      const refused = ["vault_operation_unsupported", "primaryFieldName", undefined];

      // Without a field to pick by name or kind, the first one is the primary.
      expect(primaryOf(await create([text("username")], "username", "note"))).toBe("username");
      expect(await failure(create([text("a"), text("b")], "b", "note"))).toEqual(refused);
      const token = await create([text("token"), concealed("pin")], "pin");
      const left = await update(token, {
        fields: [change(token, "pin", { remove: true })],
        primaryFieldName: "token",
      });
      expect(primaryOf(left)).toBe("token");

      // The primary stays through a new kind or name while no better pick appears.
      const single = await create([concealed("pin")]);
      const retyped = { fields: [change(single, "pin", { kind: "text", value: "2" })] };
      expect(primaryOf(await update(single, { ...retyped, primaryFieldName: "pin" }))).toBe("pin");
      const pair = async () => {
        const pin = await create([concealed("pin")], "pin");
        const both = await update(pin, { fields: [text("note 1"), concealed("code")] });
        expect(primaryOf(both)).toBe("pin");
        return both;
      };
      const stays = await pair();
      const rename = (item: Item) =>
        change(item, "pin", { name: "secret", value: "2" }) as { name: string };
      const before = writes;
      expect(
        await failure(update(stays, { fields: [rename(stays)], primaryFieldName: "code" })),
      ).toEqual(refused);
      expect(
        await failure(
          update(stays, {
            fields: [change(stays, "pin", { kind: "text", value: "2" })],
            primaryFieldName: "pin",
          }),
        ),
      ).toEqual(refused);
      expect(writes).toBe(before);
      const renamed = await update(stays, {
        fields: [rename(stays)],
        primaryFieldName: "secret",
      });
      expect(primaryOf(renamed)).toBe("secret");

      // Whether a renamed field stays the primary is up to the provider's ids:
      // the save goes through, and says when the choice did not.
      const later = await create([text("code"), concealed("pin")], "pin");
      const behind = await update(later, {
        fields: [change(later, "code", { kind: "concealed", value: "3" })],
        primaryFieldName: "pin",
      });
      const open = { fields: [rename(behind)], primaryFieldName: "code" };
      expect(await failure(update(behind, open))).toEqual([
        "provider_outcome_unknown",
        "primaryFieldName",
        true,
      ]);
      const saved = await service.getItem(actor, grant.workspaceId, behind.id);
      expect(saved.fields.map(({ name }) => name)).toEqual(["code", "secret"]);
      expect(primaryOf(saved)).toBe("secret");
    });
  },
);
