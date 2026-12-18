import { describe, expect, test } from "bun:test";
import { KnowledgeEntryListResponse } from "@opengeni/contracts";
import { projectKnowledgeToolResultForModel } from "../../packages/runtime/src/knowledge-model-projection";
import {
  contractShownTexts,
  locateShownText,
  modelCardShownTexts,
  rangesOverlap,
  scoreQuestion,
  shownCharacters,
  summarize,
} from "./scoring";

// Numbered sentences, so any stretch of the content occurs once.
const numbered = (label: string, count: number) =>
  Array.from({ length: count }, (_, index) => `${label} sentence number ${index + 1}. `).join("");
const CONTENT = `${numbered("Opening", 30)}The vault code review happens every 30 days. ${numbered("Closing", 30)}`;
const FACT = "The vault code review happens every 30 days.";
const RANGE = { start: CONTENT.indexOf(FACT), end: CONTENT.indexOf(FACT) + FACT.length };
const ID = "5f0c1b1e-2f0a-4c55-8a51-0d6a3b2f7c11";

describe("Knowledge retrieval eval scoring", () => {
  test("ranges overlap only when they share a character", () => {
    expect(rangesOverlap({ start: 0, end: 10 }, { start: 9, end: 20 })).toBe(true);
    expect(rangesOverlap({ start: 0, end: 10 }, { start: 10, end: 20 })).toBe(false);
  });

  test("places a text by its offsets, or by search when it occurs once", () => {
    expect(locateShownText(CONTENT, FACT, RANGE).range).toEqual(RANGE);
    expect(locateShownText(CONTENT, FACT).range).toEqual(RANGE);
    // Wrong offsets are not trusted.
    expect(locateShownText(CONTENT, FACT, { start: 0, end: FACT.length }).range).toEqual(RANGE);
    // A shortened copy still starts where its excerpt starts.
    const prefix = FACT.slice(0, 20);
    expect(locateShownText(CONTENT, prefix, RANGE).range).toEqual({
      start: RANGE.start,
      end: RANGE.start + 20,
    });
  });

  test("a text that repeats or is absent stays unplaced", () => {
    expect(locateShownText(CONTENT, "Opening sentence number").range).toBeNull();
    expect(locateShownText(CONTENT, "not in the content").range).toBeNull();
    expect(locateShownText(CONTENT, "").range).toBeNull();
  });

  test("scores entry recall, passage hit and answer shown separately", () => {
    const hit = scoreQuestion({
      expectedEntryId: ID,
      range: RANGE,
      answer: "30 days",
      results: [
        { entryId: "other", shown: [] },
        { entryId: ID, shown: [locateShownText(CONTENT, FACT, RANGE)] },
      ],
    });
    expect(hit).toMatchObject({ rank: 2, entryHit: true, passageHit: true, answerShown: true });

    // Overlaps the sentence but stops before the answer.
    const partial = scoreQuestion({
      expectedEntryId: ID,
      range: RANGE,
      answer: "30 days",
      results: [{ entryId: ID, shown: [locateShownText(CONTENT, FACT.slice(0, 20), RANGE)] }],
    });
    expect(partial).toMatchObject({ rank: 1, passageHit: true, answerShown: false });

    const wrongPassage = scoreQuestion({
      expectedEntryId: ID,
      range: RANGE,
      answer: "30 days",
      results: [{ entryId: ID, shown: [locateShownText(CONTENT, CONTENT.slice(0, 200))] }],
    });
    expect(wrongPassage).toMatchObject({ entryHit: true, passageHit: false, answerShown: false });

    const absent = scoreQuestion({
      expectedEntryId: ID,
      range: RANGE,
      answer: "30 days",
      results: [{ entryId: "other", shown: [] }],
    });
    expect(absent).toMatchObject({ rank: null, entryHit: false, passageHit: false });
  });

  test("counts shared characters of overlapping texts once", () => {
    expect(
      shownCharacters([
        { text: "a".repeat(100), range: { start: 0, end: 100 } },
        { text: "a".repeat(100), range: { start: 50, end: 150 } },
        { text: "unplaced", range: null },
      ]),
    ).toBe(158);
  });

  test("the contract shows content excerpts and the preview, never title excerpts", () => {
    const shown = contractShownTexts(CONTENT, {
      excerpts: [
        { field: "title", start: 0, end: 5, text: "Vault" },
        { field: "content", ...RANGE, text: FACT },
      ],
      revision: { preview: CONTENT.slice(0, 512) },
    });
    expect(shown.map((text) => text.range)).toEqual([RANGE, { start: 0, end: 512 }]);
  });

  test("reads a model card as a string snippet or as texts with offsets", () => {
    expect(modelCardShownTexts(CONTENT, { id: ID, title: "Vault", snippet: FACT })).toEqual([
      { text: FACT, range: RANGE },
    ]);
    expect(
      modelCardShownTexts(CONTENT, {
        id: ID,
        title: FACT,
        excerpts: [
          { field: "title", text: "Vault" },
          { field: "content", text: FACT, ...RANGE },
        ],
      }),
    ).toEqual([{ text: FACT, range: RANGE }]);
    // A title is not content, even when it repeats the fact.
    expect(modelCardShownTexts(CONTENT, { id: ID, title: FACT })).toEqual([]);
  });

  test("places a repeated model snippet by its card's or more item's offset", () => {
    // The same sentence twice: only the offset says which one a snippet shows.
    const SNIPPET = "Log retention is 30 days.";
    const repeated = `${numbered("Intro", 20)}${SNIPPET} ${numbered("Middle", 20)}${SNIPPET} ${numbered("Outro", 20)}`;
    const firstAt = repeated.indexOf(SNIPPET);
    const secondAt = repeated.indexOf(SNIPPET, firstAt + 1);
    const second = { start: secondAt, end: secondAt + SNIPPET.length };
    const expected = { expectedEntryId: ID, range: second, answer: "30 days" };
    const score = (card: unknown) =>
      scoreQuestion({
        ...expected,
        results: [{ entryId: ID, shown: modelCardShownTexts(repeated, card) }],
      });

    // The card's own snippet, shown from the second occurrence.
    expect(score({ id: ID, title: "Logs", snippet: SNIPPET, at: secondAt })).toMatchObject({
      passageHit: true,
      answerShown: true,
      unlocated: 0,
    });
    // The same snippet as a more[] item, behind a main snippet from elsewhere.
    const card = {
      id: ID,
      title: "Logs",
      snippet: repeated.slice(0, 40),
      more: [
        { at: firstAt, snippet: SNIPPET },
        { at: secondAt, snippet: SNIPPET },
      ],
    };
    expect(modelCardShownTexts(repeated, card).map((text) => text.range)).toEqual([
      { start: 0, end: 40 },
      { start: firstAt, end: firstAt + SNIPPET.length },
      second,
    ]);
    expect(score(card)).toMatchObject({ passageHit: true, answerShown: true, unlocated: 0 });
    // Shown only from the first occurrence: placed there, so not a hit.
    expect(score({ id: ID, title: "Logs", snippet: SNIPPET, at: firstAt })).toMatchObject({
      passageHit: false,
      answerShown: false,
      unlocated: 0,
    });
    // Without a usable offset a repeated text stays unplaced rather than guessed.
    expect(score({ id: ID, title: "Logs", snippet: SNIPPET, at: secondAt + 3 })).toMatchObject({
      passageHit: false,
      unlocated: 1,
    });
    // A wrong offset on a text that occurs once still falls back to finding it.
    const unique = repeated.slice(secondAt - 30, secondAt + 10);
    expect(modelCardShownTexts(repeated, { id: ID, snippet: unique, at: 0 })[0]!.range).toEqual({
      start: secondAt - 30,
      end: secondAt + 10,
    });
  });

  test("scores today's model-visible copy through the exported projection", () => {
    const chunkStart = RANGE.start - 600;
    const chunk = CONTENT.slice(chunkStart, chunkStart + 1200);
    const response = KnowledgeEntryListResponse.parse({
      entries: [
        {
          id: ID,
          scope: "workspace",
          version: 1,
          publishedRevisionId: ID,
          latestRevisionId: ID,
          archived: false,
          createdAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-01T00:00:00.000Z",
          score: 1,
          excerpts: [{ field: "content", start: chunkStart, end: chunkStart + 1200, text: chunk }],
          revision: {
            id: ID,
            entryId: ID,
            number: 1,
            change: "upsert",
            previousRevisionId: null,
            restoredFromRevisionId: null,
            createdAt: "2026-01-01T00:00:00.000Z",
            createdBySessionId: null,
            reviewBatchId: null,
            outcome: "published",
            title: "Vault",
            kind: "note",
            preview: CONTENT.slice(0, 512),
            groupIds: [],
            sourceKind: null,
          },
        },
      ],
      nextCursor: null,
      searchMode: "hybrid",
    });
    const contract = scoreQuestion({
      expectedEntryId: ID,
      range: RANGE,
      answer: "30 days",
      results: response.entries.map((entry) => ({
        entryId: entry.id,
        shown: contractShownTexts(CONTENT, entry),
      })),
    });
    expect(contract).toMatchObject({ passageHit: true, answerShown: true });

    const projected = projectKnowledgeToolResultForModel(
      { serverId: "opengeni", toolName: "knowledge_search" },
      { content: [{ type: "text", text: JSON.stringify(response) }] },
    );
    const [content] = projected.content;
    const cards = (
      JSON.parse(content!.type === "text" ? content!.text : "{}") as {
        entries: Array<{ id: string }>;
      }
    ).entries;
    expect(cards.map((card) => card.id)).toEqual([ID]);
    const model = scoreQuestion({
      expectedEntryId: ID,
      range: RANGE,
      answer: "30 days",
      results: cards.map((card) => ({
        entryId: card.id,
        shown: modelCardShownTexts(CONTENT, card),
      })),
    });
    // The card must show some content and place it; whether it reaches the
    // answering sentence is what the eval measures, not what this test fixes.
    expect(model.entryHit).toBe(true);
    expect(model.shownChars).toBeGreaterThan(0);
    expect(model.unlocated).toBe(0);
  });

  test("summarizes shares over all questions", () => {
    const base = { answerShown: false, shownChars: 100, unlocated: 0 };
    const summary = summarize([
      { ...base, rank: 1, entryHit: true, passageHit: true, answerShown: true },
      { ...base, rank: 4, entryHit: true, passageHit: false },
      { ...base, rank: null, entryHit: false, passageHit: false, shownChars: 0 },
      { ...base, rank: null, entryHit: false, passageHit: false, shownChars: 0 },
    ]);
    expect(summary).toMatchObject({
      questions: 4,
      entryRecall: 0.5,
      firstResult: 0.25,
      passageHit: 0.25,
      answerShown: 0.25,
      meanShownChars: 100,
    });
    expect(summary.meanReciprocalRank).toBeCloseTo((1 + 0.25) / 4);
  });
});
