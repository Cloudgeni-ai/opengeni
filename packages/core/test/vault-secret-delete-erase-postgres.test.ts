// secret_delete against PostgreSQL (migration 2060): with erase: true, the
// chat that created an item through a secret question or secret_save erases
// it for good, while nothing else has moved, copied, edited or used it. Every
// other item, and every call without erase, is archived, so a person can
// still restore it.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import {
  CreateScheduledTaskRequest,
  parseSecretReference,
  SecretReferenceError,
  SecretSaveInput,
  UpdateScheduledTaskRequest,
  type HumanInputQuestion,
  type SecretPrincipal,
} from "@opengeni/contracts";
import {
  applyPreparedSecretAnswersInTransaction,
  archiveVaultItem,
  claimSessionWorkForAttempt,
  createDb,
  createEventSource,
  createSession,
  createVault,
  deleteVaultItemPermanently,
  encryptEnvironmentValue,
  ensureManagedAccessForUser,
  initializeSessionStartAtomically,
  linkProviderVault,
  moveVaultItem,
  readVaultFieldCiphertext,
  recordVaultSecretUse,
  saveCredentialProfile,
  setScheduledTaskEvents,
  updateScheduledTask,
  upsertVaultItem,
  type DbClient,
  type VaultDbContext,
} from "@opengeni/db";
import { createProviderCallBudget, createVaultProviderRegistry } from "@opengeni/vaults";
import { createFakeVaultProvider } from "@opengeni/vaults/testing/fake-provider";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { testSettings } from "@opengeni/testing/settings";
import { setCredentialProfile } from "../src/domain/credential-profiles";
import { createValidatedScheduledTask } from "../src/domain/scheduled-tasks/create";
import { restoreScheduledTask } from "../src/domain/scheduled-tasks/schedule-sync";
import { updateScheduledTaskForApi } from "../src/domain/scheduled-tasks/update-request";
import { validatedScheduledTaskUpdate } from "../src/domain/scheduled-tasks/update";
import { createSecretResolver, createVaultService } from "../src/domain/vaults";
import { noteSecretReferencesSaved } from "../src/domain/vaults/saved-references";
import { syncLinkedProviderVault } from "../src/domain/vaults/provider-sync";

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
const refText = (path: string) => ["{{secret", `${path}}}`].join(":");
const ref = (path: string) => parseSecretReference(refText(path));
const encrypted = (value: string) => ({
  valueEncrypted: encryptEnvironmentValue(key, value),
  valueSize: Buffer.byteLength(value),
});
const NOT_ERASED = (name: string) =>
  `${name} was archived, not erased: it wasn't created in this chat, or since then it was archived, moved, copied, saved by reference in a credential profile or schedule, or edited or used outside this chat. A person can restore it or delete it permanently from the vault's archived items.`;
const UNCONFIRMED = (name: string) =>
  `${name} was archived, not erased: it couldn't be confirmed that nothing saved for later still uses it. A person can restore it or delete it permanently from the vault's archived items.`;

/** Whether a promise is still pending after a short wait (it waits on a lock). */
async function pendingAfterWait(promise: Promise<unknown>): Promise<boolean> {
  let settled = false;
  promise.then(
    () => (settled = true),
    () => (settled = true),
  );
  await new Promise((resolve) => setTimeout(resolve, 400));
  return !settled;
}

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
      remove: (path: string, erase?: boolean) =>
        service.deleteForAgent(
          principal,
          erase === undefined ? { reference: path } : { reference: path, erase },
        ),
      read: (path: string) =>
        service.readForAgent(principal, { reference: `${path}/password` }, ["secrets:read"]),
    };
  }

  /** The item's row, archived or not, straight from the table. */
  async function row(path: string) {
    const [vaultName, name] = path.split("/") as [string, string];
    const rows = await shared!.admin<Array<{ id: string; vaultId: string; archived: boolean }>>`
      select item.id::text as id, item.vault_id::text as "vaultId",
        item.archived_at is not null as archived
      from vault_items item join vaults vault on vault.id = item.vault_id
      where item.account_id = ${scope.accountId}::uuid and item.name = ${name}
        and vault.name = ${vaultName}`;
    return rows[0] ?? null;
  }

  return { db, grant, subjectId, scope, person, service, chat, row };
}

