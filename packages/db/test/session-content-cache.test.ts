import { expect, test } from "bun:test";
import type { ModelContextSnapshot } from "@opengeni/contracts";
import {
  chunkTextByContent,
  digestContentValue,
  encodeModelContextSnapshotContent,
  hydrateModelContextSnapshotFromValues,
  ModelContextSnapshotContentCache,
  modelContextSnapshotJsonUtf8Bytes,
} from "../src/session-content-blobs";

/**
 * The per-run memo must be invisible: every snapshot of a run encodes to the
 * same stored row, refs, blob digests and blob values, in the same order, and
 * measures the same JSON size as the uncached functions.
 */
function random(seed: number) {
  let state = seed >>> 0 || 1;
  const next = () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return (state >>> 0) / 2 ** 32;
  };
  for (let i = 0; i < 8; i++) next();
  return {
    next,
    int: (max: number) => Math.floor(next() * max),
    pick: <T>(values: readonly T[]) => values[Math.floor(next() * values.length)]!,
  };
}
type Random = ReturnType<typeof random>;

const PIECES = [
  "user",
  "assistant",
  "é",
  "😀",
  "\ud83d",
  "\ude00",
  '"',
  "\\",
  "\n",
  "\u0001",
  "日本",
];

function message(rng: Random, index: number): string {
  let text = `{"role":"${rng.pick(["user", "assistant"])}","content":"${index} `;
  const length = rng.int(rng.next() < 0.1 ? 30_000 : 3_000);
  while (text.length < length) {
    text += rng.pick(PIECES);
    for (let i = rng.int(40); i > 0; i--) text += String.fromCharCode(97 + rng.int(26));
  }
  return `${text}"}`;
}

function tools(rng: Random, variant: number): ModelContextSnapshot["tools"] {
  return Array.from({ length: 3 + (variant % 3) }, (_, index) => ({
    name: `tool_${index}`,
    type: "function",
    visibility: "eager" as const,
    description: `Tool ${index} ${"d".repeat(200)} ${variant}`,
    schema: {
      type: "object",
      properties: { query: { type: "string", description: rng.pick(PIECES) } },
      required: ["query"],
    },
    utf8Bytes: 100 + index,
    estimatedTokens: 25,
  }));
}

function snapshot(
  requestIndex: number,
  body: string | null,
  toolList: ModelContextSnapshot["tools"],
  instructions: string,
): ModelContextSnapshot {
  return {
    version: 1,
    capturedAt: new Date(Date.UTC(2026, 10, 15, 12, 0, requestIndex)).toISOString(),
    source: "model_request",
    requestIndex,
    instructions,
    ...(body === null
      ? {}
      : {
          providerRequest: {
            provider: "openai",
            body,
            parts: [{ key: "input", estimatedTokens: 10, utf8Bytes: body.length }],
          },
        }),
    layers: [
      {
        id: "persona_and_core",
        title: "Core",
        content: instructions.slice(0, 500),
        utf8Bytes: 500,
        estimatedTokens: 100,
      },
    ],
    tools: toolList,
    skills: [],
    tokens: { instructions: 400, tools: 30, prefix: 430 },
  };
}

function encoded(value: ReturnType<typeof encodeModelContextSnapshotContent>): string {
  return JSON.stringify({ stored: value.stored, refs: value.refs, blobs: [...value.blobs] });
}

test("cached snapshot encoding and size equal the uncached result across runs", () => {
  let reusedBodies = 0;
  for (let seed = 1; seed <= 60; seed++) {
    const rng = random(seed);
    const cache = new ModelContextSnapshotContentCache();
    let history: string[] = Array.from({ length: rng.int(80) }, (_, i) => message(rng, i));
    let toolVariant = 0;
    let toolList = tools(rng, toolVariant);
    let instructions = "You are careful. ".repeat(50 + rng.int(50));
    for (let request = 0; request < 14; request++) {
      const roll = rng.int(10);
      if (roll < 5) history.push(message(rng, history.length));
      else if (roll === 5 && history.length) history[rng.int(history.length)] = message(rng, -1);
      else if (roll === 6) history = history.slice(0, rng.int(history.length + 1));
      else if (roll === 7) toolList = tools(rng, ++toolVariant);
      else if (roll === 8) instructions += rng.pick(PIECES);
      else if (roll === 9 && toolList.length) {
        // Same content, another key order: same digest, same bytes.
        toolList = [
          Object.fromEntries(Object.entries(toolList[0]!).reverse()) as (typeof toolList)[0],
          ...toolList.slice(1),
        ];
      }
      const body = `{"model":"m","input":[${history.join(",")}],"tools":${JSON.stringify(
        toolList.map((tool) => tool.name),
      )},"stream":true}`;
      // A run captures the SDK prefix and the provider body for each request.
      for (const value of [
        snapshot(request, null, toolList, instructions),
        snapshot(request, body, structuredClone(toolList), instructions),
      ]) {
        const expectedBytes = Buffer.byteLength(JSON.stringify(value), "utf8");
        expect(modelContextSnapshotJsonUtf8Bytes(value, cache)).toBe(expectedBytes);
        expect(modelContextSnapshotJsonUtf8Bytes(value)).toBe(expectedBytes);
        expect(encoded(encodeModelContextSnapshotContent(value, cache))).toBe(
          encoded(encodeModelContextSnapshotContent(value)),
        );
        if (value.providerRequest?.body) {
          const chunks = chunkTextByContent(value.providerRequest.body);
          expect(cache.bodyChunks(value.providerRequest.body).chunks).toEqual(chunks);
          if (chunks.length > 2) reusedBodies++;
        }
      }
    }
  }
  expect(reusedBodies).toBeGreaterThan(100);
});

