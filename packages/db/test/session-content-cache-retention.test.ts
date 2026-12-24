import { expect, spyOn, test } from "bun:test";
import type { ModelContextSnapshot } from "@opengeni/contracts";
import {
  chunkTextByContent,
  encodeModelContextSnapshotContent,
  ModelContextSnapshotContentCache,
} from "../src/session-content-blobs";

// A run's memo sees one request body per model call, each starting with the
// previous one. While it encodes a body it must hold only that one: a chunk
// is a substring of the body it was cut from and keeps all of it alive, so a
// long run once held the sum of all its request bodies. Between requests, for
// minutes while the model answers and tools run, it must hold no body at all.

function asciiText(seed: number, length: number): string {
  let state = seed >>> 0 || 1;
  const codes = new Uint8Array(length);
  for (let index = 0; index < length; index += 1) {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    codes[index] = 32 + ((state >>> 0) % 95);
  }
  return Buffer.from(codes).toString("latin1");
}

function settledHeap(): number {
  for (let round = 0; round < 4; round += 1) Bun.gc(true);
  return process.memoryUsage().heapUsed;
}

test("the body memo retains only the latest request body", () => {
  const STEP = 256 * 1024;
  const REQUESTS = 24;
  const cache = new ModelContextSnapshotContentCache();
  const before = settledHeap();
  let lastLength = 0;
  let totalLength = 0;
  (() => {
    let body = "";
    for (let request = 0; request < REQUESTS; request += 1) {
      // A fresh flat string per request, as a provider body serializer makes.
      body = Buffer.from(body + asciiText(request + 1, STEP), "latin1").toString("latin1");
      cache.bodyChunks(body);
      totalLength += body.length;
    }
    lastLength = body.length;
  })();
  const retained = settledHeap() - before;
  // One body is ~6 MB of the ~75 MB seen; allow chunk and digest overhead.
  expect(retained).toBeLessThan(lastLength * 2.5);
  expect(totalLength).toBeGreaterThan(lastLength * 10);
});

test("chunks of a reused prefix still equal a whole-text pass", () => {
  const cache = new ModelContextSnapshotContentCache();
  let body = asciiText(7, 40_000);
  for (let request = 0; request < 6; request += 1) {
    body += asciiText(100 + request, 30_000);
    const { chunks, text } = cache.bodyChunks(body);
    expect(text).toBe(body);
    expect(chunks).toEqual(chunkTextByContent(body));
  }
});

function snapshot(requestIndex: number, body: string, instructions = ""): ModelContextSnapshot {
  return {
    version: 1,
    capturedAt: new Date(Date.UTC(2026, 10, 15, 12, 0, requestIndex)).toISOString(),
    source: "model_request",
    requestIndex,
    instructions,
    providerRequest: { provider: "claude", body, parts: [] },
    layers: [],
    tools: [],
    skills: [],
    tokens: { instructions: 0, tools: 0, prefix: 0 },
  };
}

const item = (seed: number, length: number) => ({
  role: "user",
  content: [{ type: "text", text: asciiText(seed, length) }],
});

function claudeBody(system: string, messages: unknown[]): string {
  // Read from bytes: a serializer's own string may still share its parts.
  const body = { model: "m", system: [{ type: "text", text: system }], messages, stream: true };
  return Buffer.from(JSON.stringify(body)).toString("utf8");
}

test("between requests the memo holds no text of a request", () => {
  // The symbol makes the whole body two bytes per character, as in real prompts.
  const system = `→ ${asciiText(3, 400_000)}`;
  const messages = Array.from({ length: 20 }, (_, index) => item(index + 10, 100_000));
  const caches = Array.from({ length: 4 }, () => new ModelContextSnapshotContentCache());
  const before = settledHeap();
  let length = 0;
  for (const cache of caches) {
    for (let request = 0; request < 3; request += 1) {
      const body = claudeBody(system, messages.slice(0, 18 + request));
      length = body.length;
      encodeModelContextSnapshotContent(snapshot(request, body), cache);
    }
  }
  const retained = settledHeap() - before;
  expect(length).toBeGreaterThan(2_000_000);
  // One body per memo would be 4 times 4.8 MB.
  expect(retained).toBeLessThan(length / 2);
  expect(caches).toHaveLength(4);
});

