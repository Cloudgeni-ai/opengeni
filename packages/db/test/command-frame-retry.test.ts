import { afterAll, beforeAll, expect, test } from "bun:test";
import { SandboxCommandOutputDeltaPayload } from "@opengeni/contracts";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import {
  configureSecretRedactionKey,
  mergeSecretRedactionSpans,
  replaceSecretRedactionSpansInRange,
  secretRedactionKeyForWorkspace,
  type SecretRedactionSpan,
} from "@opengeni/vaults";
import {
  bootstrapWorkspace,
  configureStoredCommandOutputRedaction,
  createDb,
  createSession,
  recordSessionSecretRedactions,
  type DbClient,
} from "../src";
import {
  appendSessionCommandOutput,
  appendSessionCommandOutputs,
  type SessionCommandOutputInput,
} from "../src/session-command-output";
import { readSessionBackgroundCommandOutput } from "../src/session-background-commands";

let shared: SharedTestDatabase;
let client: DbClient;
let scope: { accountId: string; workspaceId: string; sessionId: string };
const fixtureKey = "invented-frame-test-material";

beforeAll(async () => {
  configureSecretRedactionKey(fixtureKey);
  const acquired = await acquireSharedTestDatabase("frame-retry");
  if (!acquired) throw new Error("Frame retries require PostgreSQL");
  shared = acquired;
  client = createDb(shared.appUrl, { max: 4 });
  const suffix = crypto.randomUUID();
  const access = await bootstrapWorkspace(client.db, {
    accountExternalSource: "test",
    accountExternalId: suffix,
    accountName: "Frames",
    workspaceExternalSource: "test",
    workspaceExternalId: suffix,
    workspaceName: "Frames",
    subjectId: `test-${suffix}`,
  });
  const { accountId, workspaceId } = access.workspaceGrants[0]!;
  const session = await createSession(client.db, {
    accountId,
    workspaceId,
    initialMessage: "Frames",
    resources: [],
    metadata: {},
    model: "test-model",
    reasoningEffort: "medium",
    latencyMode: "standard",
    sandboxBackend: "none",
  });
  scope = { accountId, workspaceId, sessionId: session.id };
  const key = secretRedactionKeyForWorkspace(workspaceId);
  await recordSessionSecretRedactions(
    client.db,
    scope,
    ["unrelated-invented-entry", "user:fixture-12345"].map((text) => ({
      length: text.length,
      anchor: key.anchor(text),
      tail: key.tail(text),
      mac: key.mac(text),
      label: "Saved/field",
      wordBounded: false,
    })),
  );
}, 180_000);

afterAll(async () => {
  configureSecretRedactionKey(null);
  configureStoredCommandOutputRedaction({ enabled: false });
  await client?.close();
  await shared?.release();
}, 60_000);

async function frame(chunk: string): Promise<SessionCommandOutputInput> {
  const commandId = crypto.randomUUID();
  await shared.admin`insert into session_background_commands ${shared.admin({
    id: commandId,
    account_id: scope.accountId,
    workspace_id: scope.workspaceId,
    session_id: scope.sessionId,
    provider: "connected_machine",
    state: "running",
    control_workspace_id: scope.workspaceId,
    enrollment_id: crypto.randomUUID(),
    connection_instance_id: "launch",
    op_id: crypto.randomUUID(),
  })}`;
  return { ...scope, commandId, chunkId: "op-frame:1", stream: "stdout", chunk };
}

// Test-only future writer. No production writer or flag emits these bytes.
async function filtered(
  input: SessionCommandOutputInput,
  matches: SecretRedactionSpan[],
  omit = -1,
  override: Record<string, string> = {},
) {
  const { accountId, workspaceId, sessionId, commandId, chunkId, stream, chunk: text } = input;
  const key = secretRedactionKeyForWorkspace(workspaceId).scoped("command-frame-v1");
  const spans = mergeSecretRedactionSpans(matches);
  const streamFidelity = input.streamFidelity ?? "separate";
  const rendered: string[] = [];
  const rows = [];
  for (let start = 0, i = 0; start < text.length; i++) {
    let end = Math.min(start + 16384, text.length);
    if (end < text.length && /[\uD800-\uDBFF]/u.test(text[end - 1]!)) end--;
    const chunk = replaceSecretRedactionSpansInRange(text, spans, start, end);
    const id = `command-output:${commandId}:${chunkId}:${stream}:${i}`;
    const mac = key.mac(
      JSON.stringify([
        accountId,
        workspaceId,
        sessionId,
        commandId,
        id,
        stream,
        streamFidelity,
        text.length,
        text.slice(start, end),
        chunk,
      ]),
    );
    const payload = {
      commandId,
      stream,
      streamFidelity,
      chunk,
      frameProof: `v1:${mac}`,
      ...override,
    };
    rendered.push(chunk);
    start = end;
    if (i === omit) continue;
    rows.push({ id, payload });
  }
  await shared.admin`with next as (select last_sequence from session_event_cursors where session_id=${sessionId} for update)
    insert into session_events (account_id,workspace_id,session_id,sequence,type,client_event_id,payload)
    select ${accountId},${workspaceId},${sessionId},last_sequence+ordinality,'sandbox.command.output.delta',item->>'id',item->'payload'
    from next,jsonb_array_elements(${shared.admin.json(rows)}::jsonb) with ordinality as parts(item,ordinality)`;
  return rendered;
}

const value = "fixture-12345-suffix";
const marker = "[redacted secret: database password]";
const changed = "Command output retry changed the captured chunk";
const retry = (input: SessionCommandOutputInput) => appendSessionCommandOutput(client.db, input);

