import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createAttemptToolEnvironment } from "@opengeni/codemode";
import type { ModelContextSnapshot } from "@opengeni/contracts";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { and, eq, sql } from "drizzle-orm";
import {
  bootstrapWorkspace,
  canonicalJsonForContentDigest,
  chunkTextByContent,
  claimSessionWorkForAttempt,
  createDb,
  createSession,
  digestContentValue,
  encodeModelContextSnapshotContent,
  compactLegacySessionContent,
  compactSessionContentRow,
  getAttemptToolCatalog,
  getLatestSessionModelContext,
  hydrateModelContextSnapshotFromValues,
  initializeSessionStartAtomically,
  ModelContextSnapshotContentCache,
  persistAttemptToolCatalog,
  persistModelContextSnapshot,
  writeSessionContentBlobs,
  withRlsContext,
} from "../src";
import { rawRows } from "../src/database";
import { redactJsonValue, secretRedactionMarker } from "../src/session-secret-redaction-text";
import * as schema from "../src/schema";

describe("session content codec", () => {
  test("digests are independent of object key order", () => {
    const left = { b: [1, { y: 2, x: "z" }], a: null };
    const right = { a: null, b: [1, { x: "z", y: 2 }] };
    expect(canonicalJsonForContentDigest(left)).toBe(canonicalJsonForContentDigest(right));
    expect(digestContentValue(left)).toBe(digestContentValue(right));
    expect(digestContentValue([1, 2])).not.toBe(digestContentValue([2, 1]));
  });

  test("content-defined chunks concatenate exactly and survive appended content", () => {
    let text = "";
    for (let index = 0; index < 4_000; index += 1) {
      text += `{"role":"user","content":"message ${index} ${"x".repeat(index % 97)}"},`;
    }
    const chunks = chunkTextByContent(text);
    expect(chunks.join("")).toBe(text);
    expect(chunks.length).toBeGreaterThan(5);
    expect(Math.max(...chunks.map((chunk) => chunk.length))).toBeLessThanOrEqual(65_536);

    const grown = `${text}{"role":"assistant","content":"a new reply"}`;
    const grownChunks = chunkTextByContent(grown);
    expect(grownChunks.join("")).toBe(grown);
    const shared = new Set(chunks);
    const reused = grownChunks.filter((chunk) => shared.has(chunk)).length;
    expect(reused).toBeGreaterThanOrEqual(chunks.length - 1);
  });

  test("chunk boundaries never split a surrogate pair", () => {
    const text = "😀".repeat(70_000);
    const chunks = chunkTextByContent(text);
    expect(chunks.join("")).toBe(text);
    for (const chunk of chunks) {
      // In Unicode mode a well-formed pair is one code point; \p{Cs} matches only lone halves.
      expect(/\p{Cs}/u.test(chunk)).toBe(false);
    }
  });

  test("a growing request body keeps the chunks that hold its earlier items", () => {
    // A Responses body: the conversation grows in the middle, before `tools`.
    const words = "the a session snapshot request model tool result output reads file line value \
chunk blob body item store write update build test check change error path type name"
      .split(" ")
      .filter(Boolean);
    let seed = 7;
    const prose = (length: number) => {
      let text = "";
      while (text.length < length) {
        seed = (seed * 1_103_515_245 + 12_345) >>> 0;
        text += `${words[seed % words.length]}${seed % 11 === 0 ? ".\n" : " "}`;
      }
      return text;
    };
    const tools = JSON.stringify(
      Array.from({ length: 30 }, (_, index) => ({
        type: "function",
        name: `tool_${index}`,
        description: prose(600),
      })),
    );
    const instructions = prose(20_000);
    const items: string[] = [];
    let previous = new Set<string>();
    let appended = 0;
    let written = 0;
    for (let request = 0; request < 120; request += 1) {
      const item = JSON.stringify({
        type: "function_call_output",
        output: prose(1_000 + (request % 5) * 1_000),
      });
      items.push(item);
      appended += item.length + 1;
      const body = `{"model":"m","instructions":${JSON.stringify(instructions)},"input":[${items.join(
        ",",
      )}],"include":[],"tools":${tools},"stream":true}`;
      const chunks = chunkTextByContent(body);
      expect(chunks.join("")).toBe(body);
      if (request > 0) {
        for (const chunk of chunks) if (!previous.has(chunk)) written += chunk.length;
      }
      previous = new Set(chunks);
    }
    // Each request stores little more than its new item. A plain rolling-hash
    // pass replaced the chunk around the end of `input` every time instead:
    // about ten times the new content.
    expect(written / appended).toBeLessThan(3);
  });

  test("snapshot encoding externalizes the repeated prefix and request body", () => {
    const snapshot = snapshotFixture(1, "body ".repeat(5_000));
    const encoded = encodeModelContextSnapshotContent(snapshot);
    expect(encoded.stored.instructions).toBe("");
    expect(encoded.stored.layers).toEqual([]);
    expect(encoded.stored.tools).toEqual([]);
    expect(encoded.stored.providerRequest?.body).toBeNull();
    expect(encoded.stored.tokens).toEqual(snapshot.tokens);
    expect(encoded.refs.body?.length).toBeGreaterThan(0);
    expect(encoded.blobs.get(encoded.refs.instructions)).toBe(snapshot.instructions);
  });

  test("a field located in its request body hydrates to the exact value", () => {
    const tool: ModelContextSnapshot["tools"][number] = {
      name: "search",
      type: "function",
      visibility: "eager",
      description: "Search the docs",
      schema: { type: "object", properties: { query: { type: "string" } } },
      utf8Bytes: 120,
      estimatedTokens: 30,
    };
    const instructions = "Stable prefix. ".repeat(50) + "Tail.";
    const body = JSON.stringify({
      model: "claude",
      system: [
        { type: "text", text: "Stable prefix. ".repeat(50), cache_control: { type: "ephemeral" } },
        { type: "text", text: "Tail." },
      ],
      messages: [{ role: "user", content: "hi" }],
      tools: [{ name: "search", description: tool.description, input_schema: tool.schema }],
    });
    const snapshot = { ...snapshotFixture(1, body), instructions, tools: [tool] };
    const encoded = encodeModelContextSnapshotContent(snapshot);
    const instructionsField = {
      concat: [
        ["system", 0, "text"],
        ["system", 1, "text"],
      ],
    };
    const toolsField = {
      value: [{ ...tool, description: null, schema: null }],
      splices: [
        [
          [0, "description"],
          ["tools", 0, "description"],
        ],
        [
          [0, "schema"],
          ["tools", 0, "input_schema"],
        ],
      ],
    };
    const values = new Map<string, unknown>(encoded.blobs);
    const refs = {
      ...encoded.refs,
      instructions: digestContentValue(instructionsField),
      tools: digestContentValue(toolsField),
      bodyFields: ["instructions", "tools"],
    };
    values.set(refs.instructions, instructionsField);
    values.set(refs.tools, toolsField);

    const hydrated = hydrateModelContextSnapshotFromValues(encoded.stored, refs, values);
    expect(hydrated).toEqual(snapshot);
    expect(JSON.stringify(hydrated)).toBe(JSON.stringify(snapshot));
    // The shared blob value is a template, never filled in place.
    expect(toolsField.value[0]!.description).toBeNull();
    expect(hydrateModelContextSnapshotFromValues(encoded.stored, refs, values)).toEqual(snapshot);

    // Rows without body fields read exactly as before.
    expect(hydrateModelContextSnapshotFromValues(encoded.stored, encoded.refs, values)).toEqual(
      snapshot,
    );
  });

  test("a malformed body field or body-field refs fail closed", () => {
    const body = JSON.stringify({ system: "Instructions.", tools: [] });
    const encoded = encodeModelContextSnapshotContent(snapshotFixture(1, body));
    const read = (field: unknown, refs: Record<string, unknown> = {}) => {
      const values = new Map<string, unknown>(encoded.blobs);
      values.set("field", field);
      return hydrateModelContextSnapshotFromValues(
        encoded.stored,
        { ...encoded.refs, instructions: "field", bodyFields: ["instructions"], ...refs },
        values,
      );
    };
    expect((read({ concat: [["system"]] }) as ModelContextSnapshot).instructions).toBe(
      "Instructions.",
    );
    expect(() => read({ concat: [["missing"]] })).toThrow("Invalid model context body field");
    expect(() => read({ concat: [["tools"]] })).toThrow("Invalid model context body field");
    expect(() => read({ value: {}, splices: [[["absent"], ["system"]]] })).toThrow(
      "Invalid model context body field",
    );
    expect(() => read({ value: [], splices: [[[0], ["system"]]] })).toThrow(
      "Invalid model context body field",
    );
    expect(() => read("Instructions.")).toThrow("Invalid model context body field");
    expect(() => read({ concat: [["system"]] }, { bodyFields: ["unknown"] })).toThrow(
      "Invalid snapshot content refs",
    );
    expect(() =>
      read({ concat: [["system"]] }, { bodyFields: ["instructions", "instructions"] }),
    ).toThrow("Invalid snapshot content refs");
    expect(() => read({ concat: [["system"]] }, { body: null })).toThrow(
      "Invalid snapshot content refs",
    );
  });

  test("an Anthropic snapshot stores where its body holds the instructions and tools", () => {
    const { snapshot } = anthropicSnapshot(1, "hi");
    const encoded = encodeModelContextSnapshotContent(snapshot);
    expect(encoded.refs.bodyFields).toEqual(["instructions", "tools"]);
    expect(encoded.blobs.get(encoded.refs.instructions)).toEqual({
      concat: [
        ["system", 0, "text"],
        ["system", 1, "text"],
      ],
    });
    // The tool template keeps everything but the text the body holds.
    const tools = encoded.blobs.get(encoded.refs.tools) as {
      value: Array<Record<string, unknown>>;
    };
    expect(tools.value.map((tool) => [tool.name, tool.description, tool.schema])).toEqual([
      ["search", null, null],
      ["fetch", null, null],
    ]);
    // The instructions and tools are stored once (in the body), not twice.
    const fieldBytes = (refs: typeof encoded.refs, blobs: ReadonlyMap<string, unknown>) =>
      Buffer.byteLength(
        JSON.stringify([blobs.get(refs.instructions), blobs.get(refs.tools)]),
        "utf8",
      );
    const asValues = encodeModelContextSnapshotContent({
      ...snapshot,
      providerRequest: { ...snapshot.providerRequest!, body: "{}" },
    });
    expect(fieldBytes(encoded.refs, encoded.blobs) * 20).toBeLessThan(
      fieldBytes(asValues.refs, asValues.blobs),
    );
    const hydrated = hydrateModelContextSnapshotFromValues(
      encoded.stored,
      encoded.refs,
      encoded.blobs,
    );
    expect(hydrated).toEqual(snapshot);
    expect(canonicalJsonForContentDigest(hydrated)).toBe(canonicalJsonForContentDigest(snapshot));
  });

  test("a field the body does not hold exactly keeps storing its value", () => {
    const { snapshot, body } = anthropicSnapshot(1, "hi");
    const parsed = JSON.parse(body) as {
      system: Array<{ text: string }>;
      tools: Array<Record<string, unknown>>;
    };
    const encode = (
      change: (copy: typeof parsed) => void,
      edit?: Partial<ModelContextSnapshot>,
    ) => {
      const copy = structuredClone(parsed);
      change(copy);
      const changed: ModelContextSnapshot = {
        ...snapshot,
        ...edit,
        providerRequest: { ...snapshot.providerRequest!, body: JSON.stringify(copy) },
      };
      return { ...encodeModelContextSnapshotContent(changed), changed };
    };
    // Different instructions text: only the tools are located.
    const instructions = encode((copy) => {
      copy.system[1]!.text = "Another tail.";
    });
    expect(instructions.refs.bodyFields).toEqual(["tools"]);
    expect(instructions.blobs.get(instructions.refs.instructions)).toBe(snapshot.instructions);
    // A renamed or missing tool: the tools are stored as values.
    const renamed = encode((copy) => {
      copy.tools[1]!.name = "other";
    });
    expect(renamed.refs.bodyFields).toEqual(["instructions"]);
    expect(renamed.blobs.get(renamed.refs.tools)).toEqual(snapshot.tools);
    const missing = encode((copy) => {
      copy.tools.pop();
    });
    expect(missing.refs.bodyFields).toEqual(["instructions"]);
    // Only what matches is spliced; a different description stays in the template.
    const description = encode((copy) => {
      copy.tools[0]!.description = "Changed";
    });
    const template = description.blobs.get(description.refs.tools) as {
      value: Array<Record<string, unknown>>;
    };
    expect(template.value[0]!.description).toBe(snapshot.tools[0]!.description);
    expect(template.value[0]!.schema).toBeNull();
    expect(
      hydrateModelContextSnapshotFromValues(
        description.stored,
        description.refs,
        description.blobs,
      ),
    ).toEqual(description.changed);
    // A body that is not an object, and a body that owns its instructions
    // (Responses: empty snapshot fields), store every field as before.
    const notJson = encodeModelContextSnapshotContent({
      ...snapshot,
      providerRequest: { ...snapshot.providerRequest!, body: "not json" },
    });
    expect(notJson.refs.bodyFields).toBeUndefined();
    const responses = encode(() => undefined, { instructions: "", tools: [] });
    expect(responses.refs.bodyFields).toBeUndefined();
  });

  test("only a body that JSON.parse reads as an object gets body fields, cached or not", () => {
    const { snapshot: original, body } = anthropicSnapshot(1, "token 123456789012 ok");
    // The released reader parses the whole body; this is exactly what it does.
    const releasedReaderParses = (text: string) => {
      try {
        JSON.parse(text);
        return true;
      } catch {
        return false;
      }
    };
    const marker = secretRedactionMarker("secret");
    const withNumber = body.replace('"max_tokens":1024', '"max_tokens":123456789012');
    // A scrub rewrites the number in the body text to a bare marker.
    const scrubbed = redactJsonValue(
      { ...original, providerRequest: { ...original.providerRequest!, body: withNumber } },
      [{ marker, redact: (text) => text.replaceAll("123456789012", marker) }],
    );
    expect(scrubbed.matches).toBeGreaterThan(0);
    expect(scrubbed.value.providerRequest!.body).toContain(`"max_tokens":${marker}`);
    const cases: Array<[string, ModelContextSnapshot, boolean]> = [
      ["valid", original, true],
      ["trailing whitespace", withBody(original, `${body}\n `), true],
      ["truncated", withBody(original, body.slice(0, -1)), false],
      ["trailing bytes", withBody(original, `${body}x`), false],
      ["a second value", withBody(original, `${body}{}`), false],
      ["garbage in a message", withBody(original, body.replace('ok"}]', 'ok"},]')), false],
      ["bare redaction marker", scrubbed.value, false],
      // Before the arrays the next body could otherwise be checked from.
      [
        "garbage before the arrays",
        withBody(original, body.replace('1024,"system"', '1024x,"system"')),
        false,
      ],
      [
        "a changed number before the arrays",
        withBody(original, body.replace('1024,"system"', '2048,"system"')),
        true,
      ],
    ];
    for (const [name, snapshot, located] of cases) {
      const text = snapshot.providerRequest!.body!;
      expect([name, releasedReaderParses(text)]).toEqual([name, located]);
      const uncached = encodeModelContextSnapshotContent(snapshot);
      // A cache that just encoded the valid body checks this one from it.
      const cache = new ModelContextSnapshotContentCache();
      encodeModelContextSnapshotContent(original, cache);
      const cached = encodeModelContextSnapshotContent(snapshot, cache);
      expect([name, cached.refs]).toEqual([name, uncached.refs]);
      expect([name, uncached.refs.bodyFields]).toEqual([
        name,
        located ? ["instructions", "tools"] : undefined,
      ]);
      expect(
        hydrateModelContextSnapshotFromValues(uncached.stored, uncached.refs, uncached.blobs),
      ).toEqual(snapshot);
    }
  });

  test("body members are read as JSON.parse reads them: escaped and repeated keys", () => {
    const { snapshot, body } = anthropicSnapshot(1, "hi");
    const parsed = JSON.parse(body) as Record<string, unknown>;
    const system = JSON.stringify(parsed.system);
    const tools = JSON.stringify(parsed.tools);
    const encode = (text: string) => {
      const value = withBody(snapshot, text);
      const uncached = encodeModelContextSnapshotContent(value);
      const cache = new ModelContextSnapshotContentCache();
      encodeModelContextSnapshotContent(snapshot, cache);
      expect(encodeModelContextSnapshotContent(value, cache).refs).toEqual(uncached.refs);
      expect(
        hydrateModelContextSnapshotFromValues(uncached.stored, uncached.refs, uncached.blobs),
      ).toEqual(value);
      return uncached.refs.bodyFields;
    };
    // An escaped key is the same key; the last of a repeated key is the value.
    expect(
      encode(
        `{"model":"m","\\u0073ystem":${system},"tools":"stale","tools":${tools},"messages":[]}`,
      ),
    ).toEqual(["instructions", "tools"]);
    expect(encode(`{"system":${system},"tools":${tools},"system":"Other.","messages":[]}`)).toEqual(
      ["tools"],
    );
    // A nested `system` is not the body's.
    expect(encode(`{"messages":[{"system":${system}}],"tools":${tools}}`)).toEqual(["tools"]);
  });

  test("a cached body that drops items after a shared separator is refused", () => {
    const { snapshot, body } = anthropicSnapshot(1, "hi");
    // Many short items, so a sealed chunk of the body ends right after a `,`.
    // The runtime's member order: the history first, then `system` and `tools`.
    const items = Array.from({ length: 40_000 }, (_, index) => String(index % 10)).join(",");
    const parsed = JSON.parse(body) as Record<string, unknown>;
    const previous = `{"model":"claude","max_tokens":1024,"messages":[${items}],"stream":true,"system":${JSON.stringify(parsed.system)},"tools":${JSON.stringify(parsed.tools)}}`;
    expect(previous).not.toBe(body);
    const chunks = chunkTextByContent(previous);
    let offset = 0;
    let cut = -1;
    for (const chunk of chunks.slice(0, -1)) {
      offset += chunk.length;
      if (previous[offset - 1] === "," && previous.indexOf("]", offset) > offset + 10) {
        cut = offset;
        break;
      }
    }
    expect(cut).toBeGreaterThan(0);
    // Keep that `,` and drop every item after it: `[..., ]` is not JSON.
    const dangling = `${previous.slice(0, cut)}${previous.slice(previous.indexOf("]", cut))}`;
    expect(() => JSON.parse(dangling)).toThrow();
    const cache = new ModelContextSnapshotContentCache();
    expect(
      encodeModelContextSnapshotContent(withBody(snapshot, previous), cache).refs.bodyFields,
    ).toEqual(["instructions", "tools"]);
    const refused = encodeModelContextSnapshotContent(withBody(snapshot, dangling), cache);
    expect(refused.refs.bodyFields).toBeUndefined();
    expect(refused.refs).toEqual(
      encodeModelContextSnapshotContent(withBody(snapshot, dangling)).refs,
    );
  });
});

