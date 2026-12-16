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
    // Only the place holding all three words is listed, without the stray
    // earlier "termination"s and the later lone "notice".
    expect(found.terms).toEqual({ matched: 3, of: 3 });
    expect(found.matches.map((match) => match.at)).toEqual([text.indexOf("period of notice")]);
    expect(found.matches[0]!.snippet).toContain("notice for termination");
    expect(found.more).toBe(false);
  });

  test("the strongest passage is found even when it lacks the rarest word", () => {
    // "supplier" occurs once, in a directory; the other three words occur
    // together in two later clauses.
    const first = "Renewal requires a notice period of ninety days.";
    const second = "The notice period before renewal is sixty days.";
    const text = `Supplier directory. ${filler("zz", 4_000)} ${first} ${filler("qq", 4_000)} ${second} ${filler("yy", 2_000)}`;
    const found = findKnowledgePassages(text, "supplier renewal notice period");
    expect(found.mode).toBe("terms");
    expect(found.terms).toEqual({ matched: 3, of: 4 });
    expect(found.matches.map((match) => match.at)).toEqual([
      text.indexOf("Renewal requires"),
      text.indexOf("notice period before renewal"),
    ]);
    expect(found.more).toBe(false);
    // The page opens at the clause, not at the directory.
    const read = readKnowledgeContent(text, { find: "supplier renewal notice period" });
    expect(read.contentRange.start).toBe(text.indexOf("Renewal requires") - 200);
  });

  test("words that occur only apart match nothing", () => {
    const text = `renewal ${filler("zz", 2_000)} notice ${filler("qq", 2_000)} period`;
    expect(findKnowledgePassages(text, "renewal notice period")).toEqual({
      mode: "none",
      matches: [],
      more: false,
    });
  });

  test("continuing past the listed term matches skips nothing that more promised", () => {
    const strong = (index: number) =>
      `Clause ${String(index).padStart(2, "0")}: renewal notice period. `;
    const gap = filler("zz", 1_000);
    // An earlier, weaker passage (two of the words), then twelve strong ones.
    const text = `renewal notice only. ${gap}${Array.from({ length: 12 }, (_, index) => `${strong(index)}${gap}`).join("")}`;
    const at = (index: number) => text.indexOf(strong(index)) + "Clause NN: ".length;
    const found = findKnowledgePassages(text, "period renewal notice");
    expect(found.terms).toEqual({ matched: 3, of: 3 });
    expect(found.matches.map((match) => match.at)).toEqual(
      Array.from({ length: 10 }, (_, index) => at(index)),
    );
    expect(found.more).toBe(true);
    // Everything `more` promised lies after the last listed match. The weaker
    // earlier passage was never part of the list, so nothing is left behind.
    const rest = findKnowledgePassages(text, "period renewal notice", found.matches.at(-1)!.at + 1);
    expect(rest.matches.map((match) => match.at)).toEqual([at(10), at(11)]);
    expect(rest.more).toBe(false);
  });

  test("more than ten term matches page through without a loss or a repeat", () => {
    const strong = (index: number) =>
      `Clause ${String(index).padStart(2, "0")}: renewal notice period. `;
    const gap = filler("zz", 1_000);
    const text = Array.from({ length: 23 }, (_, index) => `${strong(index)}${gap}`).join("");
    const expected = Array.from(
      { length: 23 },
      (_, index) => text.indexOf(strong(index)) + "Clause NN: ".length,
    );
    const listed: number[] = [];
    let offset = 0;
    for (let pages = 0; pages < 5; pages += 1) {
      const found = findKnowledgePassages(text, "period renewal notice", offset);
      expect(found.terms).toEqual({ matched: 3, of: 3 });
      listed.push(...found.matches.map((match) => match.at));
      if (!found.more) break;
      offset = found.matches.at(-1)!.at + 1;
    }
    expect(listed).toEqual(expected);
  });

  test("a match is never reported before the offset, also inside a surrogate pair", () => {
    const text = Array.from({ length: 11 }, () => "🚀").join(" ");
    const first = findKnowledgePassages(text, "🚀");
    expect(first.matches).toHaveLength(10);
    expect(first.more).toBe(true);
    const tenth = first.matches.at(-1)!.at;
    // One UTF-16 unit on is the middle of the tenth rocket.
    const rest = findKnowledgePassages(text, "🚀", tenth + 1);
    expect(rest.matches.map((match) => match.at)).toEqual([tenth + 3]);
    expect(rest.more).toBe(false);
    // The same bound for words: 𠀀𠀁 is two letters outside the basic plane.
    const text2 = `𠀀𠀁 notice ${filler("zz", 2_000)} 𠀀𠀁 notice`;
    const terms = findKnowledgePassages(text2, "notice 𠀀𠀁", 1);
    expect(terms.mode).toBe("terms");
    expect(terms.matches.map((match) => match.at)).toEqual([text2.lastIndexOf("𠀀𠀁")]);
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
