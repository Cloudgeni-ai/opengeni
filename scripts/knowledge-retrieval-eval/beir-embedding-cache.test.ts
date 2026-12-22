import { afterAll, describe, expect, test } from "bun:test";
import { appendFileSync, mkdtempSync, rmSync, statSync, truncateSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  cacheKey,
  decodeFloat16,
  EmbeddingCache,
  encodeFloat16,
  float16BitsToFloat32,
  float32ToFloat16Bits,
  truncateAndNormalize,
} from "./beir-embedding-cache";

const directories: string[] = [];
afterAll(() => {
  for (const directory of directories) rmSync(directory, { recursive: true, force: true });
});
function scratch(): string {
  const directory = mkdtempSync(join(tmpdir(), "beir-cache-test-"));
  directories.push(directory);
  return directory;
}

describe("float16", () => {
  test("exact values round-trip", () => {
    for (const value of [0, 1, -1, 0.5, -2, 65504, 2 ** -14, 2 ** -24])
      expect(float16BitsToFloat32(float32ToFloat16Bits(value))).toBe(value);
    expect(float32ToFloat16Bits(1)).toBe(0x3c00);
    expect(float32ToFloat16Bits(-2)).toBe(0xc000);
  });
  test("overflow, underflow and NaN", () => {
    expect(float16BitsToFloat32(float32ToFloat16Bits(1e6))).toBe(Number.POSITIVE_INFINITY);
    expect(float16BitsToFloat32(float32ToFloat16Bits(1e-10))).toBe(0);
    expect(Number.isNaN(float16BitsToFloat32(float32ToFloat16Bits(Number.NaN)))).toBe(true);
  });
  test("embedding-sized values keep about three significant digits", () => {
    for (let index = 0; index < 1_000; index += 1) {
      const value = (Math.random() - 0.5) * 0.2;
      const back = float16BitsToFloat32(float32ToFloat16Bits(value));
      expect(Math.abs(back - value)).toBeLessThanOrEqual(Math.abs(value) * 2 ** -11 + 2 ** -25);
    }
  });
  test("rounds to nearest even", () => {
    // 1 + 2^-11 lies halfway between 1 and the next float16; even is 1.
    expect(float32ToFloat16Bits(1 + 2 ** -11)).toBe(0x3c00);
    // 1 + 3 * 2^-11 lies halfway between two; even is 1 + 2^-9.
    expect(float32ToFloat16Bits(1 + 3 * 2 ** -11)).toBe(0x3c02);
  });
  test("vectors encode to two bytes per value", () => {
    const vector = [0.25, -0.5, 0.125];
    const bytes = encodeFloat16(vector);
    expect(bytes).toHaveLength(6);
    expect(Array.from(decodeFloat16(bytes))).toEqual(vector);
    expect(Array.from(decodeFloat16(bytes, 2))).toEqual([0.25, -0.5]);
  });
});

describe("shortened vectors", () => {
  test("the first d values, scaled to unit length", () => {
    const short = truncateAndNormalize([3, 4, 12], 2);
    expect(Array.from(short)).toEqual([0.6000000238418579, 0.800000011920929]);
    expect(() => truncateAndNormalize([1, 2], 3)).toThrow();
    expect(() => truncateAndNormalize([0, 0, 1], 2)).toThrow();
  });
});

