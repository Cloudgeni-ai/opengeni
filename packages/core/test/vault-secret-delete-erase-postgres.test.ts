// secret_delete against PostgreSQL (migration 2060): the chat that created an
// item through a secret question or secret_save erases it for good, while
// nothing else has moved, edited or used it. Every other item is archived,
// so a person can still restore it.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import {
  parseSecretReference,
  SecretSaveInput,
  type HumanInputQuestion,
  type SecretPrincipal,
} from "@opengeni/contracts";
import {
  applyPreparedSecretAnswersInTransaction,
  claimSessionWorkForAttempt,
  createDb,
  createSession,
  createVault,
  deleteVaultItemPermanently,
  encryptEnvironmentValue,
  ensureManagedAccessForUser,
  initializeSessionStartAtomically,
  upsertVaultItem,
  type DbClient,
  type VaultDbContext,
} from "@opengeni/db";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { createSecretResolver, createVaultService } from "../src/domain/vaults";

setDefaultTimeout(180_000);

const key = new Uint8Array(32).fill(23);
let shared: SharedTestDatabase | null = null;
let client: DbClient | null = null;

beforeAll(async () => {
  shared = await acquireSharedTestDatabase("vault-secret-delete-erase");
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

// Built at runtime so tooling never treats them as live references.
const ref = (path: string) => parseSecretReference(["{{secret", `${path}}}`].join(":"));
const encrypted = (value: string) => ({
  valueEncrypted: encryptEnvironmentValue(key, value),
  valueSize: Buffer.byteLength(value),
});

const QUESTION: HumanInputQuestion = {
  id: "acme_password",
  kind: "secret",
  prompt: "Enter the password for Acme.",
  options: [],
  required: true,
  allowOther: false,
  secret: {
    item: "Acme",
    field: "password",
    fieldKind: "concealed",
    itemType: "login",
    saveTo: "user",
    allowGenerate: false,
    autocomplete: "current-password",
  },
};

async function world() {
  const db = client!.db;
  const userId = `vault-erase-${crypto.randomUUID()}`;
  const access = await ensureManagedAccessForUser(db, {
    userId,
    email: `${userId}@example.test`,
    name: "Saver",
  });
  const grant = access.workspaceGrants[0]!;
  const subjectId = `user:${userId}`;
  const scope = { accountId: grant.accountId, workspaceId: grant.workspaceId };
  const person: VaultDbContext = { kind: "subject", ...scope, subjectId };
  const service = createVaultService({ db, encryptionKey: key });

  /** A new chat for this person with a claimed agent attempt. */
  async function chat() {
    const session = await createSession(db, {
      ...scope,
      initialMessage: "connect Acme",
      resources: [],
      metadata: {},
      model: "scripted-model",
      reasoningEffort: "medium",
      latencyMode: "standard",
      sandboxBackend: "none",
      createdBy: { kind: "subject" as const, subjectId },
      subjectId,
    });
    const started = await initializeSessionStartAtomically(db, {
      ...scope,
      sessionId: session.id,
      reasoningEffortFallback: "low",
      createdEventPayload: {},
    });
    if (!started.turn) throw new Error("initial turn was not created");
    const attemptId = crypto.randomUUID();
    const claimed = await claimSessionWorkForAttempt(db, scope.workspaceId, {
      sessionId: session.id,
      workflowId: `session-${session.id}`,
      workflowRunId: crypto.randomUUID(),
      dispatchId: crypto.randomUUID(),
      attemptId,
      trigger: { kind: "next" },
    });
    if (claimed.action !== "claimed") throw new Error(`claim failed: ${claimed.reason}`);
    const principal: SecretPrincipal = {
      kind: "attempt",
      ...scope,
      sessionId: session.id,
      turnId: claimed.turn.id,
      attemptId,
      executionGeneration: claimed.turn.executionGeneration,
    };

    /** The person answers this chat's secret question; returns the reference path. */
    async function answerQuestion(value: string, item = "Acme"): Promise<string> {
      const question = { ...QUESTION, secret: { ...QUESTION.secret!, item } };
      const saved = await db.transaction((tx) =>
        applyPreparedSecretAnswersInTransaction(tx as unknown as typeof db, person, {
          sessionId: session.id,
          turnId: claimed.turn.id,
          questions: [question],
          answers: [
            {
              questionId: question.id,
              saveTo: "user",
              value: encrypted(value),
              generated: false,
            },
          ],
        }),
      );
      const answer = saved.get(question.id)!;
      return `${answer.vaultName}/${answer.itemName}`;
    }

    async function save(item: string, value: string): Promise<string> {
      const saved = await service.saveForAgent(
        principal,
        SecretSaveInput.parse({ item, fields: [{ name: "password", value }] }),
      );
      // The password field's reference, minus its braces, prefix and field.
      const raw = saved.references.byField.password!;
      return raw.slice(raw.indexOf(":") + 1, -"/password}}".length);
    }

    async function use(path: string): Promise<string> {
      const resolved = await createSecretResolver({ db, encryptionKey: key }, principal, {
        capabilityEnabled: true,
      }).resolve([ref(`${path}/password`)], { surface: "shell", toolName: "exec_command" });
      const material = [...resolved.values()][0]!.material;
      return material.type === "text" ? material.value : "<bytes>";
    }

    return {
      sessionId: session.id,
      principal,
      answerQuestion,
      save,
      use,
      remove: (path: string) => service.deleteForAgent(principal, { reference: path }),
      read: (path: string) =>
        service.readForAgent(principal, { reference: `${path}/password` }, ["secrets:read"]),
    };
  }

  /** The item's row, archived or not, straight from the table. */
  async function row(path: string) {
    const name = path.split("/").at(-1)!;
    const rows = await shared!.admin<Array<{ id: string; archived: boolean }>>`
      select id::text as id, archived_at is not null as archived from vault_items
      where account_id = ${scope.accountId}::uuid and name = ${name}`;
    return rows[0] ?? null;
  }

  return { db, scope, person, service, chat, row };
}

describe.skipIf(!process.env.OPENGENI_TEST_PG_URL && process.env.OPENGENI_REQUIRE_REAL_DB !== "1")(
  "secret_delete erases what this chat created",
  () => {
    test("an answer to this chat's secret question is erased for good", async () => {
      const w = await world();
      const a = await w.chat();
      const path = await a.answerQuestion("first-value");
      // The chat's own use and read keep it erasable.
      expect(await a.use(path)).toBe("first-value");
      expect((await a.read(path)).value).toBe("first-value");
      const result = await a.remove(path);
      expect(result).toEqual({
        erased: true,
        note: "Acme was created in this chat, so it is erased for good; it can't be restored.",
      });
      expect(await w.row(path)).toBeNull();
      const audit = await shared!.admin<Array<{ metadata: Record<string, unknown> }>>`
        select metadata from audit_events
        where account_id = ${w.scope.accountId}::uuid and action = 'vault.item.deleted'`;
      expect(audit).toHaveLength(1);
      expect(audit[0]!.metadata).toMatchObject({
        sessionId: a.sessionId,
        createdVia: "secret_question",
      });
    });

    test("an item this chat saved with secret_save is erased, also after its own update", async () => {
      const w = await world();
      const a = await w.chat();
      const path = await a.save("Acme", "saved-value");
      await a.save("Acme", "updated-value");
      expect(await a.remove(path)).toMatchObject({ erased: true });
      expect(await w.row(path)).toBeNull();
    });

    test("a moved item is only archived", async () => {
      const w = await world();
      await createVault(w.db, w.person, { name: "Team", ownerKind: "workspace" });
      const a = await w.chat();
      const created = await a.save("Acme", "saved-value");
      await w.service.moveForAgent(a.principal, { reference: created, toVault: "Team" });
      const result = await a.remove("Team/Acme");
      expect(result).toMatchObject({ archived: true });
      expect(await w.row("Team/Acme")).toMatchObject({ archived: true });
    });

    test("an item a person edited is only archived", async () => {
      const w = await world();
      const a = await w.chat();
      const path = await a.answerQuestion("first-value");
      const before = await w.row(path);
      await upsertVaultItem(w.db, w.person, {
        itemId: before!.id,
        fields: [{ name: "password", kind: "concealed", ...encrypted("person-value") }],
      });
      expect(await a.remove(path)).toMatchObject({ archived: true });
      expect(await w.row(path)).toMatchObject({ archived: true });
    });

    test("an item another chat used or read is only archived", async () => {
      const w = await world();
      const a = await w.chat();
      const used = await a.answerQuestion("used-value", "Acme used");
      const read = await a.answerQuestion("read-value", "Acme read");
      const b = await w.chat();
      expect(await b.use(used)).toBe("used-value");
      expect((await b.read(read)).value).toBe("read-value");
      expect(await a.remove(used)).toMatchObject({ archived: true });
      expect(await a.remove(read)).toMatchObject({ archived: true });
      expect(await w.row(used)).toMatchObject({ archived: true });
      expect(await w.row(read)).toMatchObject({ archived: true });
    });

    test("an item another chat created is only archived, and its own chat can't erase it after", async () => {
      const w = await world();
      const a = await w.chat();
      const b = await w.chat();
      const path = await b.answerQuestion("b-value");
      expect(await a.remove(path)).toMatchObject({ archived: true });
      expect(await w.row(path)).toMatchObject({ archived: true });

      // Another chat's secret_save into an item also makes it archive-only.
      const saved = await a.save("Acme saved", "a-value");
      await b.save("Acme saved", "b-value");
      expect(await a.remove(saved)).toMatchObject({ archived: true });
    });

    test("items without a chat origin stay archive-only, and people still archive first", async () => {
      const w = await world();
      const vault = await createVault(w.db, w.person, { name: "Team", ownerKind: "workspace" });
      const item = await upsertVaultItem(w.db, w.person, {
        vaultId: vault.id,
        name: "Acme",
        type: "login",
        fields: [{ name: "password", kind: "concealed", ...encrypted("person-value") }],
      });
      const a = await w.chat();
      expect(await a.remove("Team/Acme")).toMatchObject({ archived: true });

      const other = await upsertVaultItem(w.db, w.person, {
        vaultId: vault.id,
        name: "Acme 2",
        type: "login",
        fields: [{ name: "password", kind: "concealed", ...encrypted("person-value") }],
      });
      await expect(
        deleteVaultItemPermanently(w.db, w.person, { itemId: other.id }),
      ).rejects.toMatchObject({ code: "vault_permission_denied" });
      // The archived item still deletes for the person, as before.
      await deleteVaultItemPermanently(w.db, w.person, { itemId: item.id });
      expect(await w.row("Team/Acme")).toBeNull();
    });
  },
);
