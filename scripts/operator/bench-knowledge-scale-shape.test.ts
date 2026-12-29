import { describe, expect, test } from "bun:test";
import {
  chunksForContentLength,
  contentLengthForChunks,
  DEFAULT_LAYOUT,
  documentChunkCount,
  keepSampling,
  layoutBounds,
  layoutFraction,
  parseTierSizes,
  pickReaders,
  percentile,
  SINGLE_WORKSPACE_LAYOUT,
  summarizeLatencies,
  throughput,
  tierShape,
  TOPIC_STRIDE,
  topicOf,
  topicStride,
  visibleShares,
} from "./bench-knowledge-scale-shape";

describe("tier sizes", () => {
  test("reads plain numbers, thousands and millions", () => {
    expect(parseTierSizes("100k,1m,4m")).toEqual([100_000, 1_000_000, 4_000_000]);
    expect(parseTierSizes("2500, 1.5M")).toEqual([2_500, 1_500_000]);
  });
  test("refuses what is not a size", () => {
    expect(() => parseTierSizes("ten")).toThrow();
    expect(() => parseTierSizes("10")).toThrow();
    expect(() => parseTierSizes("1.00001k")).toThrow();
  });
});

describe("tier shape", () => {
  test("four million chunks are about 99,000 documents and 49,000 notes", () => {
    const shape = tierShape(4_000_000);
    expect(shape.documents).toBe(98_765);
    expect(shape.notes).toBe(49_383);
    expect(shape.entries).toBe(shape.documents + shape.notes);
    expect(shape.documentChunks).toEqual({ min: 20, max: 60 });
  });
  test("document chunk counts stay in range and average the requested size", () => {
    const shape = tierShape(1_000_000);
    let total = 0;
    for (let n = 1; n <= shape.documents; n += 1) {
      const chunks = documentChunkCount(n, shape);
      expect(chunks).toBeGreaterThanOrEqual(20);
      expect(chunks).toBeLessThanOrEqual(60);
      total += chunks;
    }
    expect(total / shape.documents).toBeCloseTo(40, 0);
    // The whole tier lands within 1% of its target.
    expect(Math.abs(total + shape.notes - 1_000_000) / 1_000_000).toBeLessThan(0.01);
  });
  test("content lengths cut into exactly the intended chunks", () => {
    for (const chunks of [1, 2, 3, 20, 40, 60]) {
      expect(chunksForContentLength(contentLengthForChunks(chunks))).toBe(chunks);
    }
  });
});

describe("visibility layout", () => {
  test("bounds cover [0, 1) in order, organization first", () => {
    const bounds = layoutBounds(DEFAULT_LAYOUT);
    expect(bounds[0]).toEqual({ scope: "organization", from: 0, to: 0.1 });
    expect(bounds.at(-1)!.to).toBe(1);
    for (let index = 1; index < bounds.length; index += 1)
      expect(bounds[index]!.from).toBeCloseTo(bounds[index - 1]!.to, 12);
    // The empty workspace holds nothing.
    expect(bounds.map((bound) => bound.scope)).toEqual(["organization", 0, 1, 2, 3]);
  });
  test("readers see their workspace plus the organization's entries", () => {
    expect(
      visibleShares(DEFAULT_LAYOUT).map((reader) => [
        reader.name,
        Number(reader.visibleShare.toFixed(2)),
      ]),
    ).toEqual([
      ["large", 0.7],
      ["medium", 0.3],
      ["small", 0.19],
      ["tiny", 0.11],
      ["empty", 0.1],
    ]);
    expect(visibleShares(SINGLE_WORKSPACE_LAYOUT)).toEqual([{ name: "all", visibleShare: 1 }]);
  });
  test("entries spread over the scopes in proportion", () => {
    const bounds = layoutBounds(DEFAULT_LAYOUT);
    const counts = new Map<string | number, number>();
    const entries = 100_000;
    for (let n = 1; n <= entries; n += 1) {
      const fraction = layoutFraction(n);
      expect(fraction).toBeGreaterThanOrEqual(0);
      expect(fraction).toBeLessThan(1);
      const scope = bounds.find((bound) => fraction < bound.to)!.scope;
      counts.set(scope, (counts.get(scope) ?? 0) + 1);
    }
    expect(counts.get("organization")! / entries).toBeCloseTo(0.1, 2);
    expect(counts.get(0)! / entries).toBeCloseTo(0.6, 2);
    expect(counts.get(3)! / entries).toBeCloseTo(0.01, 2);
  });
  test("a layout must add up to the whole", () => {
    expect(() =>
      layoutBounds({ organizationShare: 0.5, workspaces: [{ name: "a", share: 0.4 }] }),
    ).toThrow();
  });
});