describe("the on-disk cache", () => {
  const unit = (dimensions: number, seed: number) => {
    const vector = Array.from({ length: dimensions }, (_, index) => Math.sin(seed * 31 + index));
    const norm = Math.hypot(...vector);
    return vector.map((value) => value / norm);
  };
  test("keys depend on the model and the text", () => {
    expect(cacheKey("m", "text")).toHaveLength(64);
    expect(cacheKey("m", "text")).toBe(cacheKey("m", "text"));
    expect(cacheKey("m", "text")).not.toBe(cacheKey("n", "text"));
    expect(cacheKey("m", "a\u0000b")).not.toBe(cacheKey("m\u0000a", "b"));
  });
  test("stores, reopens and serves shortened vectors", () => {
    const root = scratch();
    const cache = new EmbeddingCache(root, "model", 8);
    const items = Array.from({ length: 300 }, (_, index) => ({
      key: cacheKey("model", `text ${index}`),
      vector: unit(8, index),
    }));
    cache.putMany(items);
    cache.putMany(items.slice(0, 10));
    expect(cache.size).toBe(300);
    cache.close();
    const reopened = new EmbeddingCache(root, "model", 8);
    expect(reopened.size).toBe(300);
    const full = reopened.get(items[123]!.key)!;
    full.forEach((value, index) => expect(value).toBeCloseTo(items[123]!.vector[index]!, 3));
    const short = reopened.get(items[123]!.key, 4)!;
    expect(short).toHaveLength(4);
    expect(Math.hypot(...short)).toBeCloseTo(1, 6);
    expect(reopened.get(cacheKey("model", "missing"))).toBeNull();
    expect(() => reopened.putMany([{ key: cacheKey("model", "x"), vector: [1, 0] }])).toThrow();
    reopened.close();
  });
  test("a write cut off before its key is not counted", () => {
    const root = scratch();
    const cache = new EmbeddingCache(root, "model", 4);
    const key = cacheKey("model", "only");
    cache.putMany([{ key, vector: unit(4, 1) }]);
    cache.close();
    const shard = key.slice(0, 2);
    const keys = join(root, "model-4", `${shard}.keys`);
    truncateSync(keys, statSync(keys).size - 1);
    const reopened = new EmbeddingCache(root, "model", 4);
    expect(reopened.size).toBe(0);
    reopened.close();
  });

  test("a vector left without its key is removed, so the next key gets its own vector", () => {
    const root = scratch();
    const first = cacheKey("model", "first");
    // A second text in the same shard, so both records share one pair of files.
    let n = 0;
    let second = cacheKey("model", `second ${n}`);
    while (second.slice(0, 2) !== first.slice(0, 2)) second = cacheKey("model", `second ${++n}`);
    const cache = new EmbeddingCache(root, "model", 4);
    cache.putMany([{ key: first, vector: unit(4, 0) }]);
    cache.close();
    // A write that stopped after its vector and before its key.
    const vectors = join(root, "model-4", `${first.slice(0, 2)}.f16`);
    appendFileSync(vectors, encodeFloat16(unit(4, 3)));
    appendFileSync(vectors, new Uint8Array([1, 2, 3]));

    const reopened = new EmbeddingCache(root, "model", 4);
    expect(reopened.size).toBe(1);
    expect(statSync(vectors).size).toBe(4 * 2);
    reopened.putMany([{ key: second, vector: unit(4, 2) }]);
    const near = (actual: Float32Array | null, expected: number[]) =>
      expected.forEach((value, index) => expect(actual![index]).toBeCloseTo(value, 2));
    near(reopened.get(second), unit(4, 2));
    near(reopened.get(first), unit(4, 0));
    reopened.close();

    const again = new EmbeddingCache(root, "model", 4);
    near(again.get(second), unit(4, 2));
    again.close();
  });

  test("a second writer is refused while the first holds the cache", () => {
    const root = scratch();
    const first = new EmbeddingCache(root, "model", 4);
    expect(() => new EmbeddingCache(root, "model", 4)).toThrow(/in use by another run/);
    const key = cacheKey("model", "kept");
    first.putMany([{ key, vector: unit(4, 1) }]);
    first.close();
    expect(() => first.putMany([{ key: cacheKey("model", "late"), vector: unit(4, 2) }])).toThrow(
      /closed/,
    );

    // Released at close: the next writer opens it and sees the first one's record.
    const second = new EmbeddingCache(root, "model", 4);
    expect(second.size).toBe(1);
    const stored = second.get(key)!;
    unit(4, 1).forEach((value, index) => expect(stored[index]).toBeCloseTo(value, 2));
    second.close();
  });

  test("another model's cache is not locked", () => {
    const root = scratch();
    const one = new EmbeddingCache(root, "model", 4);
    const other = new EmbeddingCache(root, "other", 4);
    one.close();
    other.close();
  });

  test("a second process is refused while the first holds the cache", async () => {
    const root = scratch();
    const holder = new EmbeddingCache(root, "model", 4);
    try {
      const child = Bun.spawn(
        [
          process.execPath,
          "-e",
          `import { EmbeddingCache } from ${JSON.stringify(join(import.meta.dir, "beir-embedding-cache.ts"))};
           try { new EmbeddingCache(${JSON.stringify(root)}, "model", 4); console.log("opened"); }
           catch (error) { console.log(String(error.message)); }`,
        ],
        { stdout: "pipe", stderr: "pipe" },
      );
      expect(await new Response(child.stdout).text()).toContain("in use by another run");
      await child.exited;
    } finally {
      holder.close();
    }
  }, 30_000);
});