function withBody(snapshot: ModelContextSnapshot, body: string): ModelContextSnapshot {
  return { ...snapshot, providerRequest: { ...snapshot.providerRequest!, body } };
}

let available = true;
let shared: SharedTestDatabase | null = null;
let client: ReturnType<typeof createDb>;

beforeAll(async () => {
  shared = await acquireSharedTestDatabase("session-content-blobs");
  if (!shared) {
    available = false;
    console.warn("[session-content-blobs] postgres unavailable, skipping");
    return;
  }
  client = createDb(shared.appUrl);
}, 180_000);

afterAll(async () => {
  await client?.close().catch(() => undefined);
  await shared?.release();
});

async function fixture() {
  const suffix = crypto.randomUUID();
  const access = await bootstrapWorkspace(client.db, {
    accountExternalSource: "test",
    accountExternalId: `content-account-${suffix}`,
    accountName: "Session content test",
    workspaceExternalSource: "test",
    workspaceExternalId: `content-workspace-${suffix}`,
    workspaceName: "Session content test",
    subjectId: `content-subject-${suffix}`,
  });
  const grant = access.workspaceGrants[0]!;
  const session = await createSession(client.db, {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId!,
    initialMessage: "initial",
    resources: [],
    metadata: {},
    model: "scripted-model",
    reasoningEffort: "medium" as const,
    latencyMode: "standard" as const,
    sandboxBackend: "none",
  });
  const started = await initializeSessionStartAtomically(client.db, {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId!,
    sessionId: session.id,
    reasoningEffortFallback: "low",
    createdEventPayload: {},
  });
  if (!started.turn) throw new Error("initial turn was not created");
  const attemptId = crypto.randomUUID();
  const claimed = await claimSessionWorkForAttempt(client.db, grant.workspaceId!, {
    sessionId: session.id,
    workflowId: `session-${session.id}`,
    workflowRunId: crypto.randomUUID(),
    dispatchId: crypto.randomUUID(),
    attemptId,
    trigger: { kind: "next" },
  });
  if (claimed.action !== "claimed") throw new Error(`claim failed: ${claimed.reason}`);
  return {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId!,
    sessionId: session.id,
    turnId: claimed.turn.id,
    attemptId,
    executionGeneration: claimed.turn.executionGeneration,
  };
}

