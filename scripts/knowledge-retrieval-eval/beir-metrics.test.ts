import { describe, expect, test } from "bun:test";
import {
  dedupeRanking,
  ExactTopK,
  meanMetrics,
  ndcgAt,
  queryMetrics,
  recallAt,
  reciprocalRankAt,
} from "./beir-metrics";

const judged = new Map([
  ["a", 1],
  ["b", 1],
  ["z", 0],
]);

describe("BEIR metrics", () => {
  test("recall counts relevant documents in the top k, ignoring grade-0 judgements", () => {
    expect(recallAt(["a", "x", "y", "b"], judged, 3)).toBe(0.5);
    expect(recallAt(["a", "x", "y", "b"], judged, 4)).toBe(1);
    expect(recallAt(["z"], judged, 5)).toBe(0);
    expect(recallAt(["a"], new Map(), 5)).toBe(0);
  });
  test("a repeated id counts once, at its first place", () => {
    expect(dedupeRanking(["a", "a", "b"])).toEqual(["a", "b"]);
    expect(recallAt(["a", "a", "a", "b"], judged, 2)).toBe(1);
  });
  test("nDCG@10 with linear gain and log2 discount", () => {
    expect(ndcgAt(["a", "b"], judged, 10)).toBeCloseTo(1, 12);
    // One relevant at rank 2 of two relevant: (1/log2 3) / (1 + 1/log2 3).
    const expected = 1 / Math.log2(3) / (1 + 1 / Math.log2(3));
    expect(ndcgAt(["x", "a"], judged, 10)).toBeCloseTo(expected, 12);
    // Graded relevance.
    const graded = new Map([
      ["g2", 2],
      ["g1", 1],
    ]);
    expect(ndcgAt(["g1", "g2"], graded, 10)).toBeCloseTo(
      (1 + 2 / Math.log2(3)) / (2 + 1 / Math.log2(3)),
      12,
    );
    expect(ndcgAt(["x"], new Map(), 10)).toBe(0);
  });
  test("MRR@10 takes the first relevant rank within 10", () => {
    expect(reciprocalRankAt(["x", "y", "b"], judged, 10)).toBeCloseTo(1 / 3, 12);
    const far = [...Array.from({ length: 10 }, (_, index) => `n${index}`), "a"];
    expect(reciprocalRankAt(far, judged, 10)).toBe(0);
  });
  test("means over queries", () => {
    const all = [queryMetrics(["a", "b"], judged), queryMetrics([], judged)];
    expect(meanMetrics(all)).toEqual({
      recallAt5: 0.5,
      recallAt10: 0.5,
      ndcgAt10: 0.5,
      mrrAt10: 0.5,
    });
    expect(meanMetrics([])).toEqual({ recallAt5: 0, recallAt10: 0, ndcgAt10: 0, mrrAt10: 0 });
  });
});

describe("exact nearest neighbours", () => {
  const unit = (...values: number[]) => {
    const norm = Math.hypot(...values);
    return Float32Array.from(values.map((value) => value / norm));
  };
  test("keeps each document's best chunk and the top k documents", () => {
    const top = new ExactTopK([unit(1, 0), unit(0, 1)], 2);
    top.add("a", unit(1, 0.1));
    top.add("b", unit(1, 1));
    top.add("c", unit(0.1, 1));
    // A second, better chunk of b.
    top.add("b", unit(1, 0.01));
    top.add("d", unit(-1, 0));
    expect(top.ranked(0)).toEqual(["b", "a"]);
    expect(top.ranked(1)).toEqual(["c", "b"]);
  });
  test("a document pushed out can come back with a better chunk", () => {
    const top = new ExactTopK([unit(1, 0)], 1);
    top.add("a", unit(1, 1));
    top.add("b", unit(1, 0.5));
    top.add("a", unit(1, 0));
    expect(top.ranked(0)).toEqual(["a"]);
  });
});