describe("latency summaries", () => {
  test("nearest-rank percentiles", () => {
    const sorted = Array.from({ length: 100 }, (_, index) => index + 1);
    expect(percentile(sorted, 0.5)).toBe(50);
    expect(percentile(sorted, 0.95)).toBe(95);
    expect(percentile(sorted, 0.99)).toBe(99);
    expect(percentile([7], 0.99)).toBe(7);
    expect(() => percentile([], 0.5)).toThrow();
  });
  test("summaries sort their input", () => {
    expect(summarizeLatencies([30, 10, 20])).toEqual({
      samples: 3,
      p50Ms: 20,
      p95Ms: 30,
      p99Ms: 30,
      minMs: 10,
      maxMs: 30,
      meanMs: 20,
    });
  });
  test("throughput in searches per second", () => {
    expect(throughput(32, 4_000)).toBe(8);
    expect(throughput(5, 0)).toBe(0);
  });
  test("sampling stops at the count, after the budget with the minimum kept, or on a timeout", () => {
    const base = { samples: 20, minimum: 3, budgetMs: 1_000, timedOut: false };
    expect(keepSampling({ ...base, taken: 0, spentMs: 0 })).toBe(true);
    expect(keepSampling({ ...base, taken: 20, spentMs: 0 })).toBe(false);
    expect(keepSampling({ ...base, taken: 2, spentMs: 5_000 })).toBe(true);
    expect(keepSampling({ ...base, taken: 3, spentMs: 5_000 })).toBe(false);
    expect(keepSampling({ ...base, taken: 0, spentMs: 0, timedOut: true })).toBe(false);
  });
});

describe("pickReaders", () => {
  const names = ["large", "medium", "small", "tiny", "empty"];
  test("defaults: every reader, the first one runs concurrently", () => {
    expect(pickReaders(names, null, null)).toEqual({ readers: names, concurrencyReader: "large" });
  });
  test("readers keep layout order and the first timed reader is the default", () => {
    expect(pickReaders(names, ["small", "medium"], null)).toEqual({
      readers: ["medium", "small"],
      concurrencyReader: "medium",
    });
    expect(pickReaders(names, ["small", "large"], "small").concurrencyReader).toBe("small");
  });
  test("a concurrency reader left out of --readers is refused, not swapped", () => {
    expect(() => pickReaders(names, ["small"], "large")).toThrow(/not among --readers/);
  });
  test("unknown names are refused", () => {
    expect(() => pickReaders(names, ["huge"], null)).toThrow(/no reader "huge"/);
    expect(() => pickReaders(names, null, "huge")).toThrow(/no reader "huge"/);
  });
});

describe("topics", () => {
  test("any run of `topics` consecutive entries covers every topic", () => {
    // 300, 3, 69, 587 and 1,761 share a factor with 40,503 (3 x 23 x 587).
    for (const topics of [1, 2, 3, 7, 69, 256, 300, 587, 1_761, 1_000, 40_503]) {
      const seen = new Set<number>();
      for (let n = 1; n <= topics; n += 1) seen.add(topicOf(n, topics));
      expect(seen.size).toBe(topics);
      // From a later start too: the seed numbers entries from 1, a resumed range does not.
      const later = new Set<number>();
      for (let n = 12_345; n < 12_345 + topics; n += 1) later.add(topicOf(n, topics));
      expect(later.size).toBe(topics);
    }
  });

  test("a topic count without a shared factor keeps the original stride", () => {
    expect(topicStride(256)).toBe(TOPIC_STRIDE);
    expect(topicStride(7)).toBe(TOPIC_STRIDE);
    expect(topicStride(300)).not.toBe(TOPIC_STRIDE);
    expect(() => topicStride(0)).toThrow();
  });
});