function snapshotFixture(requestIndex: number, body: string): ModelContextSnapshot {
  return {
    version: 1,
    capturedAt: new Date(Date.UTC(2026, 9, 8, 12, 0, requestIndex)).toISOString(),
    source: "model_request",
    requestIndex,
    instructions: "You are a careful assistant. ".repeat(200),
    providerRequest: {
      provider: "openai",
      body,
      parts: [{ key: "input", estimatedTokens: 10, utf8Bytes: body.length }],
    },
    layers: [
      {
        id: "persona_and_core",
        title: "Core",
        content: "Core instructions. ".repeat(100),
        utf8Bytes: 1_900,
        estimatedTokens: 400,
      },
    ],
    tools: [
      {
        name: "search",
        type: "function",
        visibility: "eager",
        description: "Search the docs",
        schema: { type: "object", properties: { query: { type: "string" } } },
        utf8Bytes: 120,
        estimatedTokens: 30,
      },
    ],
    skills: [],
    tokens: { instructions: 400, tools: 30, prefix: 430 },
  };
}

/** Bytes of the session's stored blob values (their JSON text). */
async function blobBytes(scope: Awaited<ReturnType<typeof fixture>>): Promise<number> {
  const [row] = await shared!.admin<{ bytes: string }[]>`
    select coalesce(sum(octet_length(value::text)), 0)::text as bytes
    from session_content_blobs
    where workspace_id = ${scope.workspaceId} and session_id = ${scope.sessionId}`;
  return Number(row!.bytes);
}