/** A history item that is valid JSON (any text, including lone surrogates, escapes). */
function jsonMessage(rng: Random, index: number): string {
  let text = `${index} `;
  const length = rng.int(rng.next() < 0.1 ? 30_000 : 3_000);
  while (text.length < length) {
    text += rng.pick(PIECES);
    for (let i = rng.int(40); i > 0; i--) text += String.fromCharCode(97 + rng.int(26));
  }
  return JSON.stringify({
    role: rng.pick(["user", "assistant"]),
    content: [{ type: "text", text, n: 123456789012 }],
  });
}

/** A body `JSON.parse` would refuse, from a valid one. */
function malformed(rng: Random, body: string): string {
  switch (rng.int(5)) {
    case 0:
      return body.slice(0, 1 + rng.int(body.length - 1));
    case 1:
      return `${body} trailing`;
    case 2: {
      const at = rng.int(body.length);
      return `${body.slice(0, at)}${rng.pick(["{", "]", ",", '"', "\\"])}${body.slice(at)}`;
    }
    case 3:
      // A scrub's bare marker where a number was.
      return body.replace("123456789012", "[REDACTED:secret]");
    default:
      // A dangling separator after the last history item.
      return body.replace('],"system":', ',],"system":');
  }
}

test("cached Anthropic snapshot encoding with body fields equals the uncached result", () => {
  let located = 0;
  let partial = 0;
  let refused = 0;
  for (let seed = 1; seed <= 40; seed++) {
    const rng = random(seed);
    const cache = new ModelContextSnapshotContentCache();
    const history: string[] = Array.from({ length: 1 + rng.int(40) }, (_, i) =>
      jsonMessage(rng, i),
    );
    let toolVariant = 0;
    let toolList = tools(rng, toolVariant);
    let instructions = "You are careful. ".repeat(50 + rng.int(50));
    let split = rng.int(instructions.length);
    let wireDescriptionOf = -1;
    for (let request = 0; request < 14; request++) {
      const roll = rng.int(12);
      if (roll < 4) history.push(jsonMessage(rng, history.length));
      else if (roll === 4) toolList = tools(rng, ++toolVariant);
      else if (roll === 5) {
        instructions += rng.pick(PIECES);
        split = rng.int(instructions.length);
      } else if (roll === 6) wireDescriptionOf = rng.int(toolList.length + 1) - 1;
      else if (roll === 7 && toolList.length) {
        // Same content, another key order: same digest, another template.
        toolList = [
          Object.fromEntries(Object.entries(toolList[0]!).reverse()) as (typeof toolList)[0],
          ...toolList.slice(1),
        ];
      } else if (roll === 8) {
        // An item no reader can parse stays in the history until replaced.
        history[rng.int(history.length)] = message(rng, history.length);
      } else if (roll === 9) {
        history[rng.int(history.length)] = jsonMessage(rng, history.length);
      }
      const valid = `{"model":"m","messages":[${history.join(",")}],"system":${JSON.stringify([
        { type: "text", text: instructions.slice(0, split), cache_control: { type: "x" } },
        { type: "text", text: instructions.slice(split) },
      ])},"tools":${JSON.stringify(
        toolList.map((tool, index) => ({
          name: tool.name,
          description: index === wireDescriptionOf ? "Another description" : tool.description,
          input_schema: tool.schema,
        })),
      )},"stream":true}`;
      const body = rng.int(4) === 0 ? malformed(rng, valid) : valid;
      let parses = true;
      try {
        JSON.parse(body);
      } catch {
        parses = false;
      }
      for (const value of [
        snapshot(request, null, toolList, instructions),
        snapshot(request, body, structuredClone(toolList), instructions),
      ]) {
        const uncached = encodeModelContextSnapshotContent(value);
        const cached = encodeModelContextSnapshotContent(value, cache);
        expect(encoded(cached)).toBe(encoded(uncached));
        // The released reader parses the whole body: it must, wherever a field points into it.
        if (uncached.refs.bodyFields) expect(parses).toBe(true);
        expect(
          JSON.stringify(
            hydrateModelContextSnapshotFromValues(uncached.stored, uncached.refs, uncached.blobs),
          ),
        ).toBe(JSON.stringify(value));
        if (uncached.refs.bodyFields?.length === 2) located++;
        if (wireDescriptionOf >= 0 && uncached.refs.bodyFields?.includes("tools")) partial++;
        if (value.providerRequest?.body && !parses) refused++;
        if (value.providerRequest?.body) {
          // Whatever a caller does to its value or the result afterwards
          // never reaches a later encode.
          for (const name of cached.refs.bodyFields ?? [])
            scramble(cached.blobs.get(cached.refs[name]));
          scramble(value.tools);
        }
      }
    }
  }
  expect(located).toBeGreaterThan(80);
  expect(partial).toBeGreaterThan(15);
  expect(refused).toBeGreaterThan(60);
});

