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

function entries() {
  const value = {
    key: "k",
    reference: parseSecretReference(["{", "{secret:Database/password}}"].join(""))!,
    source: "opengeni",
    vaultId: "v",
    vaultName: "Vault",
    itemId: "i",
    itemName: "Database",
    fieldId: null,
    fieldName: "password",
    version: 1,
    material: { type: "text", value: VALUE },
  } as ResolvedSecretValue;
  return secretRedactionEntriesFor(secretRedactionKeyForWorkspace(workspaceId), [value]);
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

test("a value split across two frames: the stored second half and the result hide it", async () => {
  const scope = await newSession();
  await recordSessionSecretRedactions(client.db, scope, entries());
  const identity = await command(scope);
  await appendSessionCommandOutput(client.db, {
    ...identity,
    chunkId: "op-frame:1",
    stream: "stdout",
    chunk: `token=${VALUE.slice(0, 12)}`,
  });
  await appendSessionCommandOutput(client.db, {
    ...identity,
    chunkId: "op-frame:2",
    stream: "stdout",
    chunk: `${VALUE.slice(12)}\ndone\n`,
  });
  // The first frame was stored before the rest arrived; the second frame is
  // matched with the end of the first, so its half of the value is hidden.
  expect(await storedChunks(identity.commandId, scope.sessionId)).toEqual([
    `token=${VALUE.slice(0, 12)}`,
    `${MARKER}\ndone\n`,
  ]);
  // A replay of both frames (completion collection) is accepted unchanged.
  await appendSessionCommandOutput(client.db, {
    ...identity,
    chunkId: "op-frame:1",
    stream: "stdout",
    chunk: `token=${VALUE.slice(0, 12)}`,
  });
  await appendSessionCommandOutput(client.db, {
    ...identity,
    chunkId: "op-frame:2",
    stream: "stdout",
    chunk: `${VALUE.slice(12)}\ndone\n`,
  });
  const output = await withSessionActivityRlsContext(client.db, identity, (tx) =>
    backgroundCommandResultOutputInTransaction(tx, identity),
  );
  expect(output).toBe(`token=${VALUE.slice(0, 12)}${MARKER}\ndone\n`);
  expect(output).not.toContain(VALUE);
});

test("a split value is found even while another command streams many frames", async () => {
  const scope = await newSession();
  await recordSessionSecretRedactions(client.db, scope, entries());
  const identity = await command(scope);
  const other = await command(scope);
  await appendSessionCommandOutput(client.db, {
    ...identity,
    chunkId: "op-frame:1",
    stream: "stdout",
    chunk: `token=${VALUE.slice(0, 12)}`,
  });
  for (let frame = 1; frame <= 40; frame += 1) {
    await appendSessionCommandOutput(client.db, {
      ...other,
      chunkId: `op-frame:${frame}`,
      stream: "stdout",
      chunk: `line ${frame}\n`,
    });
  }
  await appendSessionCommandOutput(client.db, {
    ...identity,
    chunkId: "op-frame:2",
    stream: "stdout",
    chunk: `${VALUE.slice(12)}\n`,
  });
  expect(await storedChunks(identity.commandId, scope.sessionId)).toEqual([
    `token=${VALUE.slice(0, 12)}`,
    `${MARKER}\n`,
  ]);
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