/**
 * A native Anthropic Messages request as the runtime captures it: the
 * instructions split into a cached prefix and a tail, and each tool's
 * description and schema in the body.
 */
function anthropicSnapshot(
  requestIndex: number,
  conversation: string,
): { snapshot: ModelContextSnapshot; body: string } {
  const prefix = "You are a careful assistant who reads the docs first. ".repeat(300);
  const tail = "Today is a weekday.";
  const tools = ["search", "fetch"].map((name) => ({
    name,
    description: `Use ${name} to look things up in the documentation. `.repeat(80),
    input_schema: {
      type: "object",
      properties: { query: { type: "string", description: `What to ${name}. `.repeat(40) } },
      required: ["query"],
    },
  }));
  const body = JSON.stringify({
    model: "claude",
    max_tokens: 1024,
    system: [
      { type: "text", text: prefix, cache_control: { type: "ephemeral" } },
      { type: "text", text: tail },
    ],
    messages: [{ role: "user", content: conversation }],
    tools,
  });
  const snapshot: ModelContextSnapshot = {
    ...snapshotFixture(requestIndex, body),
    instructions: `${prefix}${tail}`,
    layers: [],
    tools: tools.map((tool) => ({
      name: tool.name,
      type: "function",
      visibility: "eager",
      description: tool.description,
      schema: tool.input_schema,
      utf8Bytes: Buffer.byteLength(JSON.stringify(tool), "utf8"),
      estimatedTokens: 300,
    })),
  };
  snapshot.providerRequest = { ...snapshot.providerRequest!, provider: "anthropic" };
  return { snapshot, body };
}

