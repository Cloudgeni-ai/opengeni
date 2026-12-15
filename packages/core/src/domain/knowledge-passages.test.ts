import { describe, expect, test } from "bun:test";
import { findKnowledgePassages, readKnowledgeContent } from "./knowledge-passages";

const filler = (label: string, length: number): string =>
  `${label} `.repeat(Math.ceil(length / (label.length + 1))).slice(0, length);

/** No unpaired surrogate: the text survives a UTF-8 round trip unchanged. */
const wellFormed = (text: string): boolean => Buffer.from(text, "utf8").toString("utf8") === text;

// A long source: the answer sits far past the first page.
const CLAUSE = "Either party may terminate with a notice period of ninety days.";
const BEFORE = filler("background", 40_000);
const AFTER = filler("appendix", 30_000);
const LONG = `${BEFORE}${CLAUSE} ${AFTER}`;

describe("reading a Knowledge entry in pages", () => {
  test("without find the page starts at the offset and reports where to continue", () => {
    const first = readKnowledgeContent(LONG, {});
    expect(first.content).toBe(LONG.slice(0, 8_000));
    expect(first.contentRange).toEqual({
      start: 0,
      end: 8_000,
      total: LONG.length,
      nextOffset: 8_000,
    });
    expect(first).not.toHaveProperty("find");
    const last = readKnowledgeContent(LONG, { offset: LONG.length - 100, maxChars: 16_000 });
    expect(last.content).toBe(LONG.slice(-100));
    expect(last.contentRange.nextOffset).toBeNull();
  });

  test("an offset past the end reads nothing instead of an inverted range", () => {
    const read = readKnowledgeContent("short", { offset: 99 });
    expect(read.content).toBe("");
    expect(read.contentRange).toEqual({ start: 5, end: 5, total: 5, nextOffset: null });
  });

  test("a blank find is an ordinary read", () => {
    expect(readKnowledgeContent(LONG, { find: "   " })).toEqual(readKnowledgeContent(LONG, {}));
  });

  test("find opens the page just before the first match", () => {
    const read = readKnowledgeContent(LONG, { find: "notice period" });
    const at = LONG.indexOf("notice period");
    expect(read.find).toEqual({
      mode: "phrase",
      matches: [{ at, snippet: expect.stringContaining("notice period of ninety days") }],
      more: false,
    });
    expect(read.contentRange.start).toBe(at - 200);
    expect(read.content).toContain(CLAUSE);
    expect(read.content.length).toBe(8_000);
  });

  test("a miss returns no page of unrelated text", () => {
    const read = readKnowledgeContent(LONG, { find: "indemnification" });
    expect(read.content).toBe("");
    expect(read.contentRange).toEqual({ start: 0, end: 0, total: LONG.length, nextOffset: null });
    expect(read.find).toEqual({ mode: "none", matches: [], more: false });
  });

  test("find with an offset lists only later matches and reads from the offset", () => {
    const text = `alpha renewal. ${filler("x", 500)} beta renewal. ${filler("y", 500)} gamma renewal.`;
    const all = readKnowledgeContent(text, { find: "renewal" });
    expect(all.find!.matches).toHaveLength(3);
    const second = all.find!.matches[1]!.at;
    const rest = readKnowledgeContent(text, { find: "renewal", offset: second + 1, maxChars: 50 });
    expect(rest.contentRange.start).toBe(second + 1);
    expect(rest.find!.matches.map((match) => match.at)).toEqual([all.find!.matches[2]!.at]);
  });
});

describe("finding passages inside an entry", () => {
  test("a phrase ignores case and line breaks, and offsets address the original text", () => {
    const text = "Intro İstanbul office.\nThe Notice\n  Period is ninety days.";
    const found = findKnowledgePassages(text, "notice period");
    expect(found.mode).toBe("phrase");
    expect(text.slice(found.matches[0]!.at, found.matches[0]!.at + 6)).toBe("Notice");
    expect(found.matches[0]!.snippet).toContain("The Notice Period is ninety days.");
  });

  test("characters that are regular-expression syntax are matched literally", () => {
    const text = "Rate: 4.5% (net) [see a+b] for C++ and $5.";
    for (const query of ["4.5%", "(net)", "[see a+b]", "C++", "$5."]) {
      const found = findKnowledgePassages(text, query);
      expect(found.mode).toBe("phrase");
      expect(text.slice(found.matches[0]!.at).startsWith(query)).toBe(true);
    }
    expect(findKnowledgePassages("abc", "a.c").mode).toBe("none");
  });

  test("ten matches are listed and the rest reported", () => {
    const text = "term ".repeat(25);
    const found = findKnowledgePassages(text, "term");
    expect(found.matches.map((match) => match.at)).toEqual(
      Array.from({ length: 10 }, (_, index) => index * 5),
    );
    expect(found.more).toBe(true);
    expect(findKnowledgePassages("term ".repeat(10), "term").more).toBe(false);
  });

  test("words that never appear as a phrase are found where they occur together", () => {
    const together = "The period of notice for termination is ninety days.";
    const text = `${filler("termination", 3_000)} ${filler("zz", 5_000)} ${together} ${filler("qq", 5_000)} notice board`;
    const found = findKnowledgePassages(text, "termination notice period");
    expect(found.mode).toBe("terms");
    // The place holding all three words comes first.
    const best = found.matches[0]!;
    expect(best.at).toBe(text.indexOf("period of notice"));
    expect(best.snippet).toContain("notice for termination");
  });

  test("a single word that is absent matches nothing", () => {
    expect(findKnowledgePassages(LONG, "indemnification")).toEqual({
      mode: "none",
      matches: [],
      more: false,
    });
    expect(findKnowledgePassages(LONG, "indemnification liability").mode).toBe("none");
  });

  test("a snippet never splits a surrogate pair", () => {
    const text = `${"🚀".repeat(60)} launch window ${"🚀".repeat(120)}`;
    const found = findKnowledgePassages(text, "launch window");
    expect(wellFormed(found.matches[0]!.snippet)).toBe(true);
    const read = readKnowledgeContent(`${"🚀".repeat(150)}x launch`, { find: "launch" });
    expect(wellFormed(read.content)).toBe(true);
  });
});