describe.skipIf(!process.env.OPENGENI_TEST_PG_URL && process.env.OPENGENI_REQUIRE_REAL_DB !== "1")(
  "secret_delete erases what this chat created, when asked",
  () => {
    test("without erase, even this chat's own item is archived as before", async () => {
      const w = await world();
      const a = await w.chat();
      const path = await a.answerQuestion("first-value");
      expect(await a.remove(path)).toEqual({
        archived: true,
        restoreHint: "A person can restore Acme from the vault's archived items.",
      });
      expect(await w.row(path)).toMatchObject({ archived: true });
      const saved = await a.save("Acme saved", "saved-value");
      expect(await a.remove(saved, false)).toMatchObject({ archived: true });
      expect(await w.row(saved)).toMatchObject({ archived: true });
    });

    test("an answer to this chat's secret question is erased for good", async () => {
      const w = await world();
      const a = await w.chat();
      const path = await a.answerQuestion("first-value");
      // The chat's own use and read keep it erasable.
      expect(await a.use(path)).toBe("first-value");
      expect((await a.read(path)).value).toBe("first-value");
      const result = await a.remove(path, true);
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
      expect(await a.remove(path, true)).toMatchObject({ erased: true });
      expect(await w.row(path)).toBeNull();
    });

    test("a passkey is archived and moved by its name, without naming a field", async () => {
      const w = await world();
      const team = await createVault(w.db, w.person, { name: "Team", ownerKind: "workspace" });
      await createVault(w.db, w.person, { name: "Other", ownerKind: "workspace" });
      const a = await w.chat();
      const passkey = (name: string) => ({
        item: name,
        type: "passkey",
        fields: [
          { name: "rpId", kind: "text", value: "example.test" },
          { name: "credentialId", kind: "text", value: "AAAA" },
          { name: "privateKey", kind: "concealed", value: "AAAA" },
        ],
      });
      for (const name of ["Key one", "Key two", "Key three"]) {
        await w.service.saveForAgent(
          a.principal,
          SecretSaveInput.parse({ ...passkey(name), vault: team.name }),
        );
      }
      // Reading or using a value still needs a field, and nothing changes.
      await expect(
        w.service.readForAgent(a.principal, { reference: "Team/Key one" }, ["secrets:read"]),
      ).rejects.toMatchObject({ failures: [{ code: "no_primary_field" }] });
      expect(await a.remove("Team/Key one")).toEqual({
        archived: true,
        restoreHint: "A person can restore Key one from the vault's archived items.",
      });
      expect(await w.row("Team/Key one")).toMatchObject({ archived: true });
      expect(await w.row("Team/Key two")).toMatchObject({ archived: false });
      // Passkeys are never erased by an agent (2060), so erase archives them too.
      expect(await a.remove("Team/Key two", true)).toEqual({
        archived: true,
        restoreHint: NOT_ERASED("Key two"),
      });
      expect(await w.row("Team/Key two")).toMatchObject({ archived: true });
      await w.service.moveForAgent(a.principal, {
        reference: "Team/Key three",
        toVault: "Other",
      });
      expect(await w.row("Other/Key three")).toMatchObject({ archived: false });

      // The person's own passkey in the task vault, with only the personal grant.
      const own = await w.service.saveForAgent(
        a.principal,
        SecretSaveInput.parse({ ...passkey("Task key"), saveTo: "task" }),
      );
      expect(
        await w.service.deleteForAgent(
          a.principal,
          { reference: `id:${own.item.id}` },
          { permissions: ["secrets:personal"] },
        ),
      ).toMatchObject({ archived: true });
    });

    test("a moved item is only archived", async () => {
      const w = await world();
      await createVault(w.db, w.person, { name: "Team", ownerKind: "workspace" });
      const a = await w.chat();
      const created = await a.save("Acme", "saved-value");
      await w.service.moveForAgent(a.principal, { reference: created, toVault: "Team" });
      expect(await a.remove("Team/Acme", true)).toEqual({
        archived: true,
        restoreHint: NOT_ERASED("Acme"),
      });
      expect(await w.row("Team/Acme")).toMatchObject({ archived: true });
    });

    test("a copy by any chat or a person leaves the original only archivable", async () => {
      const w = await world();
      await createVault(w.db, w.person, { name: "Team", ownerKind: "workspace" });
      const a = await w.chat();
      const b = await w.chat();
      const byOther = await a.answerQuestion("other-value", "Acme other");
      const byPerson = await a.answerQuestion("person-value", "Acme person");
      const byItself = await a.save("Acme itself", "itself-value");
      await w.service.moveForAgent(b.principal, {
        reference: byOther,
        toVault: "Team",
        mode: "copy",
      });
      await moveVaultItem(w.db, w.person, {
        itemId: (await w.row(byPerson))!.id,
        targetVaultId: (await createVault(w.db, w.person, { name: "Mine", ownerKind: "workspace" }))
          .id,
        mode: "copy",
      });
      await w.service.moveForAgent(a.principal, {
        reference: byItself,
        toVault: "Team",
        mode: "copy",
      });
      for (const [path, name] of [
        [byOther, "Acme other"],
        [byPerson, "Acme person"],
        [byItself, "Acme itself"],
      ] as const) {
        expect(await a.remove(path, true)).toEqual({
          archived: true,
          restoreHint: NOT_ERASED(name),
        });
        expect(await w.row(path)).toMatchObject({ archived: true });
      }
    });

    test("a copy into a connected vault leaves the original only archivable", async () => {
      const w = await world();
      const host = createFakeVaultProvider({
        vaults: [{ externalVaultId: "host-rw", name: "Host RW" }],
      });
      const providers = createVaultProviderRegistry({ host: async () => host });
      const linked = await linkProviderVault(w.db, w.person, {
        ownerKind: "workspace",
        name: "Host RW",
        source: "host",
        providerVaultRef: "host-rw",
        mode: "read_write",
      });
      await syncLinkedProviderVault({
        db: w.db,
        context: w.person,
        vaultId: linked.id,
        providers,
        force: true,
      });
      const withProviders = createVaultService({ db: w.db, encryptionKey: key, providers });
      const a = await w.chat();
      const path = await a.save("Acme", "copied-value");
      await withProviders.moveForAgent(a.principal, {
        reference: path,
        toVault: "Host RW",
        mode: "copy",
      });
      const listed = await host.listItems(
        { connectionId: null, budget: createProviderCallBudget(5) },
        "host-rw",
      );
      expect(listed).toHaveLength(1);
      expect(await a.remove(path, true)).toEqual({
        archived: true,
        restoreHint: NOT_ERASED("Acme"),
      });
      // Connected items are never erased; erase says so and archives there.
      const remote = await withProviders.deleteForAgent(a.principal, {
        reference: "Host RW/Acme",
        erase: true,
      });
      expect(remote).toMatchObject({ archived: true });
      expect((remote as { restoreHint: string }).restoreHint).toStartWith(
        "Acme was archived, not erased: items in a connected vault are never erased here. A person can restore it from the ",
      );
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
      expect(await a.remove(path, true)).toEqual({
        archived: true,
        restoreHint: NOT_ERASED("Acme"),
      });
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
      expect(await a.remove(used, true)).toMatchObject({ archived: true });
      expect(await a.remove(read, true)).toMatchObject({ archived: true });
      expect(await w.row(used)).toMatchObject({ archived: true });
      expect(await w.row(read)).toMatchObject({ archived: true });
    });

    test("a reference saved in a credential profile or a schedule is a use elsewhere", async () => {
      const w = await world();
      const a = await w.chat();
      const inSession = await a.answerQuestion("session-value", "Acme session");
      const inWorkspace = await a.answerQuestion("workspace-value", "Acme workspace");
      const inSchedule = await a.answerQuestion("schedule-value", "Acme schedule");
      const inEdit = await a.answerQuestion("edit-value", "Acme edit");
      const untouched = await a.answerQuestion("untouched-value", "Acme untouched");
      const profile = (path: string) => ({
        entries: [{ name: "ACME_PASSWORD", reference: refText(`${path}/password`) }],
      });
      await setCredentialProfile(w.db, {
        ...w.scope,
        sessionId: a.sessionId,
        subjectId: w.subjectId,
        profile: profile(inSession),
        updatedBySessionId: a.sessionId,
      });
      await setCredentialProfile(w.db, {
        ...w.scope,
        sessionId: null,
        subjectId: w.subjectId,
        profile: profile(inWorkspace),
      });
      const task = (prompt: string) =>
        CreateScheduledTaskRequest.parse({
          name: "Check Acme",
          status: "paused",
          schedule: { type: "manual" },
          runMode: "new_session_per_run",
          overlapPolicy: "buffer_one",
          action: { kind: "agent_turn" },
          agentConfig: { prompt, resources: [], tools: [], metadata: {} },
        });
      const deps = { settings: testSettings(), db: w.db, objectStorage: null, grant: w.grant };
      await createValidatedScheduledTask({
        ...deps,
        payload: task(`Sign in with ${refText(`${inSchedule}/password`)}`),
      });
      const plain = await createValidatedScheduledTask({ ...deps, payload: task("Check Acme") });
      await updateScheduledTaskForApi(w.db, w.grant, plain.id, {
        agentConfig: {
          ...plain.agentConfig,
          prompt: `Sign in with ${refText(`${inEdit}/password`)}`,
        },
      });
      for (const path of [inSession, inWorkspace, inSchedule, inEdit]) {
        expect(await a.remove(path, true)).toMatchObject({ archived: true });
      }
      expect(await a.remove(untouched, true)).toMatchObject({ erased: true });
    });

    test("a schedule restored after a failed edit notes its references again", async () => {
      const w = await world();
      const deps = { settings: testSettings(), db: w.db, objectStorage: null, grant: w.grant };
      // The schedule names the item before any chat created it.
      const task = await createValidatedScheduledTask({
        ...deps,
        payload: CreateScheduledTaskRequest.parse({
          name: "Check Acme",
          status: "paused",
          schedule: { type: "manual" },
          runMode: "new_session_per_run",
          overlapPolicy: "buffer_one",
          action: { kind: "agent_turn" },
          agentConfig: {
            prompt: `Sign in with ${refText("Private/Acme restored/password")}`,
            resources: [],
            tools: [],
            metadata: {},
          },
        }),
      });
      const a = await w.chat();
      const path = await a.answerQuestion("restored-value", "Acme restored");
      expect(path).toBe("Private/Acme restored");
      await restoreScheduledTask(w.db, { task });
      expect(await a.remove(path, true)).toEqual({
        archived: true,
        restoreHint: NOT_ERASED("Acme restored"),
      });
    });

    test("references a release before 2060 saved, without noting them, still keep an item archive-only", async () => {
      // A rolling deploy, or a self-hosted install running or rolled back to
      // an earlier release next to this one: its schedule, app sync and
      // credential profile writes store references with no note. Here they
      // are the database writes those releases make.
      const w = await world();
      const deps = { settings: testSettings(), db: w.db, objectStorage: null, grant: w.grant };
      const plain = (name: string) =>
        createValidatedScheduledTask({
          ...deps,
          payload: CreateScheduledTaskRequest.parse({
            name,
            status: "paused",
            schedule: { type: "manual" },
            runMode: "new_session_per_run",
            overlapPolicy: "buffer_one",
            action: { kind: "agent_turn" },
            agentConfig: { prompt: "Check Acme", resources: [], tools: [], metadata: {} },
          }),
        });
      const edited = await plain("Check Acme");
      const synced = await plain("Sync Acme");
      const a = await w.chat();
      const other = await w.chat();
      const inSchedule = await a.answerQuestion("schedule-value", "Acme schedule");
      const inSync = await a.answerQuestion("sync-value", "Acme sync");
      const inCondition = await a.answerQuestion("condition-value", "Acme condition");
      const inArguments = await a.answerQuestion("arguments-value", "Acme arguments");
      const inWorkspace = await a.answerQuestion("workspace-value", "Acme workspace");
      const inSession = await a.answerQuestion("session-value", "Acme session");
      const inOtherChat = await a.answerQuestion("other-value", "Acme other chat");
      const inQuoted = await a.answerQuestion("quoted-value", 'Acme "quoted"');
      const inOtherCase = await a.answerQuestion("case-value", "Acme Case");
      const untouched = await a.answerQuestion("untouched-value", "Acme untouched");
      await updateScheduledTask(w.db, w.scope.workspaceId, edited.id, {
        agentConfig: {
          ...edited.agentConfig,
          prompt: `Sign in with ${refText(`${inSchedule}/password`)}`,
        },
      });
      // An app sync keeps its tool call, references included, in `action`.
      const syncAction = {
        kind: "app_sync",
        siteId: crypto.randomUUID(),
        collection: "issues",
        mode: "shared",
        ownerSubjectId: w.subjectId,
        tool: { kind: "mcp", serverId: "acme", name: "list_issues" },
        declaredTools: [],
        arguments: { token: refText(`${inSync}/password`) },
        recordsPath: null,
        key: "id",
        fields: null,
      };
      // Stored as an app sync from the start (an action's kind never changes
      // after creation, so this skips that guard rather than building a Site).
      await shared!.admin.begin(async (tx) => {
        await tx`set local session_replication_role = replica`;
        await tx`update scheduled_tasks
          set action = ${JSON.stringify(syncAction)}::text::jsonb, updated_at = now()
          where id = ${synced.id}::uuid`;
      });
      const { source } = await createEventSource(w.db, {
        ...w.scope,
        createdBySubjectId: w.subjectId,
        kind: "webhook",
        adapter: "standard",
        name: "Deploys",
        ownerSubjectId: w.subjectId,
        visibility: "workspace",
        secretEncrypted: "encrypted-secret",
      });
      await setScheduledTaskEvents(w.db, {
        ...w.scope,
        taskId: synced.id,
        triggers: [
          {
            sourceId: source.id,
            eventTypes: ["deploy.finished"],
            conditions: [
              { field: "data.token", op: "equals", value: refText(`${inCondition}/password`) },
            ],
            includeOwnEvents: false,
            arguments: { token: refText(`${inArguments}/password`) },
          },
        ],
      });
      const entries = (name: string, path: string) => [
        { name, reference: refText(`${path}/password`) },
      ];
      const profile = (sessionId: string | null, name: string, path: string) =>
        saveCredentialProfile(w.db, {
          workspaceId: w.scope.workspaceId,
          sessionId,
          entries: entries(name, path),
          gitHelper: null,
          subjectId: w.subjectId,
          updatedBySessionId: sessionId,
        });
      await profile(null, "ACME_WORKSPACE", inWorkspace);
      await profile(a.sessionId, "ACME_SESSION", inSession);
      await profile(other.sessionId, "ACME_OTHER", inOtherChat);
      // Names compare as the vault does, in any case.
      await updateScheduledTask(w.db, w.scope.workspaceId, synced.id, {
        metadata: { note: refText(`${inOtherCase.split("/")[0]}/ACME case/password`) },
      });
      await updateScheduledTask(w.db, w.scope.workspaceId, edited.id, {
        metadata: { note: `Then sign in with ${refText(`${inQuoted}/password`)}` },
      });
      for (const [path, name] of [
        [inSchedule, "Acme schedule"],
        [inSync, "Acme sync"],
        [inCondition, "Acme condition"],
        [inArguments, "Acme arguments"],
        [inWorkspace, "Acme workspace"],
        [inSession, "Acme session"],
        [inOtherChat, "Acme other chat"],
        [inQuoted, 'Acme "quoted"'],
        [inOtherCase, "Acme Case"],
      ] as const) {
        expect(await a.remove(path, true)).toEqual({
          archived: true,
          restoreHint: NOT_ERASED(name),
        });
        expect(await w.row(path)).toMatchObject({ archived: true });
      }
      expect(await a.remove(untouched, true)).toMatchObject({ erased: true });
      expect(await w.row(untouched)).toBeNull();
    });

    test("erasing one chat's item leaves other chats' items as they are", async () => {
      const w = await world();
      const deps = { settings: testSettings(), db: w.db, objectStorage: null, grant: w.grant };
      const a = await w.chat();
      const b = await w.chat();
      const old = await a.answerQuestion("old-value", "Acme old");
      // A chat has had its item for three days.
      await shared!.admin.begin(async (tx) => {
        await tx`set local session_replication_role = replica`;
        await tx`update vault_items set created_at = now() - interval '3 days'
          where id = ${(await w.row(old))!.id}::uuid`;
      });
      // Two days ago a schedule named "Deploy key", which did not exist yet.
      const task = await createValidatedScheduledTask({
        ...deps,
        payload: CreateScheduledTaskRequest.parse({
          name: "Deploy",
          status: "paused",
          schedule: { type: "manual" },
          runMode: "new_session_per_run",
          overlapPolicy: "buffer_one",
          action: { kind: "agent_turn" },
          agentConfig: { prompt: "Deploy", resources: [], tools: [], metadata: {} },
        }),
      });
      await updateScheduledTask(w.db, w.scope.workspaceId, task.id, {
        agentConfig: { ...task.agentConfig, prompt: `Use ${refText("Deploy key/password")}` },
      });
      await shared!.admin`update scheduled_tasks set updated_at = now() - interval '2 days'
        where id = ${task.id}::uuid`;
      // Another chat creates "Deploy key" now; erasing the first chat's item
      // re-checks the schedule, which must not make the new item archive-only.
      const created = await b.answerQuestion("deploy-value", "Deploy key");
      expect(await a.remove(old, true)).toMatchObject({ erased: true });
      expect(await b.remove(created, true)).toMatchObject({ erased: true });
    });

    test("a schedule deleted before the erase, or saved long before the item, does not count", async () => {
      const w = await world();
      const deps = { settings: testSettings(), db: w.db, objectStorage: null, grant: w.grant };
      const a = await w.chat();
      const path = await a.answerQuestion("deleted-value", "Acme deleted");
      const task = await createValidatedScheduledTask({
        ...deps,
        payload: CreateScheduledTaskRequest.parse({
          name: "Check Acme",
          status: "paused",
          schedule: { type: "manual" },
          runMode: "new_session_per_run",
          overlapPolicy: "buffer_one",
          action: { kind: "agent_turn" },
          agentConfig: { prompt: "Check Acme", resources: [], tools: [], metadata: {} },
        }),
      });
      await updateScheduledTask(w.db, w.scope.workspaceId, task.id, {
        agentConfig: { ...task.agentConfig, prompt: `Sign in with ${refText(`${path}/password`)}` },
      });
      await shared!
        .admin`update scheduled_tasks set deleted_at = now() where id = ${task.id}::uuid`;
      // A profile that named the item by name a day before a chat created it.
      await saveCredentialProfile(w.db, {
        workspaceId: w.scope.workspaceId,
        sessionId: null,
        entries: [{ name: "ACME", reference: refText(`${path}/password`) }],
        gitHelper: null,
        subjectId: w.subjectId,
      });
      await shared!.admin`update credential_profiles set updated_at = now() - interval '1 day'
        where workspace_id = ${w.scope.workspaceId}::uuid`;
      expect(await a.remove(path, true)).toMatchObject({ erased: true });
    });

    test("forgetting origins reads only the saving account's (2061)", async () => {
      const rows = await shared!.admin<Array<{ definition: string }>>`
        select indexdef as definition from pg_indexes
        where indexname = 'vault_item_chat_origins_account_idx'`;
      expect(rows.map((row) => row.definition)).toEqual([
        expect.stringContaining("ON public.vault_item_chat_origins USING btree (account_id)"),
      ]);
    });

    test("editing a schedule's event triggers notes the references they keep", async () => {
      const w = await world();
      const deps = { settings: testSettings(), db: w.db, objectStorage: null, grant: w.grant };
      const a = await w.chat();
      const path = await a.answerQuestion("trigger-value", "Acme trigger");
      const task = await createValidatedScheduledTask({
        ...deps,
        payload: CreateScheduledTaskRequest.parse({
          name: "On deploy",
          status: "paused",
          schedule: { type: "manual" },
          runMode: "new_session_per_run",
          overlapPolicy: "buffer_one",
          action: { kind: "agent_turn" },
          agentConfig: { prompt: "Check the deploy", resources: [], tools: [], metadata: {} },
        }),
      });
      const { source } = await createEventSource(w.db, {
        ...w.scope,
        createdBySubjectId: w.subjectId,
        kind: "webhook",
        adapter: "standard",
        name: "Deploys",
        ownerSubjectId: w.subjectId,
        visibility: "workspace",
        secretEncrypted: "encrypted-secret",
      });
      const origins = async () =>
        (
          await shared!.admin<Array<{ count: number }>>`
            select count(*)::int as count from vault_item_chat_origins origin
            where origin.item_id = ${(await w.row(path))!.id}::uuid`
        )[0]!.count;
      expect(await origins()).toBe(1);
      const update = await validatedScheduledTaskUpdate({
        ...deps,
        existing: task,
        payload: UpdateScheduledTaskRequest.parse({
          events: {
            triggers: [
              {
                sourceId: source.id,
                eventTypes: ["deploy.finished"],
                conditions: [
                  { field: "data.token", op: "equals", value: refText(`${path}/password`) },
                ],
              },
            ],
          },
        }),
      });
      await updateScheduledTaskForApi(w.db, w.grant, task.id, update);
      expect(await origins()).toBe(0);
    });

    test("an erase that cannot re-check saved references archives instead", async () => {
      const w = await world();
      const deps = { settings: testSettings(), db: w.db, objectStorage: null, grant: w.grant };
      const a = await w.chat();
      const path = await a.answerQuestion("unchecked-value", "Acme unchecked");
      const task = await createValidatedScheduledTask({
        ...deps,
        payload: CreateScheduledTaskRequest.parse({
          name: "Check Acme",
          status: "paused",
          schedule: { type: "manual" },
          runMode: "new_session_per_run",
          overlapPolicy: "buffer_one",
          action: { kind: "agent_turn" },
          agentConfig: { prompt: "Check Acme", resources: [], tools: [], metadata: {} },
        }),
      });
      // An earlier release saves a reference to the item.
      await updateScheduledTask(w.db, w.scope.workspaceId, task.id, {
        agentConfig: { ...task.agentConfig, prompt: `Sign in with ${refText(`${path}/password`)}` },
      });
      // Noting it at erase time fails (the routine's grant is missing), so the
      // erase cannot know whether the item is still needed: it archives.
      const [routine] = await shared!.admin<Array<{ signature: string }>>`
        select p.oid::regprocedure::text as signature from pg_proc p
        where p.proname = 'record_vault_secret_use'`;
      await shared!.admin.unsafe(
        `revoke execute on function ${routine!.signature} from opengeni_app`,
      );
      try {
        expect(await a.remove(path, true)).toEqual({
          archived: true,
          restoreHint: UNCONFIRMED("Acme unchecked"),
        });
      } finally {
        await shared!.admin.unsafe(
          `grant execute on function ${routine!.signature} to opengeni_app`,
        );
      }
      expect(await w.row(path)).toMatchObject({ archived: true });
    });

    test("a restore still completes when noting its references fails", async () => {
      const w = await world();
      const deps = { settings: testSettings(), db: w.db, objectStorage: null, grant: w.grant };
      const task = await createValidatedScheduledTask({
        ...deps,
        payload: CreateScheduledTaskRequest.parse({
          name: "Check Acme",
          status: "paused",
          schedule: { type: "manual" },
          runMode: "new_session_per_run",
          overlapPolicy: "buffer_one",
          action: { kind: "agent_turn" },
          agentConfig: {
            prompt: `Sign in with ${refText("Private/Acme kept/password")}`,
            resources: [],
            tools: [],
            metadata: {},
          },
        }),
      });
      await updateScheduledTaskForApi(w.db, w.grant, task.id, { name: "Check Acme later" });
      // The note's routine is unavailable (here: its runtime grant is missing,
      // which readiness reports as degraded), so noting fails.
      const [routine] = await shared!.admin<Array<{ signature: string }>>`
        select p.oid::regprocedure::text as signature from pg_proc p
        where p.proname = 'record_vault_secret_use'`;
      await shared!.admin.unsafe(
        `revoke execute on function ${routine!.signature} from opengeni_app`,
      );
      try {
        await expect(
          noteSecretReferencesSaved(w.db, {
            accountId: task.accountId,
            workspaceId: task.workspaceId,
            subjectId: w.subjectId,
            value: task.agentConfig,
          }),
        ).rejects.toThrow();
        // Undo the edit inside a transaction, as the compensation does: the
        // failed note must neither fail the restore nor abort the transaction.
        const restored = await w.db.transaction(
          async (tx) => await restoreScheduledTask(tx, { task }),
        );
        expect(restored.name).toBe("Check Acme");
        expect(restored.agentConfig.prompt).toBe(task.agentConfig.prompt);
      } finally {
        await shared!.admin.unsafe(
          `grant execute on function ${routine!.signature} to opengeni_app`,
        );
      }
    });

    test("a person revealing a value is a use outside this chat", async () => {
      const w = await world();
      const a = await w.chat();
      const path = await a.answerQuestion("revealed-value");
      const [field] = await shared!.admin<Array<{ id: string }>>`
        select field.id::text as id from vault_item_fields field
        where field.item_id = ${(await w.row(path))!.id}::uuid`;
      await readVaultFieldCiphertext(w.db, w.person, { fieldId: field!.id, purpose: "reveal" });
      expect(await a.remove(path, true)).toEqual({
        archived: true,
        restoreHint: NOT_ERASED("Acme"),
      });
    });

    test("erase on an item this chat already archived says so; other chats learn nothing", async () => {
      const w = await world();
      const a = await w.chat();
      const b = await w.chat();
      const path = await a.answerQuestion("archived-value");
      expect(await a.remove(path)).toMatchObject({ archived: true });
      const already = {
        archived: true,
        restoreHint:
          "Acme is already archived, so it can't be erased here. A person can delete it permanently from the vault's archived items.",
      };
      expect(await a.remove(path, true)).toEqual(already);
      expect(await w.row(path)).toMatchObject({ archived: true });
      // Another chat, or a call without erase, still finds nothing to act on.
      for (const call of [() => b.remove(path, true), () => a.remove(path)]) {
        const refused = await call().then(
          () => null,
          (error: unknown) => error,
        );
        expect(refused).toBeInstanceOf(SecretReferenceError);
        expect((refused as SecretReferenceError).failures[0]).toMatchObject({
          code: "not_found",
        });
      }
    });

    test("writes that wait for an erase find the item gone and leave nothing half-written", async () => {
      const w = await world();
      const team = await createVault(w.db, w.person, { name: "Team", ownerKind: "workspace" });
      const a = await w.chat();
      /** Erases the item in a held transaction while `write` runs; returns its outcome. */
      async function racing(
        name: string,
        write: (item: { id: string; vaultId: string }) => Promise<unknown>,
      ) {
        const path = await a.answerQuestion(`${name}-value`, name);
        const item = (await w.row(path))!;
        let pending: Promise<unknown> | null = null;
        await w.db.transaction(async (tx) => {
          await deleteVaultItemPermanently(
            tx as unknown as typeof w.db,
            { kind: "principal", principal: a.principal },
            { itemId: item.id },
          );
          pending = write(item);
          expect(await pendingAfterWait(pending)).toBe(true);
        });
        const outcome = await pending!.then(
          (value) => ({ value }),
          (error: unknown) => ({ error }),
        );
        return { path, item, outcome };
      }
      const notFound = { error: expect.objectContaining({ code: "vault_item_not_found" }) };
      const copied = await racing("Acme copy", (item) =>
        moveVaultItem(w.db, w.person, { itemId: item.id, targetVaultId: team.id, mode: "copy" }),
      );
      expect(copied.outcome).toMatchObject(notFound);
      const moved = await racing("Acme move", (item) =>
        moveVaultItem(w.db, w.person, { itemId: item.id, targetVaultId: team.id, mode: "move" }),
      );
      expect(moved.outcome).toMatchObject(notFound);
      const edited = await racing("Acme edit", (item) =>
        upsertVaultItem(w.db, w.person, {
          itemId: item.id,
          fields: [{ name: "password", kind: "concealed", ...encrypted("person-value") }],
        }),
      );
      expect(edited.outcome).toMatchObject(notFound);
      const archived = await racing("Acme archive", (item) =>
        archiveVaultItem(w.db, w.person, { itemId: item.id }),
      );
      expect(archived.outcome).toMatchObject(notFound);
      // Nothing reached the target vault, and every erased item is gone.
      const [teamItems] = await shared!.admin<Array<{ count: number }>>`
        select count(*)::int as count from vault_items where vault_id = ${team.id}::uuid`;
      expect(teamItems!.count).toBe(0);
      for (const raced of [copied, moved, edited, archived]) {
        expect(await w.row(raced.path)).toBeNull();
      }

      // Writes by name find the name free and make a new item instead.
      const answered = await racing("Acme answer", () =>
        a.answerQuestion("answer-value", "Acme answer"),
      );
      expect(answered.outcome).toEqual({ value: answered.path });
      const upserted = await racing("Acme upsert", (item) =>
        upsertVaultItem(w.db, w.person, {
          vaultId: item.vaultId,
          mode: "upsert",
          name: "Acme upsert",
          type: "login",
          fields: [{ name: "password", kind: "concealed", ...encrypted("upsert-value") }],
        }),
      );
      expect(upserted.outcome).toMatchObject({ value: { created: true } });
      for (const raced of [answered, upserted]) {
        const fresh = (await w.row(raced.path))!;
        expect(fresh).toMatchObject({ archived: false });
        expect(fresh.id).not.toBe(raced.item.id);
      }
      expect(await a.use(answered.path)).toBe("answer-value");
    });

    test("use against erase: an erase that wins refuses the use", async () => {
      const w = await world();
      const a = await w.chat();
      const b = await w.chat();
      const path = await a.answerQuestion("raced-value");
      const itemId = (await w.row(path))!.id;
      let use: Promise<string> | null = null;
      await w.db.transaction(async (tx) => {
        await deleteVaultItemPermanently(
          tx as unknown as typeof w.db,
          { kind: "principal", principal: a.principal },
          { itemId },
        );
        // B found the item before the erase commits, then waits on it.
        use = b.use(path);
        expect(await pendingAfterWait(use)).toBe(true);
      });
      const refused = await use!.then(
        () => null,
        (error: unknown) => error,
      );
      expect(refused).toBeInstanceOf(SecretReferenceError);
      expect((refused as SecretReferenceError).failures[0]).toMatchObject({ code: "not_found" });
      expect(await w.row(path)).toBeNull();
    });

    test("use against erase: a use that wins makes the erase archive", async () => {
      const w = await world();
      const a = await w.chat();
      const b = await w.chat();
      const path = await a.answerQuestion("raced-value");
      const item = (await w.row(path))!;
      let erase: Promise<unknown> | null = null;
      await w.db.transaction(async (tx) => {
        await recordVaultSecretUse(
          tx as unknown as typeof w.db,
          { kind: "principal", principal: b.principal },
          {
            use: { surface: "shell", toolName: "exec_command" },
            items: [
              {
                itemId: item.id,
                vaultId: item.vaultId,
                fieldId: null,
                fieldName: null,
                reference: path,
              },
            ],
          },
        );
        erase = a.remove(path, true);
        expect(await pendingAfterWait(erase)).toBe(true);
      });
      expect(await erase!).toEqual({ archived: true, restoreHint: NOT_ERASED("Acme") });
      expect(await w.row(path)).toMatchObject({ archived: true });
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
      expect(await a.remove("Team/Acme", true)).toMatchObject({ archived: true });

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

    test("an older routine that refuses every agent erase still archives", async () => {
      const w = await world();
      const signature = "delete_vault_item_permanently(uuid, jsonb)";
      const [current] = await shared!.admin<Array<{ definition: string }>>`
        select pg_get_functiondef(${signature}::regprocedure) as definition`;
      // Before 2060 an agent could never delete an item that isn't archived.
      await shared!.admin.unsafe(`CREATE OR REPLACE FUNCTION delete_vault_item_permanently(
          p_item uuid, p_principal jsonb DEFAULT NULL::jsonb) RETURNS void
        LANGUAGE plpgsql SECURITY DEFINER AS $$
        BEGIN
          RAISE EXCEPTION USING ERRCODE = '42501',
            MESSAGE = 'vault_permission_denied: archive the item before deleting it',
            HINT = 'opengeni.vault_error';
        END $$`);
      try {
        const a = await w.chat();
        const path = await a.answerQuestion("old-value");
        expect(await a.remove(path, true)).toEqual({
          archived: true,
          restoreHint: NOT_ERASED("Acme"),
        });
        expect(await w.row(path)).toMatchObject({ archived: true });
      } finally {
        await shared!.admin.unsafe(current!.definition);
      }
    });
  },
);