async function blobCount(scope: Awaited<ReturnType<typeof fixture>>): Promise<number> {
  return await withRlsContext(
    client.db,
    { accountId: scope.accountId, workspaceId: scope.workspaceId },
    async (scopedDb) => {
      const [row] = await scopedDb
        .select({ count: sql<number>`count(*)::int` })
        .from(schema.sessionContentBlobs)
        .where(
          and(
            eq(schema.sessionContentBlobs.workspaceId, scope.workspaceId),
            eq(schema.sessionContentBlobs.sessionId, scope.sessionId),
          ),
        );
      return row!.count;
    },
  );
}

describe("session content blobs in PostgreSQL", () => {
  test("snapshots round-trip exactly and repeated content is stored once", async () => {
    if (!available) return;
    const scope = await fixture();
    let conversation = "";
    for (let index = 0; index < 2_000; index += 1) {
      conversation += `{"type":"message","role":"user","content":"turn ${index}"},`;
    }
    const first = snapshotFixture(1, `{"input":[${conversation}]}`);
    await persistModelContextSnapshot(client.db, { ...scope, snapshot: first });
    const afterFirst = await blobCount(scope);
    expect((await getLatestSessionModelContext(client.db, scope)).snapshot).toEqual(first);

    const second = snapshotFixture(
      2,
      `{"input":[${conversation}{"type":"message","role":"assistant","content":"done"}]}`,
    );
    await persistModelContextSnapshot(client.db, { ...scope, snapshot: second });
    expect((await getLatestSessionModelContext(client.db, scope)).snapshot).toEqual(second);
    // Only the changed tail of the body is new; instructions, layers and tools repeat.
    expect((await blobCount(scope)) - afterFirst).toBeLessThanOrEqual(2);

    const [stored] = await withRlsContext(
      client.db,
      { accountId: scope.accountId, workspaceId: scope.workspaceId },
      async (scopedDb) =>
        await scopedDb
          .select({
            snapshot: schema.sessionAttemptModelContextSnapshots.snapshot,
            contentRefs: schema.sessionAttemptModelContextSnapshots.contentRefs,
          })
          .from(schema.sessionAttemptModelContextSnapshots)
          .where(eq(schema.sessionAttemptModelContextSnapshots.attemptId, scope.attemptId)),
    );
    expect(stored!.contentRefs).not.toBeNull();
    expect(stored!.snapshot.instructions).toBe("");
    expect(stored!.snapshot.providerRequest?.body).toBeNull();
  });

  test("Anthropic snapshots round-trip exactly without a second copy of instructions and tools", async () => {
    if (!available) return;
    const located = await fixture();
    const asValues = await fixture();
    const requests = [1, 2, 3].map((index) =>
      anthropicSnapshot(index, `question ${index} `.repeat(200)),
    );
    for (const { snapshot } of requests) {
      await persistModelContextSnapshot(client.db, { ...located, snapshot });
      expect((await getLatestSessionModelContext(client.db, located)).snapshot).toEqual(snapshot);
      // The same requests with the fields stored as values (a body that does
      // not hold them), for comparison.
      const parsed = JSON.parse(snapshot.providerRequest!.body!) as Record<string, unknown>;
      const body = JSON.stringify({ ...parsed, system: "Other.", tools: [] });
      await persistModelContextSnapshot(client.db, {
        ...asValues,
        snapshot: { ...snapshot, providerRequest: { ...snapshot.providerRequest!, body } },
      });
    }
    const [refs] = await shared!.admin<{ refs: { bodyFields?: string[] } }[]>`
      select content_refs as refs from session_attempt_model_context_snapshots
      where attempt_id = ${located.attemptId}`;
    expect(refs!.refs.bodyFields).toEqual(["instructions", "tools"]);
    // No stored blob is a second copy of the instructions or tools.
    const { instructions, tools } = requests[0]!.snapshot;
    const [copies] = await shared!.admin<{ count: string }[]>`
      select count(*)::text as count from session_content_blobs
      where workspace_id = ${located.workspaceId} and session_id = ${located.sessionId}
        and (value = ${shared!.admin.json(instructions)}::jsonb
          or value = ${shared!.admin.json(tools as never)}::jsonb)`;
    expect(Number(copies!.count)).toBe(0);
    // The located session stores little beyond the distinct body chunks; the
    // comparison session stores the instructions and tools as values too.
    const chunks = new Set(
      requests.flatMap(({ snapshot }) => chunkTextByContent(snapshot.providerRequest!.body!)),
    );
    const chunkBytes = [...chunks].reduce(
      (total, chunk) => total + Buffer.byteLength(JSON.stringify(chunk), "utf8"),
      0,
    );
    const fields = Buffer.byteLength(JSON.stringify([instructions, tools]), "utf8");
    expect(await blobBytes(located)).toBeLessThan(chunkBytes + fields * 0.2);
    const [valueCopies] = await shared!.admin<{ count: string }[]>`
      select count(*)::text as count from session_content_blobs
      where workspace_id = ${asValues.workspaceId} and session_id = ${asValues.sessionId}
        and value = ${shared!.admin.json(instructions)}::jsonb`;
    expect(Number(valueCopies!.count)).toBe(1);
  });

  test("a string that is itself JSON round-trips as the same text", async () => {
    if (!available) return;
    const scope = await fixture();
    // A body short enough to be one chunk is a whole JSON document; it must
    // come back as the text that was sent, not as the object it spells.
    const body = JSON.stringify({ model: "claude", system: [{ type: "text", text: "hi" }] });
    expect(chunkTextByContent(body)).toEqual([body]);
    const snapshot = { ...snapshotFixture(1, body), instructions: '{"looks":"like json"}' };
    await persistModelContextSnapshot(client.db, { ...scope, snapshot });
    const read = (await getLatestSessionModelContext(client.db, scope)).snapshot;
    expect(read?.providerRequest?.body).toBe(body);
    expect(read?.instructions).toBe('{"looks":"like json"}');
    expect(read).toEqual(snapshot);
  });

  test("legacy inline snapshots remain readable", async () => {
    if (!available) return;
    const scope = await fixture();
    const legacy = snapshotFixture(1, '{"input":[]}');
    await withRlsContext(
      client.db,
      { accountId: scope.accountId, workspaceId: scope.workspaceId },
      async (scopedDb) =>
        await scopedDb.insert(schema.sessionAttemptModelContextSnapshots).values({
          attemptId: scope.attemptId,
          accountId: scope.accountId,
          workspaceId: scope.workspaceId,
          sessionId: scope.sessionId,
          turnId: scope.turnId,
          executionGeneration: scope.executionGeneration,
          requestIndex: 1,
          capturedAt: new Date(legacy.capturedAt),
          snapshot: legacy,
          createdAt: new Date(legacy.capturedAt),
          updatedAt: new Date(legacy.capturedAt),
        }),
    );
    expect((await getLatestSessionModelContext(client.db, scope)).snapshot).toEqual(legacy);
    expect(await blobCount(scope)).toBe(0);
  });

  test("tool catalogs store entries by reference and hydrate exactly", async () => {
    if (!available) return;
    const scope = await fixture();
    const catalog = createAttemptToolEnvironment({
      scope,
      generation: 1,
      createdAt: new Date("2026-10-08T12:00:00.000Z"),
      definitions: ["search", "fetch", "summarize"].map((toolName) => ({
        identity: { serverId: "docs", toolName },
        modelName: `docs__${toolName}`,
        description: `Run ${toolName} `.repeat(50),
        inputSchema: { type: "object", additionalProperties: true },
        source: "docs" as const,
        approval: "none" as const,
        execute: async () => ({ content: [] }),
      })),
    }).catalog;
    expect(await persistAttemptToolCatalog(client.db, catalog)).toEqual(catalog);
    expect(await getAttemptToolCatalog(client.db, scope)).toEqual(catalog);
    expect(await blobCount(scope)).toBe(3);

    const [stored] = await withRlsContext(
      client.db,
      { accountId: scope.accountId, workspaceId: scope.workspaceId },
      async (scopedDb) =>
        await scopedDb
          .select({
            catalog: schema.sessionAttemptToolCatalogs.catalog,
            contentRefs: schema.sessionAttemptToolCatalogs.contentRefs,
          })
          .from(schema.sessionAttemptToolCatalogs)
          .where(eq(schema.sessionAttemptToolCatalogs.attemptId, scope.attemptId)),
    );
    expect(stored!.catalog.entries).toEqual([]);
    expect(stored!.contentRefs?.entries).toHaveLength(3);
  });

  test("a fresh tool catalog persist does not read its entries back", async () => {
    if (!available) return;
    const scope = await fixture();
    const catalog = createAttemptToolEnvironment({
      scope,
      generation: 1,
      createdAt: new Date("2026-10-08T12:00:00.000Z"),
      definitions: ["search", "fetch"].map((toolName) => ({
        identity: { serverId: "docs", toolName },
        modelName: `docs__${toolName}`,
        description: `Run ${toolName}`,
        inputSchema: { type: "object", additionalProperties: true },
        source: "docs" as const,
        approval: "none" as const,
        execute: async () => ({ content: [] }),
      })),
    }).catalog;
    const driver = (client.db as unknown as { $client: { options: { debug?: unknown } } }).$client;
    const queries: string[] = [];
    const previous = driver.options.debug;
    driver.options.debug = (_connection: number, query: string) => queries.push(query);
    try {
      expect(await persistAttemptToolCatalog(client.db, catalog)).toEqual(catalog);
    } finally {
      driver.options.debug = previous;
    }
    // Startup path: write the blobs and the row, never select blob values back.
    expect(queries.filter((query) => /select[\s\S]*"value"/i.test(query))).toEqual([]);
    // A replay of the same catalog still loads and verifies the stored row.
    expect(await persistAttemptToolCatalog(client.db, catalog)).toEqual(catalog);
    expect(await getAttemptToolCatalog(client.db, scope)).toEqual(catalog);
  });

  test("blobs are invisible outside their workspace", async () => {
    if (!available) return;
    const scope = await fixture();
    const other = await fixture();
    await persistModelContextSnapshot(client.db, {
      ...scope,
      snapshot: snapshotFixture(1, "x".repeat(10_000)),
    });
    expect(await blobCount(scope)).toBeGreaterThan(0);
    const leaked = await withRlsContext(
      client.db,
      { accountId: other.accountId, workspaceId: other.workspaceId },
      async (scopedDb) =>
        await scopedDb
          .select({ digest: schema.sessionContentBlobs.digest })
          .from(schema.sessionContentBlobs)
          .where(eq(schema.sessionContentBlobs.sessionId, scope.sessionId)),
    );
    expect(leaked).toEqual([]);
  });
});