/** Change every object and array in `value` in place. */
function scramble(value: unknown): void {
  if (Array.isArray(value)) {
    for (const item of value) scramble(item);
    value.push("scrambled");
  } else if (value && typeof value === "object") {
    for (const item of Object.values(value)) scramble(item);
    (value as Record<string, unknown>).scrambled = true;
  }
}

/** Every blob is stored under its own digest, and the snapshot hydrates exactly. */
function expectSound(
  result: ReturnType<typeof encodeModelContextSnapshotContent>,
  expected: ModelContextSnapshot,
): void {
  for (const [digest, value] of result.blobs) expect(digestContentValue(value)).toBe(digest);
  expect(hydrateModelContextSnapshotFromValues(result.stored, result.refs, result.blobs)).toEqual(
    expected,
  );
}

test("a cached body field shares nothing with an earlier caller's value or result", () => {
  // A server tool: its schema is not the body's `input_schema`, so the stored
  // template keeps it while the description is spliced from the body.
  const body = JSON.stringify({
    system: "same",
    messages: [],
    tools: [{ name: "read", type: "server", description: "Lookup", origins: ["one"] }],
  });
  const original: ModelContextSnapshot = {
    ...snapshot(1, body, [], "same"),
    tools: [
      {
        name: "read",
        type: "server",
        visibility: "eager",
        description: "Lookup",
        schema: { origins: ["one"] },
        utf8Bytes: 20,
        estimatedTokens: 4,
      },
    ],
  };
  const cache = new ModelContextSnapshotContentCache();
  const first = structuredClone(original);
  const firstResult = encodeModelContextSnapshotContent(first, cache);
  expect(firstResult.refs.bodyFields).toEqual(["instructions", "tools"]);
  expectSound(firstResult, original);
  // The caller changes its value after the call returned.
  (first.tools[0]!.schema as { origins: string[] }).origins.push("two");
  const again = encodeModelContextSnapshotContent(structuredClone(original), cache);
  expect(encoded(again)).toBe(encoded(encodeModelContextSnapshotContent(original)));
  expectSound(again, original);
  // The caller changes what an earlier call returned.
  scramble(again.blobs.get(again.refs.tools));
  scramble(again.blobs.get(again.refs.instructions));
  const third = encodeModelContextSnapshotContent(structuredClone(original), cache);
  expect(encoded(third)).toBe(encoded(encodeModelContextSnapshotContent(original)));
  expectSound(third, original);
  // Two results of one value are separate objects.
  expect(third.blobs.get(third.refs.tools)).not.toBe(again.blobs.get(again.refs.tools));
});

test("a value changed in place after it was memoized is never mistaken for the memo", () => {
  const cache = new ModelContextSnapshotContentCache();
  const toolList = tools(random(3), 0);
  const first = snapshot(1, null, toolList, "instructions");
  encodeModelContextSnapshotContent(first, cache);
  (toolList[0]!.schema as { required: string[] }).required.push("extra");
  const second = snapshot(2, null, toolList, "instructions");
  expect(modelContextSnapshotJsonUtf8Bytes(second, cache)).toBe(
    Buffer.byteLength(JSON.stringify(second), "utf8"),
  );
  expect(encoded(encodeModelContextSnapshotContent(second, cache))).toBe(
    encoded(encodeModelContextSnapshotContent(second)),
  );
});

test("non-JSON content fails exactly as without the memo", () => {
  const cache = new ModelContextSnapshotContentCache();
  const bad = {
    ...snapshot(1, null, tools(random(4), 0), "x"),
    tools: [{ schema: { fn: () => 1 } }],
  } as unknown as ModelContextSnapshot;
  expect(() => encodeModelContextSnapshotContent(bad, cache)).toThrow("Content value is not JSON");
  expect(() => encodeModelContextSnapshotContent(bad)).toThrow("Content value is not JSON");
  expect(modelContextSnapshotJsonUtf8Bytes(bad, cache)).toBe(
    Buffer.byteLength(JSON.stringify(bad), "utf8"),
  );
});
