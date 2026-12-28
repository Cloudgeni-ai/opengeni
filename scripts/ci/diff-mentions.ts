import { execFileSync } from "node:child_process";
import { ensureDiffBlobs } from "./git-blobs";

/**
 * Tests that mention what a change touched: a symbol on a changed line (a
 * flag, constant, chunk or route name) or a phrase of changed text (prompt
 * wording, copy, an error message) that the test asserts on. Dependency
 * distance cannot tell these apart when every candidate reaches the change
 * through the same large module; the text they assert on can.
 */
export type ChangedText = {
  /** Code names of at least 8 characters on changed lines, outside tests. */
  symbols: ReadonlySet<string>;
  /** Changed lines outside tests, without their `+`/`-` marker. */
  text: string;
  /** Word trigrams of `text`, to find candidate phrases cheaply. */
  trigrams: ReadonlySet<string>;
};

const TEST_PATH = /\.(?:test\.tsx?|integration\.ts|e2e\.ts)$/;
/** Recorded data a test reads links to it by path (the graph), not by its text. */
const FIXTURE_PATH = /(?:^|\/)(?:__fixtures__|fixtures?)\//;
const SYMBOL = /[A-Za-z_$][\w$-]*[\w$]/g;
const MIN_SYMBOL_LENGTH = 8;
/** JavaScript's own names (`setTimeout`, `endsWith`), which say nothing about a change. */
const BUILT_IN_NAMES = new Set(
  [
    globalThis,
    Object.prototype,
    Function.prototype,
    Array.prototype,
    String.prototype,
    Number.prototype,
    Promise.prototype,
    Map.prototype,
    Set.prototype,
    Date.prototype,
    RegExp.prototype,
    Error.prototype,
    Object,
    Array,
    String,
    Number,
    Promise,
    JSON,
    Math,
    Reflect,
  ].flatMap((value) => Object.getOwnPropertyNames(value)),
);
/** A code name, not an English word: camelCase, SCREAMING_CASE, kebab-case or with digits. */
function isCodeName(symbol: string) {
  return (
    symbol.length >= MIN_SYMBOL_LENGTH &&
    /.[A-Z_\d-]/.test(symbol) &&
    /[a-zA-Z]{3}/.test(symbol) &&
    !BUILT_IN_NAMES.has(symbol)
  );
}
/** A quoted phrase of at least four words. */
const PHRASE = /(["'`])((?:(?!\1)[^\\\n$]){24,})\1/g;
/** A mention shared by more tests than this says nothing about any one of them. */
export const MENTION_MAX_DOCUMENT_FREQUENCY = 16;
/** Changed text read from one diff, so a lock file or generated file cannot dominate. */
const MAX_CHANGED_TEXT_BYTES = 4 * 1024 * 1024;

function words(text: string) {
  return text.toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? [];
}

function trigramsOf(list: readonly string[]) {
  const trigrams: string[] = [];
  for (let index = 0; index + 2 < list.length; index++)
    trigrams.push(`${list[index]} ${list[index + 1]} ${list[index + 2]}`);
  return trigrams;
}

/** The changed text of a unified diff, skipping tests, fixtures and binary hunks. */
export function changedTextOfDiff(diff: string): ChangedText {
  const lines: string[] = [];
  let size = 0;
  let include = false;
  for (const line of diff.split("\n")) {
    if (line.startsWith("diff --git ")) {
      include = false;
      continue;
    }
    if (line.startsWith("+++ ") || line.startsWith("--- ")) {
      const path = line.slice(4).replace(/^[ab]\//, "");
      if (path !== "/dev/null") include = !TEST_PATH.test(path) && !FIXTURE_PATH.test(path);
      continue;
    }
    if (!include || !(line.startsWith("+") || line.startsWith("-"))) continue;
    if (size + line.length > MAX_CHANGED_TEXT_BYTES) break;
    size += line.length;
    lines.push(line.slice(1));
  }
  const text = lines.join("\n");
  const symbols = new Set((text.match(SYMBOL) ?? []).filter(isCodeName));
  return { symbols, text, trigrams: new Set(trigramsOf(words(text))) };
}

/** `git diff` of a PR, as `gitChangedFiles` compares it (merge base to head). */
export function gitDiff(base: string, head: string): string {
  ensureDiffBlobs(process.cwd(), base, head);
  return execFileSync(
    "git",
    ["diff", "--unified=0", "--no-color", "--no-ext-diff", `${base}...${head}`],
    {
      encoding: "utf8",
      maxBuffer: 512 * 1024 * 1024,
    },
  );
}

/** What one test mentions of the change: changed symbols and changed phrases. */
export function testMentions(source: string, changed: ChangedText): Set<string> {
  const found = new Set<string>();
  if (changed.text.length === 0) return found;
  for (const symbol of source.match(SYMBOL) ?? []) {
    if (changed.symbols.has(symbol)) found.add(symbol);
  }
  for (const match of source.matchAll(PHRASE)) {
    const phrase = match[2]!;
    const phraseWords = words(phrase);
    if (phraseWords.length < 4) continue;
    if (!trigramsOf(phraseWords).some((trigram) => changed.trigrams.has(trigram))) continue;
    if (changed.text.includes(phrase)) found.add(phrase);
  }
  return found;
}

/**
 * A relevance score per test that mentions the change: its most specific
 * mention, weighing `log2(1 + tests / testsMentioningIt)`, so a flag name only
 * three tests use outweighs a word half the suite uses. Mentions shared by
 * more than MENTION_MAX_DOCUMENT_FREQUENCY tests are ignored. The most
 * specific mention, not the sum, so a long test is not favoured for its length.
 */
export function mentionScores(
  tests: readonly string[],
  changed: ChangedText,
  read: (path: string) => string | null,
): Map<string, number> {
  const mentions = new Map<string, Set<string>>();
  const frequency = new Map<string, number>();
  for (const test of new Set(tests)) {
    const source = read(test);
    if (source === null) continue;
    const found = testMentions(source, changed);
    if (found.size === 0) continue;
    mentions.set(test, found);
    for (const mention of found) frequency.set(mention, (frequency.get(mention) ?? 0) + 1);
  }
  const total = Math.max(1, new Set(tests).size);
  const scores = new Map<string, number>();
  for (const [test, found] of mentions) {
    let score = 0;
    for (const mention of found) {
      const count = frequency.get(mention)!;
      if (count <= MENTION_MAX_DOCUMENT_FREQUENCY)
        score = Math.max(score, Math.log2(1 + total / count));
    }
    if (score > 0) scores.set(test, score);
  }
  return scores;
}