test("a request that extends the previous one parses only its end", () => {
  const cache = new ModelContextSnapshotContentCache();
  const system = asciiText(5, 200_000);
  const messages = Array.from({ length: 30 }, (_, index) => item(index + 40, 20_000));
  const encode = (request: number, count: number) => {
    const value = snapshot(request, claudeBody(system, messages.slice(0, count)), system);
    const parse = spyOn(JSON, "parse");
    try {
      const { refs } = encodeModelContextSnapshotContent(value, cache);
      expect(refs.bodyFields).toEqual(["instructions"]);
      return Math.max(...parse.mock.calls.map(([text]) => text.length));
    } finally {
      parse.mockRestore();
    }
  };
  expect(encode(0, 20)).toBeGreaterThan(600_000);
  for (let request = 1; request <= 10; request += 1) {
    // The new item and what follows the last chunk boundary, at most 64 Ki long.
    expect(encode(request, 20 + request)).toBeLessThan(100_000);
  }
});

test("texts that only differ in what UTF-8 cannot carry are told apart", () => {
  const cache = new ModelContextSnapshotContentCache();
  const [head, tail] = [asciiText(8, 30_000), asciiText(9, 30_000)];
  for (const odd of ["\ud800", "\ud801", "\ufffd", "\udc00"]) {
    const body = head + odd + tail;
    const { chunks, digests } = cache.bodyChunks(body);
    expect(chunks).toEqual(chunkTextByContent(body));
    expect(digests).toEqual(new ModelContextSnapshotContentCache().bodyChunks(body).digests);
    cache.releaseBody();
  }
});

test("between requests the memo holds no long text of a field", () => {
  const caches = Array.from({ length: 4 }, () => new ModelContextSnapshotContentCache());
  const instructions = () => `→ ${asciiText(5, 1_000_000)}`;
  const before = settledHeap();
  for (const cache of caches) {
    for (let request = 0; request < 3; request += 1) {
      // A text of its own per request, as parsing the request body makes.
      const next = snapshot(request, "{}", instructions());
      const { refs } = encodeModelContextSnapshotContent(next, cache);
      expect(refs).toEqual(encodeModelContextSnapshotContent(next).refs);
      expect(cache.fieldJsonBytes("instructions", next.instructions)).toBe(
        Buffer.byteLength(JSON.stringify(next.instructions), "utf8"),
      );
      expect(cache.fieldJsonBytes("instructions", `${next.instructions}.`)).toBeUndefined();
      expect(cache.fieldJsonBytes("instructions", next.instructions.slice(1))).toBeUndefined();
    }
  }
  // One text per memo would be 4 times 2 MB.
  expect(settledHeap() - before).toBeLessThan(2_000_000);
  expect(caches).toHaveLength(4);
});

test("a memoized field is recognized only by equal plain data", () => {
  const long = asciiText(9, 5_000);
  const same = (first: unknown, second: unknown) => {
    const cache = new ModelContextSnapshotContentCache();
    cache.fieldDigest("tools", first);
    return cache.fieldJsonBytes("tools", second) !== undefined;
  };
  expect(same([{ name: "a", text: long }], [{ name: "a", text: `${long}`.slice(0) }])).toBe(true);
  expect(same([{ name: "a", text: long }], [{ text: long, name: "a" }])).toBe(false);
  expect(same([{ text: long }], [{ text: `${long.slice(0, -1)}\u0000` }])).toBe(false);
  expect(same([{ text: "a" }], [{ text: "a", more: null }])).toBe(false);
  expect(same([{ text: long }], [{ text: { length: long.length } }])).toBe(false);
  // Assigned to a copy, `__proto__` would vanish and make it equal to `{}`.
  expect(same(JSON.parse('[{"__proto__":{"a":1}}]'), [{}])).toBe(false);
});
