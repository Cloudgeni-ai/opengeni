import { afterAll, beforeAll, expect, test } from "bun:test";
import { LOSSLESS_CONTENT_CODEC_VERSION, toPostgresLosslessJson } from "../src/lossless-json";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { SESSION_EVENT_STEP_TYPES } from "@opengeni/contracts/session-history";
import {
  bootstrapWorkspace,
  createDb,
  createSession,
  listSessionEventPage,
  SESSION_EVENT_TOOL_OUTPUT_PREVIEW_MAX_BYTES,
  withWorkspaceSubjectRls,
  type ListSessionEventPageOptions,
} from "../src";

let shared: SharedTestDatabase;
let client: ReturnType<typeof createDb>;
beforeAll(async () => {
  const acquired = await acquireSharedTestDatabase("session-event-tool-output-preview");
  if (!acquired) throw new Error("PostgreSQL required for tool output preview reads");
  shared = acquired;
  client = createDb(shared.appUrl, { max: 2 });
}, 180_000);
afterAll(async () => {
  await client?.close();
  await shared?.release();
}, 60_000);

const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value), "utf8");

async function seed(
  rows: Array<{
    sequence: number;
    type: string;
    payload: unknown;
    /** As every writer stamps it, unless given. */
    codec?: number | null;
  }>,
) {
  const suffix = crypto.randomUUID();
  const access = await bootstrapWorkspace(client.db, {
    accountExternalSource: "test",
    accountExternalId: suffix,
    accountName: "Tool output preview",
    workspaceExternalSource: "test",
    workspaceExternalId: suffix,
    workspaceName: "Previews",
    subjectId: `preview-reader-${suffix}`,
  });
  const grant = access.workspaceGrants[0]!;
  const session = await createSession(client.db, {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId,
    initialMessage: "",
    resources: [],
    tools: [],
    metadata: {},
    model: "test-model",
    reasoningEffort: "medium",
    latencyMode: "standard",
    sandboxBackend: "none",
  });
  const turnId = crypto.randomUUID();
  for (const row of rows) {
    await shared.admin`
      insert into session_events
        (account_id,workspace_id,session_id,turn_id,sequence,type,payload,payload_codec_version)
      values (${grant.accountId},${grant.workspaceId},${session.id},${turnId},${row.sequence},
        ${row.type},${shared.admin.json(row.payload as never)},
        ${row.codec === undefined ? LOSSLESS_CONTENT_CODEC_VERSION : row.codec})`;
  }
  const read = (options: ListSessionEventPageOptions) =>
    withWorkspaceSubjectRls(client.db, grant.workspaceId, grant.subjectId, (tx) =>
      listSessionEventPage(tx, grant.workspaceId, session.id, options),
    );
  return { read };
}

const stepRead = {
  includeTypes: [...SESSION_EVENT_STEP_TYPES],
  before: Number.MAX_SAFE_INTEGER,
  direction: "before",
  limit: 200,
  payloadMode: "full",
} satisfies ListSessionEventPageOptions;

