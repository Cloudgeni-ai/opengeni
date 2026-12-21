import { describe, expect, test } from "bun:test";
import { checkTopicsFit } from "./bench-knowledge-scale-seed";
import type { TierShape } from "./bench-knowledge-scale-shape";

/** The shape `indexing --jobs 3 --entry notes` seeds: three one-chunk notes. */
const threeNotes: TierShape = {
  targetChunks: 3,
  documents: 0,
  notes: 3,
  entries: 3,
  documentChunks: { min: 40, max: 40 },
};

describe("topics against entries", () => {
  test("indexing --jobs 3 --entry notes seeds with its 16 unused topics", () => {
    expect(() => checkTopicsFit({ shape: threeNotes, topics: 16, queueOnly: true })).not.toThrow();
  });

  test("a search tier with more topics than entries is refused", () => {
    expect(() => checkTopicsFit({ shape: threeNotes, topics: 16 })).toThrow(
      /--topics 16 is more than the 3 entries/,
    );
    expect(() => checkTopicsFit({ shape: threeNotes, topics: 3 })).not.toThrow();
  });
});
