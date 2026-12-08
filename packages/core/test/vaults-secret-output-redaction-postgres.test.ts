// Every value an agent attempt resolves leaves redaction entries for its chat
// (docs/secrets.md, "Secret values in tool output"): fingerprints of concealed
// values only, never the value, and nothing for a person's own resolution.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { parseSecretReference, type SecretPrincipal } from "@opengeni/contracts";
import {
  claimSessionWorkForAttempt,
  createDb,
  createSession,
  createVault,
  encryptEnvironmentValue,
  ensureManagedAccessForUser,
  initializeSessionStartAtomically,
  listSessionSecretRedactions,
  upsertVaultItem,
  type DbClient,
  type VaultDbContext,
} from "@opengeni/db";
import {
  configureSecretRedactionKey,
  SecretOutputRedactor,
  secretRedactionKeyForWorkspace,
} from "@opengeni/vaults";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { createSecretResolver } from "../src/domain/vaults";

setDefaultTimeout(180_000);

const key = new Uint8Array(32).fill(21);
const PASSWORD = "fake-concealed-value-0042";
let shared: SharedTestDatabase | null = null;
let client: DbClient | null = null;

beforeAll(async () => {
  configureSecretRedactionKey(key);
  shared = await acquireSharedTestDatabase("vaults-secret-output-redaction");
  if (!shared) {
    if (process.env.OPENGENI_REQUIRE_REAL_DB === "1")
      throw new Error("Real PostgreSQL is required");
    return;
  }
  client = createDb(shared.appUrl, { max: 4 });
}, 180_000);

afterAll(async () => {
  configureSecretRedactionKey(null);
  await client?.close().catch(() => undefined);
  await shared?.release();
}, 180_000);

// Built at runtime so tooling never treats them as live references.
const ref = (path: string) => parseSecretReference(["{{secret", `${path}}}`].join(":"))!;
const use = { surface: "shell", toolName: "exec_command" } as const;

describe.skipIf(!process.env.OPENGENI_TEST_PG_URL && process.env.OPENGENI_REQUIRE_REAL_DB !== "1")(
  "secret resolver redaction entries (PostgreSQL)",
  () => {
    test("an attempt's resolution records fingerprints of concealed values for its chat", async () => {
      if (!client) return;
      const db = client.db;
      const userId = `secret-output-${crypto.randomUUID()}`;
      const access = await ensureManagedAccessForUser(db, {
        userId,
        email: `${userId}@example.test`,
        name: "Owner",
      });
      const grant = access.workspaceGrants[0]!;
      const subjectId = `user:${userId}`;
      const scope = { accountId: grant.accountId, workspaceId: grant.workspaceId };
      const context: VaultDbContext = { kind: "subject", ...scope, subjectId };
      const vault = await createVault(db, context, { name: "Team", ownerKind: "workspace" });
      await upsertVaultItem(db, context, {
        vaultId: vault.id,
        name: "Deploy",
        type: "login",
        fields: [
          { name: "username", kind: "text" as const, value: "deploy-bot-user" },
          { name: "password", kind: "concealed" as const, value: PASSWORD },
        ].map((field) => ({
          name: field.name,
          kind: field.kind,
          valueEncrypted: encryptEnvironmentValue(Buffer.from(key), field.value),
          valueSize: Buffer.byteLength(field.value),
        })),
      });
      const session = await createSession(db, {
        ...scope,
        initialMessage: "deploy",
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
      const attempt: SecretPrincipal = {
        kind: "attempt",
        ...scope,
        sessionId: session.id,
        turnId: claimed.turn.id,
        attemptId,
        executionGeneration: claimed.turn.executionGeneration,
      };
      const sessionScope = { ...scope, sessionId: session.id };
      expect(await listSessionSecretRedactions(db, sessionScope)).toEqual([]);

      const resolver = createSecretResolver({ db, encryptionKey: key }, attempt, {
        capabilityEnabled: true,
      });
      await resolver.resolve([ref("Deploy/password"), ref("Deploy/username")], use);

      const entries = await listSessionSecretRedactions(db, sessionScope);
      expect(entries.length).toBeGreaterThan(0);
      expect(new Set(entries.map((entry) => entry.label))).toEqual(new Set(["Deploy/password"]));
      const rows = await shared!.admin`
        select row_to_json(r)::text as row from session_secret_redactions r
        where session_id = ${session.id}`;
      for (const row of rows) expect(row.row as string).not.toContain(PASSWORD);
      // The entries hide the value; the username is ordinary text.
      const redactor = new SecretOutputRedactor(
        secretRedactionKeyForWorkspace(scope.workspaceId),
        entries,
      );
      expect(redactor.redactText(`user=deploy-bot-user pass=${PASSWORD}`)).toBe(
        "user=deploy-bot-user pass=[redacted secret: Deploy/password]",
      );

      // A person resolving their own reference records nothing.
      const human: SecretPrincipal = {
        kind: "human",
        ...scope,
        subjectId,
        verifiedHuman: true,
        viaApiKey: false,
      };
      const before = entries.length;
      await createSecretResolver({ db, encryptionKey: key }, human, {
        capabilityEnabled: true,
      }).resolve([ref("Deploy/password")], use);
      expect(await listSessionSecretRedactions(db, sessionScope)).toHaveLength(before);
    });
  },
);
