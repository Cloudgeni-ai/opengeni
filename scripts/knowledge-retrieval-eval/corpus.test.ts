import { describe, expect, test } from "bun:test";
import { knowledgeIndexChunks } from "../../packages/documents/src/knowledge-index";
import { buildCorpus } from "./corpus";

const corpus = buildCorpus();
const byKey = new Map(corpus.entries.map((entry) => [entry.key, entry]));

describe("Knowledge retrieval eval corpus", () => {
  test("is the same bytes on every build", () => {
    expect(JSON.stringify(buildCorpus())).toBe(JSON.stringify(corpus));
  });

  test("has about 50 questions and several documents of hundreds of thousands of characters", () => {
    expect(corpus.questions.length).toBe(50);
    const long = corpus.entries.filter((entry) => entry.role === "long-document");
    expect(long.length).toBeGreaterThanOrEqual(4);
    for (const entry of long) expect(entry.content.length).toBeGreaterThanOrEqual(200_000);
    expect(new Set(corpus.entries.map((entry) => entry.key)).size).toBe(corpus.entries.length);
    expect(new Set(corpus.questions.map((question) => question.id)).size).toBe(50);
  });

  test("every expected range holds exactly one sentence, with the answer inside", () => {
    for (const question of corpus.questions) {
      const entry = byKey.get(question.entryKey)!;
      const sentence = entry.content.slice(question.range.start, question.range.end);
      expect(sentence).toContain(question.answer);
      expect(sentence.endsWith(".")).toBe(true);
      expect(sentence).not.toContain("\n");
      // The answering sentence occurs once, so its range is the only right place.
      expect(entry.content.indexOf(sentence)).toBe(question.range.start);
      expect(entry.content.indexOf(sentence, question.range.start + 1)).toBe(-1);
    }
  });

  test("facts sit at every depth of the long documents", () => {
    const depths = corpus.questions
      .filter((question) => question.tags.includes("long-document"))
      .map((question) => question.range.start / byKey.get(question.entryKey)!.content.length);
    expect(Math.min(...depths)).toBeLessThan(0.05);
    expect(Math.max(...depths)).toBeGreaterThan(0.95);
    expect(corpus.questions.filter((q) => q.tags.includes("deep-offset")).length).toBeGreaterThan(
      15,
    );
  });

  test("near-duplicates exist as short entries, in the same document and in a sister document", () => {
    for (const where of ["short", "same-document", "sister-document"])
      expect(
        corpus.questions.filter((q) => q.tags.includes(`near-duplicate:${where}`)).length,
      ).toBeGreaterThanOrEqual(3);
    const sister = byKey.get("southwind-handbook")!;
    const original = byKey.get("northwind-handbook")!;
    for (const question of corpus.questions.filter((q) =>
      q.tags.includes("near-duplicate:sister-document"),
    )) {
      const sentence = original.content.slice(question.range.start, question.range.end);
      // Same wording, another value: the sister must not hold the right answer.
      expect(sister.content).not.toContain(sentence);
      expect(sister.content).toContain(sentence.slice(0, sentence.indexOf(question.answer)));
    }
  });

  test("any 200 characters of a long document occur once, so a snippet can be placed", () => {
    for (const entry of corpus.entries.filter((candidate) => candidate.content.length > 100_000)) {
      let checked = 0;
      for (const chunk of knowledgeIndexChunks(entry)) {
        if (chunk.index % 25 !== 0) continue;
        const snippet = chunk.text.slice(0, 200);
        expect(entry.content.indexOf(snippet)).toBe(chunk.start);
        expect(entry.content.indexOf(snippet, chunk.start + 1)).toBe(-1);
        checked += 1;
      }
      expect(checked).toBeGreaterThan(5);
    }
  });

  test("queries come in both shapes search distinguishes", () => {
    const shapes = corpus.questions.map((question) =>
      question.tags.includes("words-only") ? "words-only" : "punctuated",
    );
    expect(shapes.filter((shape) => shape === "words-only").length).toBeGreaterThanOrEqual(15);
    expect(shapes.filter((shape) => shape === "punctuated").length).toBeGreaterThanOrEqual(15);
  });
});