test("step reads bound large tool outputs and keep everything else exact", async () => {
  const longOutput = `Chunk ID: 1\nProcess exited with code 3\nOutput:\n${"x".repeat(60_000)}\nlast line`;
  const mcpText = `${"result line\n".repeat(4_000)}tail of result`;
  const receipt = { type: "retained_image", artifactId: "a1", available: true };
  const image = `data:image/png;base64,${"A".repeat(40_000)}`;
  const truncation = {
    truncated: true,
    surface: "durable_audit",
    reason: "payload_bytes_exceeded",
    fullEvidence: { available: false, reason: "not_retained" },
  };
  const { read } = await seed([
    { sequence: 1, type: "agent.toolCall.created", payload: { id: "c1", name: "exec_command" } },
    { sequence: 2, type: "agent.toolCall.output", payload: { id: "c1", output: "small" } },
    {
      sequence: 3,
      type: "agent.toolCall.output",
      payload: { id: "c2", output: longOutput, truncation },
    },
    {
      sequence: 4,
      type: "agent.toolCall.output",
      payload: {
        id: "c3",
        output: { isError: true, content: [{ type: "text", text: mcpText }, receipt] },
      },
    },
    // Inline media cannot be shortened: the output falls back to text.
    {
      sequence: 5,
      type: "agent.toolCall.output",
      payload: {
        id: "c4",
        output: [{ type: "input_image", image_url: image }],
        error: false,
        failed: true,
      },
    },
    // Large, but nothing long enough to shorten: exact.
    {
      sequence: 6,
      type: "agent.toolCall.output",
      payload: { id: "c5", output: Array.from({ length: 300 }, (_, index) => `item ${index}`) },
    },
    // A row with a string that PostgreSQL can't hold as it is is never shortened.
    {
      sequence: 7,
      type: "agent.toolCall.output",
      payload: toPostgresLosslessJson({ id: "c6", output: `\0${"y".repeat(20_000)}` }),
    },
    // Only tool outputs are previewed.
    {
      sequence: 8,
      type: "agent.toolCall.created",
      payload: { id: "c7", name: "apply_patch", arguments: { patch: "z".repeat(20_000) } },
    },
    // Written before rows named their codec.
    {
      sequence: 9,
      type: "agent.toolCall.output",
      payload: { id: "c8", output: longOutput },
      codec: null,
    },
  ]);

  const exact = await read(stepRead);
  expect(exact.fullPayloadsExact).toBe(true);
  expect(
    exact.events.some((event) => JSON.stringify(event.payload).includes("outputPreview")),
  ).toBe(false);

  const page = await read({ ...stepRead, toolOutputPreview: true });
  expect(page.fullPayloadsExact).toBe(false);
  const bySequence = new Map(page.events.map((event) => [event.sequence, event]));
  const payload = (sequence: number) => bySequence.get(sequence)!.payload as Record<string, any>;

  expect(payload(1)).toEqual({ id: "c1", name: "exec_command" });
  expect(payload(2)).toEqual({ id: "c1", output: "small" });

  // A long string keeps its head and tail around an explicit marker; other
  // fields (the durable truncation fact) are kept.
  const exec = payload(3);
  expect(exec.id).toBe("c2");
  expect(exec.truncation).toEqual(truncation);
  expect(exec.output.startsWith("Chunk ID: 1\nProcess exited with code 3\n")).toBe(true);
  // The cut leaves whole words before it and whole lines after it.
  const head = "Chunk ID: 1\nProcess exited with code 3\nOutput:\n";
  expect(exec.output).toBe(
    `${head}\n…[${longOutput.length - head.length - "last line".length} characters omitted from this preview]…\nlast line`,
  );
  expect(exec.outputPreview).toEqual({
    truncated: true,
    reason: "tool_output_preview",
    shape: "structured",
    originalBytes: expect.any(Number),
    previewBytes: expect.any(Number),
  });
  expect(exec.outputPreview.originalBytes).toBeGreaterThan(60_000);
  expect(bytes(exec)).toBeLessThanOrEqual(SESSION_EVENT_TOOL_OUTPUT_PREVIEW_MAX_BYTES);

  expect(payload(9).output).toBe(exec.output);

  // A structured result keeps its shape, flags and non-text items.
  const mcp = payload(4);
  expect(mcp.output.isError).toBe(true);
  expect(mcp.output.content[1]).toEqual(receipt);
  expect(mcp.output.content[0].type).toBe("text");
  expect(mcp.output.content[0].text.startsWith("result line\n")).toBe(true);
  expect(mcp.output.content[0].text.endsWith("tail of result")).toBe(true);
  expect(mcp.outputPreview.shape).toBe("structured");

  const media = payload(5);
  expect(media.outputPreview.shape).toBe("text");
  expect(media.id).toBe("c4");
  expect(media.error).toBe(false);
  // Status flags survive the text preview.
  expect(media.failed).toBe(true);
  expect(typeof media.output).toBe("string");
  expect(media.output).toContain("characters omitted from this preview");
  expect(bytes(media)).toBeLessThanOrEqual(SESSION_EVENT_TOOL_OUTPUT_PREVIEW_MAX_BYTES);

  expect(payload(6).output).toHaveLength(300);
  expect(payload(6).outputPreview).toBeUndefined();
  expect(payload(7).output).toBe(`\0${"y".repeat(20_000)}`);
  expect(payload(7).outputPreview).toBeUndefined();
  expect(payload(8).arguments.patch).toBe("z".repeat(20_000));

  // One row's exact payload is an ordinary full read around its sequence.
  const full = await read({
    includeTypes: ["agent.toolCall.output"],
    after: 2,
    before: 4,
    direction: "after",
    limit: 1,
    payloadMode: "full",
  });
  expect(full.events).toHaveLength(1);
  expect(full.fullPayloadsExact).toBe(true);
  expect((full.events[0]!.payload as Record<string, unknown>).output).toBe(longOutput);
}, 120_000);