async function insertLegacyRows(scope: Awaited<ReturnType<typeof fixture>>) {
  const catalog = createAttemptToolEnvironment({
    scope,
    generation: 1,
    createdAt: new Date("2026-10-08T12:00:00.000Z"),
    definitions: ["alpha", "beta"].map((toolName) => ({
      identity: { serverId: "docs", toolName },
      modelName: `docs__${toolName}`,
      description: `Legacy ${toolName}`,
      inputSchema: { type: "object", additionalProperties: true },
      source: "docs" as const,
      approval: "none" as const,
      execute: async () => ({ content: [] }),
    })),
  }).catalog;
  const snapshot = snapshotFixture(1, `{"input":[${'{"role":"user"},'.repeat(3_000)}]}`);
  await withRlsContext(
    client.db,
    { accountId: scope.accountId, workspaceId: scope.workspaceId },
    async (scopedDb) => {
      await scopedDb.insert(schema.sessionAttemptToolCatalogs).values({
        attemptId: scope.attemptId,
        accountId: scope.accountId,
        workspaceId: scope.workspaceId,
        sessionId: scope.sessionId,
        turnId: scope.turnId,
        executionGeneration: scope.executionGeneration,
        catalogVersion: catalog.version,
        generation: catalog.generation,
        digest: catalog.digest,
        catalog,
        createdAt: new Date(catalog.createdAt),
      });
      await scopedDb.insert(schema.sessionAttemptModelContextSnapshots).values({
        attemptId: scope.attemptId,
        accountId: scope.accountId,
        workspaceId: scope.workspaceId,
        sessionId: scope.sessionId,
        turnId: scope.turnId,
        executionGeneration: scope.executionGeneration,
        requestIndex: 1,
        capturedAt: new Date(snapshot.capturedAt),
        snapshot,
        createdAt: new Date(snapshot.capturedAt),
        updatedAt: new Date(snapshot.capturedAt),
      });
    },
  );
  return { catalog, snapshot };
}

