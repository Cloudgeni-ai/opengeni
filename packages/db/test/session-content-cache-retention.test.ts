import { expect, test } from "bun:test";
import { chunkTextByContent, ModelContextSnapshotContentCache } from "../src/session-content-blobs";

// A run's memo sees one request body per model call, each starting with the
// previous one. It must keep only the latest body: reusing the previous
// body's chunk strings kept every earlier body alive (each chunk is a
// substring of the body it was cut from), so a long run held the sum of all
// its request bodies instead of one.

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
