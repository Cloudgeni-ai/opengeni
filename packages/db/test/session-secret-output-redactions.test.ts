/**
 * Saved secret values in stored command output (docs/secrets.md, "Secret
 * values in tool output"): entries a session's resolver records hide its
 * values in output chunks as they are stored and in the output a background
 * command result carries. Every value here is fake.
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { parseSecretReference, type ResolvedSecretValue } from "@opengeni/contracts";
import {
  configureSecretRedactionKey,
  secretRedactionEntriesFor,
  secretRedactionKeyForWorkspace,
} from "@opengeni/vaults";
import {
  bootstrapWorkspace,
  configureStoredCommandOutputRedaction,
  createDb,
  createSession,
  listSessionSecretRedactions,
  recordSessionSecretRedactions,
  type DbClient,
} from "../src";
import { withSessionActivityRlsContext } from "../src/database";
import { appendSessionCommandOutput } from "../src/session-command-output";
import { backgroundCommandResultOutputInTransaction } from "../src/session-background-commands";

const VALUE = "fake-db-password-7f3a9c21";
const MARKER = "[redacted secret: Database/password]";

let shared: SharedTestDatabase;
let client: DbClient;
let accountId: string, workspaceId: string;

beforeAll(async () => {
  configureSecretRedactionKey("test-environments-key");
  configureStoredCommandOutputRedaction({ enabled: true });
  const acquired = await acquireSharedTestDatabase("session-secret-output-redactions");
  if (!acquired) throw new Error("Secret output redaction tests require PostgreSQL");
  shared = acquired;
  client = createDb(shared.appUrl, { max: 4 });
  const suffix = crypto.randomUUID();
  const access = await bootstrapWorkspace(client.db, {
    accountExternalSource: "test",
    accountExternalId: suffix,
    accountName: "Secret output",
    workspaceExternalSource: "test",
    workspaceExternalId: suffix,
    workspaceName: "Secret output",
    subjectId: `test-${suffix}`,
  });
  ({ accountId, workspaceId } = access.workspaceGrants[0]!);
}, 180_000);

afterAll(async () => {
  configureSecretRedactionKey(null);
  configureStoredCommandOutputRedaction({ enabled: false });
  await client?.close();
  await shared?.release();
}, 60_000);

async function newSession() {
  const session = await createSession(client.db, {
    accountId,
    workspaceId,
    initialMessage: "Secret output",
    resources: [],
    metadata: {},
    model: "test-model",
    reasoningEffort: "medium",
    latencyMode: "standard",
    sandboxBackend: "none",
  });
  return { accountId, workspaceId, sessionId: session.id };
}

async function command(scope: { sessionId: string }) {
  const commandId = crypto.randomUUID();
  await shared.admin`insert into session_background_commands ${shared.admin({
    id: commandId,
    account_id: accountId,
    workspace_id: workspaceId,
    session_id: scope.sessionId,
    provider: "connected_machine",
    state: "running",
    control_workspace_id: workspaceId,
    enrollment_id: crypto.randomUUID(),
    connection_instance_id: "launch",
    op_id: crypto.randomUUID(),
  })}`;
  return { accountId, workspaceId, sessionId: scope.sessionId, commandId };
}

function entries(value: string = VALUE, fieldName = "password") {
  const resolvedValue = {
    key: "k",
    reference: parseSecretReference(["{", "{secret:Database/password}}"].join(""))!,
    source: "opengeni",
    vaultId: "v",
    vaultName: "Vault",
    itemId: "i",
    itemName: "Database",
    fieldId: null,
    fieldName,
    version: 1,
    material: { type: "text", value },
  } as ResolvedSecretValue;
  return secretRedactionEntriesFor(secretRedactionKeyForWorkspace(workspaceId), [resolvedValue]);
}

async function storedChunks(commandId: string, sessionId: string): Promise<string[]> {
  const rows =
    await shared.admin`select payload->>'chunk' as chunk from session_events where session_id=${sessionId} and type='sandbox.command.output.delta' and payload->>'commandId'=${commandId} order by sequence`;
  return rows.map((row) => row.chunk as string);
}

test("recorded entries hold no value and belong to one session", async () => {
  const scope = await newSession();
  const other = await newSession();
  await recordSessionSecretRedactions(client.db, scope, entries());
  await recordSessionSecretRedactions(client.db, scope, entries());
  const listed = await listSessionSecretRedactions(client.db, scope);
  expect(listed).toHaveLength(entries().length);
  expect(await listSessionSecretRedactions(client.db, other)).toEqual([]);
  const rows =
    await shared.admin`select row_to_json(r)::text as row from session_secret_redactions r where session_id=${scope.sessionId}`;
  for (const row of rows) {
    expect(row.row as string).not.toContain(VALUE);
    expect(row.row as string).not.toContain(Buffer.from(VALUE).toString("base64").slice(0, 12));
  }
  // Length and the short hashes are sealed: no column gives them away.
  const columns =
    await shared.admin`select column_name from information_schema.columns where table_name = 'session_secret_redactions' order by ordinal_position`;
  expect(columns.map((column) => column.column_name)).toEqual([
    "account_id",
    "workspace_id",
    "session_id",
    "mac",
    "key_id",
    "sealed",
    "label",
    "created_at",
  ]);
  // Rows sealed with another key (before a rotation) are skipped, not misread.
  configureSecretRedactionKey("rotated-environments-key");
  try {
    expect(await listSessionSecretRedactions(client.db, scope)).toEqual([]);
  } finally {
    configureSecretRedactionKey("test-environments-key");
  }
  expect(await listSessionSecretRedactions(client.db, scope)).toHaveLength(entries().length);
  // The runtime role reads and adds rows, and never changes them.
  const [grants] =
    await shared.admin`select string_agg(privilege_type, ',' order by privilege_type) as privileges from information_schema.role_table_grants where table_name = 'session_secret_redactions' and grantee = 'opengeni_app'`;
  if (grants?.privileges) expect(grants.privileges).toBe("INSERT,SELECT");
  // A private chat's rows follow the chat's visibility, like its events.
  const [policy] =
    await shared.admin`select count(*)::int as n from pg_policy where polrelid = 'session_secret_redactions'::regclass and polname = 'session_visibility_isolation' and not polpermissive`;
  expect(policy!.n).toBe(1);
});

test("stored command output hides the session's values, also across a part boundary", async () => {
  const scope = await newSession();
  await recordSessionSecretRedactions(client.db, scope, entries());
  const identity = await command(scope);
  await appendSessionCommandOutput(client.db, {
    ...identity,
    chunkId: "op-frame:1",
    stream: "stdout",
    chunk: `password=${VALUE}\nencoded=${Buffer.from(VALUE).toString("base64")}\n`,
  });
  // One chunk larger than a stored part, with the value across the boundary.
  const pad = "x".repeat(16_384 - 10);
  await appendSessionCommandOutput(client.db, {
    ...identity,
    chunkId: "op-frame:2",
    stream: "stdout",
    chunk: `${pad}${VALUE}tail`,
  });
  const chunks = await storedChunks(identity.commandId, scope.sessionId);
  expect(chunks[0]).toBe(`password=${MARKER}\nencoded=${MARKER}\n`);
  expect(chunks[1]).toBe(`${pad}${MARKER}`);
  expect(chunks[2]).toBe("tail");
  expect(chunks.join("")).not.toContain(VALUE.slice(10));
  // Another session's output is not touched by these entries.
  const other = await newSession();
  const otherIdentity = await command(other);
  await appendSessionCommandOutput(client.db, {
    ...otherIdentity,
    chunkId: "op-frame:1",
    stream: "stdout",
    chunk: VALUE,
  });
  expect(await storedChunks(otherIdentity.commandId, other.sessionId)).toEqual([VALUE]);
});

test("a retry after rotation recognizes a continuation across the stored part boundary", async () => {
  const scope = await newSession();
  await recordSessionSecretRedactions(client.db, scope, entries());
  const frame = {
    ...(await command(scope)),
    chunkId: "op-frame:1",
    stream: "stdout" as const,
    chunk: `${"x".repeat(16_384 - 10)}${VALUE}tail`,
  };
  await appendSessionCommandOutput(client.db, frame);
  configureSecretRedactionKey("rotated-environments-key");
  try {
    expect(await appendSessionCommandOutput(client.db, frame)).toEqual([]);
    await expect(
      appendSessionCommandOutput(client.db, {
        ...frame,
        chunk: frame.chunk + "!",
      }),
    ).rejects.toThrow("retry changed the captured chunk");
  } finally {
    configureSecretRedactionKey("test-environments-key");
  }
});

test("a retry after the session learned a value accepts the copy stored before", async () => {
  const scope = await newSession();
  const identity = await command(scope);
  const input = { ...identity, chunkId: "op-frame:1", stream: "stdout" as const };
  await appendSessionCommandOutput(client.db, { ...input, chunk: `a ${VALUE} b` });
  await recordSessionSecretRedactions(client.db, scope, entries());
  expect(await appendSessionCommandOutput(client.db, { ...input, chunk: `a ${VALUE} b` })).toEqual(
    [],
  );
  await expect(
    appendSessionCommandOutput(client.db, { ...input, chunk: `a ${VALUE} changed` }),
  ).rejects.toThrow("retry changed the captured chunk");
  expect(await storedChunks(identity.commandId, scope.sessionId)).toEqual([`a ${VALUE} b`]);
  // A new chunk is stored redacted, and its retry is idempotent.
  const next = { ...identity, chunkId: "op-frame:2", stream: "stdout" as const, chunk: VALUE };
  await appendSessionCommandOutput(client.db, next);
  expect(await appendSessionCommandOutput(client.db, next)).toEqual([]);
  expect(await storedChunks(identity.commandId, scope.sessionId)).toEqual([`a ${VALUE} b`, MARKER]);
});

test("a retry after the session learned a value containing a known one", async () => {
  const scope = await newSession();
  await recordSessionSecretRedactions(client.db, scope, entries());
  const identity = await command(scope);
  const url = `postgres://app:${VALUE}@db.internal/app`;
  const input = { ...identity, chunkId: "op-frame:1", stream: "stdout" as const };
  await appendSessionCommandOutput(client.db, { ...input, chunk: `url=${url}\n` });
  expect(await storedChunks(identity.commandId, scope.sessionId)).toEqual([
    `url=postgres://app:${MARKER}@db.internal/app\n`,
  ]);
  await recordSessionSecretRedactions(client.db, scope, entries(url, "url"));
  expect(await appendSessionCommandOutput(client.db, { ...input, chunk: `url=${url}\n` })).toEqual(
    [],
  );
  await expect(
    appendSessionCommandOutput(client.db, { ...input, chunk: `url=${url}\nchanged` }),
  ).rejects.toThrow("retry changed the captured chunk");
});

test("a value split across two frames stays in each stored frame; the result hides it", async () => {
  const scope = await newSession();
  await recordSessionSecretRedactions(client.db, scope, entries());
  const identity = await command(scope);
  const frames = [`token=${VALUE.slice(0, 12)}`, `${VALUE.slice(12)}\ndone\n`];
  for (const [index, chunk] of frames.entries()) {
    await appendSessionCommandOutput(client.db, {
      ...identity,
      chunkId: `op-frame:${index + 1}`,
      stream: "stdout",
      chunk,
    });
  }
  // Each frame is matched on its own, so neither half is a match there.
  expect(await storedChunks(identity.commandId, scope.sessionId)).toEqual(frames);
  // A replay of any frame alone (completion collection, a later batch) is
  // accepted unchanged.
  for (const [index, chunk] of frames.entries()) {
    expect(
      await appendSessionCommandOutput(client.db, {
        ...identity,
        chunkId: `op-frame:${index + 1}`,
        stream: "stdout",
        chunk,
      }),
    ).toEqual([]);
  }
  // The agent's result is matched on the joined text.
  const output = await withSessionActivityRlsContext(client.db, identity, (tx) =>
    backgroundCommandResultOutputInTransaction(tx, identity),
  );
  expect(output).toBe(`token=${MARKER}\ndone\n`);
});

test("the guarded writer retains saved-only bytes; settlement masks a new database password", async () => {
  const identity = await command(await newSession());
  const input = {
    ...identity,
    chunkId: "op-frame:1",
    stream: "stdout" as const,
    chunk: "postgres://user:fixture-918@db.local/app",
  };
  expect(await appendSessionCommandOutput(client.db, input)).toHaveLength(1);
  expect(await appendSessionCommandOutput(client.db, input)).toHaveLength(0);
  expect(await storedChunks(identity.commandId, identity.sessionId)).toEqual([input.chunk]);
  const output = await withSessionActivityRlsContext(client.db, identity, (tx) =>
    backgroundCommandResultOutputInTransaction(tx, identity),
  );
  expect(output).toBe("postgres://user:[redacted secret: database password]@db.local/app");
});

test("format detection does not extend an existing saved frame marker on rollback", async () => {
  const scope = await newSession();
  await recordSessionSecretRedactions(client.db, scope, entries("user:fixture-12345"));
  const identity = await command(scope);
  const frame = {
    ...identity,
    chunkId: "op-frame:1",
    stream: "stdout" as const,
    chunk: "postgres://user:fixture-12345-suffix@db.local/app",
  };
  await appendSessionCommandOutput(client.db, frame);
  expect(await storedChunks(identity.commandId, scope.sessionId)).toEqual([
    `postgres://${MARKER}-suffix@db.local/app`,
  ]);
  expect(await appendSessionCommandOutput(client.db, frame)).toEqual([]);
});

test("multipart frames retain the previous writer's bytes even with unrelated saved entries", async () => {
  const scope = await newSession();
  await recordSessionSecretRedactions(client.db, scope, entries());
  const identity = await command(scope);
  const chunk = "x".repeat(16_384 - 20) + " postgres://user:fixture-918@db.local/app";
  const frame = { ...identity, chunkId: "op-frame:1", stream: "stdout" as const, chunk };
  await appendSessionCommandOutput(client.db, frame);
  expect(await storedChunks(identity.commandId, scope.sessionId)).toEqual([
    chunk.slice(0, 16_384),
    chunk.slice(16_384),
  ]);
  expect(await appendSessionCommandOutput(client.db, frame)).toEqual([]);
});

test("marker expansion retains a bounded head and tail of joined output", async () => {
  configureStoredCommandOutputRedaction({ enabled: false });
  try {
    const identity = await command(await newSession());
    const chunk = "start\n" + "redis://u:demo-123@localhost\n".repeat(260) + "end";
    await appendSessionCommandOutput(client.db, {
      ...identity,
      chunkId: "op-frame:1",
      stream: "stdout",
      chunk,
    });
    const output = await withSessionActivityRlsContext(client.db, identity, (tx) =>
      backgroundCommandResultOutputInTransaction(tx, identity),
    );
    expect(output?.startsWith("start")).toBe(true);
    expect(output?.endsWith("end")).toBe(true);
    expect(output).not.toContain("demo-123");
    expect(Buffer.byteLength(output!)).toBeLessThanOrEqual(12_288);
  } finally {
    configureStoredCommandOutputRedaction({ enabled: true });
  }
});

test("with stored-output redaction off, output is stored as captured", async () => {
  configureStoredCommandOutputRedaction({ enabled: false });
  try {
    const scope = await newSession();
    await recordSessionSecretRedactions(client.db, scope, entries());
    const identity = await command(scope);
    await appendSessionCommandOutput(client.db, {
      ...identity,
      chunkId: "op-frame:1",
      stream: "stdout",
      chunk: `a ${VALUE} b`,
    });
    expect(await storedChunks(identity.commandId, scope.sessionId)).toEqual([`a ${VALUE} b`]);
    // The result handed to the agent still hides it.
    const output = await withSessionActivityRlsContext(client.db, identity, (tx) =>
      backgroundCommandResultOutputInTransaction(tx, identity),
    );
    expect(output).toBe(`a ${MARKER} b`);
  } finally {
    configureStoredCommandOutputRedaction({ enabled: true });
  }
});

test("a replay from an older binary's unredacted copy, and a changed chunk", async () => {
  const scope = await newSession();
  await recordSessionSecretRedactions(client.db, scope, entries());
  const identity = await command(scope);
  const input = { ...identity, chunkId: "op-frame:1", stream: "stdout" as const };
  configureStoredCommandOutputRedaction({ enabled: false });
  try {
    await appendSessionCommandOutput(client.db, { ...input, chunk: `a ${VALUE} b` });
  } finally {
    configureStoredCommandOutputRedaction({ enabled: true });
  }
  expect(await appendSessionCommandOutput(client.db, { ...input, chunk: `a ${VALUE} b` })).toEqual(
    [],
  );
  // Text that merely ends the same way is not mistaken for a redaction.
  await expect(
    appendSessionCommandOutput(client.db, { ...input, chunk: `zz ${VALUE} b` }),
  ).rejects.toThrow("retry changed the captured chunk");
});

test("a stored marker never stands for text the session's entries don't match", async () => {
  const scope = await newSession();
  await recordSessionSecretRedactions(client.db, scope, entries());
  const identity = await command(scope);
  const input = { ...identity, chunkId: "op-frame:1", stream: "stdout" as const };
  await appendSessionCommandOutput(client.db, { ...input, chunk: VALUE });
  expect(await storedChunks(identity.commandId, scope.sessionId)).toEqual([MARKER]);
  expect(await appendSessionCommandOutput(client.db, { ...input, chunk: VALUE })).toEqual([]);
  await expect(
    appendSessionCommandOutput(client.db, { ...input, chunk: "unrelated output of the frame" }),
  ).rejects.toThrow("retry changed the captured chunk");
});

test("without a server key nothing is recorded or redacted", async () => {
  configureSecretRedactionKey(null);
  try {
    const scope = await newSession();
    await recordSessionSecretRedactions(client.db, scope, entries());
    const [count] =
      await shared.admin`select count(*)::int as n from session_secret_redactions where session_id=${scope.sessionId}`;
    expect(count!.n).toBe(0);
    const identity = await command(scope);
    await appendSessionCommandOutput(client.db, {
      ...identity,
      chunkId: "op-frame:1",
      stream: "stdout",
      chunk: VALUE,
    });
    expect(await storedChunks(identity.commandId, scope.sessionId)).toEqual([VALUE]);
  } finally {
    configureSecretRedactionKey("test-environments-key");
  }
});