test("previews let one step page hold many large outputs", async () => {
  const rows = Array.from({ length: 40 }, (_, index) => ({
    sequence: index + 1,
    type: "agent.toolCall.output",
    payload: { id: `c${index}`, output: `${index}:${"o".repeat(60_000)}` },
  }));
  const { read } = await seed(rows);

  const exact = await read(stepRead);
  expect(exact.hasMore).toBe(true);
  expect(exact.truncatedBy).toBe("bytes");
  expect(exact.events.length).toBeLessThan(20);

  const previewed = await read({ ...stepRead, toolOutputPreview: true });
  expect(previewed.events).toHaveLength(40);
  expect(previewed.hasMore).toBe(false);
  expect(previewed.bytes).toBeLessThan(40 * 3_000);

  // The planned (metadata) path used by larger reads bounds them the same way.
  const planned = await read({ ...stepRead, limit: 1_000, toolOutputPreview: true });
  expect(planned.events).toHaveLength(40);
  expect(planned.hasMore).toBe(false);
}, 120_000);

test("wide or deep structured outputs go straight to a bounded text preview", async () => {
  const items = Array.from({ length: 20_000 }, (_, index) => ({
    id: index,
    title: `row ${index}`,
  }));
  const wideObject = Object.fromEntries(
    Array.from({ length: 40 }, (_, index) => [`key${index}`, "v".repeat(500)]),
  );
  const deep = { a: { b: { c: { d: "deep ".repeat(5_000) } } } };
  const multibyte = `${"æøå 🙂\n".repeat(3_000)}end`;
  const mcpJson = JSON.stringify({ isError: true, rows: Array.from({ length: 400 }, (_, i) => i) });
  const { read } = await seed([
    {
      sequence: 1,
      type: "agent.toolCall.output",
      payload: { id: "w1", toolName: "search", output: { content: items } },
    },
    { sequence: 2, type: "agent.toolCall.output", payload: { id: "w2", output: wideObject } },
    { sequence: 3, type: "agent.toolCall.output", payload: { id: "w3", output: deep } },
    { sequence: 4, type: "agent.toolCall.output", payload: { id: "w4", output: multibyte } },
    {
      sequence: 5,
      type: "agent.toolCall.output",
      payload: {
        id: "w5",
        error: "command failed: exit 2",
        output: { content: [{ type: "text", text: `${mcpJson}${" ".repeat(6_000)}` }] },
      },
    },
    // Wide but within the ceiling: exact, without a preview fact.
    {
      sequence: 6,
      type: "agent.toolCall.output",
      payload: { id: "w6", output: Array.from({ length: 600 }, (_, i) => `item ${i}`) },
    },
  ]);
  const page = await read({ ...stepRead, toolOutputPreview: true });
  const payload = (sequence: number) =>
    page.events.find((event) => event.sequence === sequence)!.payload as Record<string, any>;

  const wide = payload(1);
  expect(wide.outputPreview.shape).toBe("text");
  expect(wide.toolName).toBe("search");
  expect(wide.output.startsWith('{"content": [{"id": 0')).toBe(true);
  expect(wide.output).toContain("characters omitted from this preview");
  expect(wide.outputPreview.originalBytes).toBeGreaterThan(400_000);
  expect(JSON.stringify(page.events)).not.toContain("opengeni:tool-output-preview:too-wide");

  expect(payload(2).outputPreview.shape).toBe("text");
  // Below the walked depth, containers are kept whole: too large, so text.
  expect(payload(3).outputPreview.shape).toBe("text");

  // Multibyte strings are cut on characters, not bytes.
  const cut = payload(4);
  expect(cut.outputPreview.shape).toBe("structured");
  expect(cut.output.startsWith("æøå 🙂")).toBe(true);
  expect(cut.output.endsWith("æøå 🙂\nend")).toBe(true);
  expect(cut.output).not.toContain("\uFFFD");

  // JSON text says how the call went, so it is never cut.
  const failed = payload(5);
  expect(failed.error).toBe("command failed: exit 2");
  expect(failed.outputPreview).toBeUndefined();
  expect(failed.output.content[0].text).toBe(`${mcpJson}${" ".repeat(6_000)}`);

  expect(payload(6).output).toHaveLength(600);
  expect(payload(6).outputPreview).toBeUndefined();

  for (const event of page.events) {
    expect(bytes(event.payload)).toBeLessThanOrEqual(SESSION_EVENT_TOOL_OUTPUT_PREVIEW_MAX_BYTES);
  }
}, 120_000);