async function storedRefs(scope: Awaited<ReturnType<typeof fixture>>) {
  return await withRlsContext(
    client.db,
    { accountId: scope.accountId, workspaceId: scope.workspaceId },
    async (scopedDb) => {
      const [catalog] = await scopedDb
        .select({ refs: schema.sessionAttemptToolCatalogs.contentRefs })
        .from(schema.sessionAttemptToolCatalogs)
        .where(eq(schema.sessionAttemptToolCatalogs.attemptId, scope.attemptId));
      const [snapshot] = await scopedDb
        .select({ refs: schema.sessionAttemptModelContextSnapshots.contentRefs })
        .from(schema.sessionAttemptModelContextSnapshots)
        .where(eq(schema.sessionAttemptModelContextSnapshots.attemptId, scope.attemptId));
      return { catalog: catalog?.refs ?? null, snapshot: snapshot?.refs ?? null };
    },
  );
}

describe("legacy session content compaction", () => {
  test("rewrites legacy rows losslessly across workspaces and is idempotent", async () => {
    if (!available) return;
    const first = await fixture();
    const second = await fixture();
    const firstLegacy = await insertLegacyRows(first);
    const secondLegacy = await insertLegacyRows(second);

    const outcome = await compactLegacySessionContent(client.db, { batchSize: 1 });
    expect(outcome.failed).toBe(0);
    expect(outcome.compacted).toBeGreaterThanOrEqual(4);

    for (const [scope, legacy] of [
      [first, firstLegacy],
      [second, secondLegacy],
    ] as const) {
      const refs = await storedRefs(scope);
      expect(refs.catalog).not.toBeNull();
      expect(refs.snapshot).not.toBeNull();
      expect(await getAttemptToolCatalog(client.db, scope)).toEqual(legacy.catalog);
      expect((await getLatestSessionModelContext(client.db, scope)).snapshot).toEqual(
        legacy.snapshot,
      );
    }

    const again = await compactLegacySessionContent(client.db);
    expect(again.compacted).toBe(0);
  });

  test("refuses a rewrite whose blobs do not rebuild the original content", async () => {
    if (!available) return;
    const scope = await fixture();
    const legacy = await insertLegacyRows(scope);
    const forged = { ...legacy.catalog.entries[0]!, description: "forged" };
    const blobs = new Map<string, unknown>([[digestContentValue(forged), forged]]);
    const refused = await withRlsContext(
      client.db,
      { accountId: scope.accountId, workspaceId: scope.workspaceId },
      async (scopedDb) => {
        await writeSessionContentBlobs(scopedDb, scope, blobs);
        const [row] = await rawRows<{ compacted: boolean }>(
          scopedDb,
          sql`select opengeni_private.compact_session_content_row(
            'tool_catalog', ${scope.workspaceId}::uuid, ${scope.attemptId}::uuid,
            ${JSON.stringify({ ...legacy.catalog, entries: [] })}::jsonb,
            ${JSON.stringify({ v: 1, entries: [digestContentValue(forged), digestContentValue(forged)] })}::jsonb
          ) as compacted`,
        );
        return row!.compacted;
      },
    );
    expect(refused).toBe(false);
    expect((await storedRefs(scope)).catalog).toBeNull();
    expect(await getAttemptToolCatalog(client.db, scope)).toEqual(legacy.catalog);

    expect(
      await compactSessionContentRow(client.db, {
        kind: "tool_catalog",
        attemptId: scope.attemptId,
        accountId: scope.accountId,
        workspaceId: scope.workspaceId,
        sessionId: scope.sessionId,
      }),
    ).toBe(true);
    expect(await getAttemptToolCatalog(client.db, scope)).toEqual(legacy.catalog);
  });
});
