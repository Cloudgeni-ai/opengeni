import { describe, expect, test } from "bun:test";
import { nestedCorpora, sampleIds, seededRandom, titleFromText } from "./beir-sampling";

describe("sampling", () => {
  test("the seeded generator repeats and stays in [0, 1)", () => {
    const first = seededRandom(7);
    const second = seededRandom(7);
    const values = Array.from({ length: 1_000 }, () => first());
    expect(values).toEqual(Array.from({ length: 1_000 }, () => second()));
    expect(values.every((value) => value >= 0 && value < 1)).toBe(true);
    expect(new Set(values).size).toBe(1_000);
  });
  test("query samples are stable, sorted, and nested by count", () => {
    const ids = Array.from({ length: 500 }, (_, index) => `q${index}`);
    const small = sampleIds(ids, 50, 1);
    const large = sampleIds(ids, 200, 1);
    expect(small).toEqual(sampleIds([...ids].reverse(), 50, 1));
    expect(small).toEqual([...small].sort());
    expect(small.every((id) => large.includes(id))).toBe(true);
    expect(sampleIds(ids, 50, 2)).not.toEqual(small);
    expect(sampleIds(ids, null, 1)).toHaveLength(500);
    expect(sampleIds(ids, 9_999, 1)).toHaveLength(500);
  });
});

describe("nested corpora", () => {
  const plan = nestedCorpora({
    total: 10_000,
    relevant: [5, 9_999, 5, 42],
    sizes: [100, 1_000, 5_000],
    seed: 3,
  });
  test("every corpus holds every relevant passage once", () => {
    expect(plan.relevant).toEqual([5, 42, 9_999]);
    for (const size of [100, 1_000, 5_000]) {
      const positions = plan.positionsFor(size);
      expect(positions).toHaveLength(size);
      expect(new Set(positions).size).toBe(size);
      for (const relevant of plan.relevant) expect(positions.includes(relevant)).toBe(true);
    }
  });
  test("a larger corpus contains the smaller one", () => {
    const small = new Set(plan.positionsFor(1_000));
    expect(plan.positionsFor(100).every((position) => small.has(position))).toBe(true);
    const large = new Set(plan.positionsFor(5_000));
    expect([...small].every((position) => large.has(position))).toBe(true);
  });
  test("distractors are never relevant and the plan is reproducible", () => {
    expect([...plan.distractors].some((position) => plan.relevant.includes(position))).toBe(false);
    const again = nestedCorpora({
      total: 10_000,
      relevant: [5, 42, 9_999],
      sizes: [5_000, 100],
      seed: 3,
    });
    expect([...again.positionsFor(5_000)]).toEqual([...plan.positionsFor(5_000)]);
  });
  test("refuses impossible plans", () => {
    expect(() => nestedCorpora({ total: 10, relevant: [1, 2, 3], sizes: [2], seed: 1 })).toThrow();
    expect(() => nestedCorpora({ total: 10, relevant: [1], sizes: [11], seed: 1 })).toThrow();
    expect(() => nestedCorpora({ total: 10, relevant: [10], sizes: [5], seed: 1 })).toThrow();
    expect(() => plan.positionsFor(6_000)).toThrow();
  });
});

describe("titles for untitled passages", () => {
  test("first words up to 80 characters, never cutting a word", () => {
    const text = "word ".repeat(40);
    const title = titleFromText(text);
    expect(title.length).toBeLessThanOrEqual(80);
    expect(title.endsWith("word")).toBe(true);
    expect(titleFromText("  short text  ")).toBe("short text");
    expect(titleFromText("x".repeat(200))).toBe("x".repeat(80));
    expect(titleFromText("   ")).toBe("Untitled passage");
  });
});