test("a previewed page also bounds the source bytes it projects", async () => {
  // Legacy rows far above the write bound: each counts a sixteenth of its
  // source, so one page walks at most about 16 MiB of source payloads.
  const rows = Array.from({ length: 24 }, (_, index) => ({
    sequence: index + 1,
    type: "agent.toolCall.output",
    payload: { id: `l${index}`, output: `${index}:${"L".repeat(1_600_000)}` },
  }));
  const { read } = await seed(rows);
  for (const options of [
    { ...stepRead, toolOutputPreview: true },
    { ...stepRead, limit: 1_000, toolOutputPreview: true },
  ] satisfies ListSessionEventPageOptions[]) {
    const page = await read(options);
    expect(page.events.length).toBeGreaterThan(1);
    expect(page.events.length).toBeLessThan(12);
    expect(page.hasMore).toBe(true);
    expect(page.truncatedBy).toBe("bytes");
    for (const event of page.events) {
      expect((event.payload as Record<string, any>).outputPreview.shape).toBe("structured");
    }
  }
}, 180_000);

test("a preview never shows part of a credential", async () => {
  const token = `ghp_${"A1b2C3d4".repeat(5)}`;
  // One token lies across the end of the head, another across the start of the tail.
  const end = `${" z".repeat(240)}\nlast line`;
  const output = `${"x".repeat(1_000)} ${token} ${"y ".repeat(3_000)}\nAuthorization: Bearer ${token}${end}`;
  expect(output.length - 512).toBeGreaterThan(output.lastIndexOf(token));
  expect(end.length).toBeLessThan(512);

  const key = `-----BEGIN PRIVATE KEY-----\n${`${"Mk9".repeat(21)}\n`.repeat(60)}-----END PRIVATE KEY-----`;
  const { read } = await seed([
    { sequence: 1, type: "agent.toolCall.output", payload: { id: "k1", output } },
    { sequence: 2, type: "agent.toolCall.output", payload: { id: "k2", output: `key:\n${key}` } },
    // One line without a break: only its head is shown.
    {
      sequence: 3,
      type: "agent.toolCall.output",
      payload: { id: "k3", output: `start ${"w ".repeat(4_000)}password: hunter2` },
    },
  ]);
  const page = await read({ ...stepRead, toolOutputPreview: true });
  const [straddled, privateKey, line] = page.events.map(
    (event) => event.payload as Record<string, any>,
  );
  expect(straddled!.outputPreview.shape).toBe("structured");
  expect(straddled!.output).not.toContain("ghp_");
  expect(straddled!.output).not.toContain(token.slice(-12));
  expect(straddled!.output.endsWith("…\nlast line")).toBe(true);
  // A key is hidden only when it is whole, so its output is not cut.
  expect(privateKey!.outputPreview).toBeUndefined();
  expect(privateKey!.output).toBe(`key:\n${key}`);
  expect(line!.output.startsWith("start w w")).toBe(true);
  expect(line!.output).not.toContain("hunter2");
}, 120_000);

test("JSON results keep their exact text and are planned at their size", async () => {
  const json = JSON.stringify({ ok: false, rows: Array.from({ length: 9_000 }, (_, i) => i) });
  const outputs = [
    json,
    { type: "text", text: json },
    [{ type: "text", text: `\n ${json}` }],
    { isError: true, content: [{ type: "text", text: json }] },
  ];
  const { read } = await seed(
    Array.from({ length: 40 }, (_, index) => ({
      sequence: index + 1,
      type: "agent.toolCall.output",
      payload: { id: `j${index}`, output: outputs[index % outputs.length] },
    })),
  );
  for (const limit of [40, 1_000]) {
    const exact = await read({ ...stepRead, limit });
    const previewed = await read({ ...stepRead, limit, toolOutputPreview: true });
    expect(previewed.events).toEqual(exact.events);
    expect(previewed.hasMore).toBe(true);
    expect(previewed.fullPayloadsExact).toBe(true);
  }
}, 120_000);