test("future split and overlapping frames replay together, out of order and concurrently, without appending", async () => {
  const a = await frame("a".repeat(16361) + " postgres://test:" + value + "@db.local tail");
  const b = { ...a, chunkId: "op-frame:2", chunk: `postgres://user:${value}@db.local/app` };
  expect(
    await filtered(a, [{ start: 16378, end: 16378 + value.length, label: "database password" }]),
  ).toEqual(["a".repeat(16361) + " postgres://test:" + marker, "@db.local tail"]);
  expect(
    await filtered(b, [
      { start: 11, end: 29, label: "Saved/field" },
      { start: 16, end: 16 + value.length, label: "database password" },
    ]),
  ).toEqual(["postgres://[redacted secret: Saved/field]@db.local/app"]);
  for (const enabled of [false, true]) {
    configureStoredCommandOutputRedaction({ enabled });
    expect(
      await Promise.all([appendSessionCommandOutputs(client.db, [b, a]), retry(a), retry(b)]),
    ).toEqual([[], [], []]);
  }
  const page = await readSessionBackgroundCommandOutput(client.db, { ...a, maxOutputBytes: 65536 });
  expect(page.chunks.map((c) => c.chunk).join("")).toBe(
    "a".repeat(16361) +
      " postgres://test:" +
      marker +
      "@db.local tailpostgres://[redacted secret: Saved/field]@db.local/app",
  );
});

test("an authenticated retry checks hidden and visible text, total length, fidelity and proof even on exact displayed bytes", async () => {
  const input = await frame(value + " ok");
  await filtered(input, [{ start: 0, end: value.length, label: "database password" }]);
  for (const chunk of [
    value + " no",
    "X" + input.chunk.slice(1),
    marker + " ok",
    input.chunk + "!",
  ]) {
    await expect(retry({ ...input, chunk })).rejects.toThrow(changed);
  }
  await expect(retry({ ...input, streamFidelity: "merged" })).rejects.toThrow(changed);
  for (const key of [null, "different-invented-material"]) {
    configureSecretRedactionKey(key);
    await expect(retry(input)).rejects.toThrow(changed);
  }
  configureSecretRedactionKey(fixtureKey);
  expect(await retry(input)).toEqual([]);
});

test("incomplete tagged frames cannot be patched with legacy output", async () => {
  for (const omit of [0, 1]) {
    const input = await frame(value + "a".repeat(16384));
    await filtered(input, [{ start: 0, end: value.length, label: "database password" }], omit);
    await expect(retry(input)).rejects.toThrow(changed);
  }
});

test("proofs bind the stored text and frame length, including empty continuations", async () => {
  const prefix = "q".repeat(16380);
  const input = await frame(prefix + value);
  const matches = [{ start: prefix.length, end: input.chunk.length, label: "database password" }];
  expect(await filtered(input, matches)).toEqual([prefix + marker, ""]);
  expect(await retry(input)).toEqual([]);
  await expect(retry({ ...input, chunk: input.chunk.slice(0, 16384) })).rejects.toThrow(changed);
  for (const override of [
    { frameProof: "v2:unknown" },
    { frameProof: "v1:" + "0".repeat(32) },
    { chunk: input.chunk.slice(0, 16384) },
  ]) {
    const altered = await frame(input.chunk);
    await filtered(altered, matches, -1, override);
    for (const enabled of [false, true]) {
      configureStoredCommandOutputRedaction({ enabled });
      await expect(retry(altered)).rejects.toThrow(changed);
    }
  }
});

test("current writes stay untagged including literal markers and surrogate boundaries", async () => {
  configureStoredCommandOutputRedaction({ enabled: false });
  const input = await frame("z".repeat(16383) + "😀" + marker);
  const events = await retry(input);
  expect(events.map((e) => e.payload)).toEqual(
    ["z".repeat(16383), "😀" + marker].map((chunk) => ({
      commandId: input.commandId,
      stream: "stdout",
      streamFidelity: "separate",
      chunk,
    })),
  );
  expect(await retry(input)).toEqual([]);
});

test("mixed batches keep saved-only bytes and append only the unseen frame", async () => {
  configureStoredCommandOutputRedaction({ enabled: true });
  const first = await frame(`postgres://user:${value}@db.local/app`);
  const saved = await retry(first);
  expect(saved.map((event) => event.payload)).toEqual([
    {
      commandId: first.commandId,
      stream: "stdout",
      streamFidelity: "separate",
      chunk: "postgres://[redacted secret: Saved/field]-suffix@db.local/app",
    },
  ]);
  const second = { ...first, chunkId: "op-frame:2", chunk: value };
  await filtered(second, [{ start: 0, end: value.length, label: "database password" }]);
  const third = { ...first, chunkId: "op-frame:3", chunk: " new" };
  configureStoredCommandOutputRedaction({ enabled: false });
  const inserted = await appendSessionCommandOutputs(client.db, [second, first, third]);
  expect(inserted.map((event) => event.sequence)).toEqual([saved[0]!.sequence + 2]);
  const rows =
    await shared.admin`select payload from session_events where session_id=${first.sessionId} and payload->>'commandId'=${first.commandId} order by sequence`;
  expect(rows.map((row) => SandboxCommandOutputDeltaPayload.parse(row.payload).chunk)).toEqual([
    "postgres://[redacted secret: Saved/field]-suffix@db.local/app",
    marker,
    " new",
  ]);
});
