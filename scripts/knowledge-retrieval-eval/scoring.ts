/** Pure scoring for the Knowledge retrieval eval. No database, no provider. */

export type Range = { start: number; end: number };

/** Text of an entry's content that a result shows, with where it sits when known. */
export type ShownText = { text: string; range: Range | null };

export type RankedResult = { entryId: string; shown: ShownText[] };

export type QuestionScore = {
  /** 1-based position of the expected entry, or null when it is not returned. */
  rank: number | null;
  entryHit: boolean;
  /** The expected entry is returned and a located text of it overlaps the expected range. */
  passageHit: boolean;
  /** A located text overlapping the expected range contains the answer itself. */
  answerShown: boolean;
  /** Characters of the expected entry's content the result shows. */
  shownChars: number;
  /** Shown texts of the expected entry that could not be placed in its content. */
  unlocated: number;
};

export function rangesOverlap(left: Range, right: Range): boolean {
  return left.start < right.end && right.start < left.end;
}

export function scoreQuestion(input: {
  expectedEntryId: string;
  range: Range;
  answer: string;
  results: readonly RankedResult[];
}): QuestionScore {
  const index = input.results.findIndex((result) => result.entryId === input.expectedEntryId);
  if (index < 0)
    return {
      rank: null,
      entryHit: false,
      passageHit: false,
      answerShown: false,
      shownChars: 0,
      unlocated: 0,
    };
  const shown = input.results[index]!.shown;
  const overlapping = shown.filter((text) => text.range && rangesOverlap(text.range, input.range));
  return {
    rank: index + 1,
    entryHit: true,
    passageHit: overlapping.length > 0,
    answerShown: overlapping.some((text) => text.text.includes(input.answer)),
    shownChars: shownCharacters(shown),
    unlocated: shown.filter((text) => text.range === null).length,
  };
}

/** Characters shown, counting text that two excerpts share once. */
export function shownCharacters(shown: readonly ShownText[]): number {
  const placed = shown
    .flatMap((text) => (text.range ? [text.range] : []))
    .sort((left, right) => left.start - right.start);
  let total = shown.reduce((sum, text) => sum + (text.range ? 0 : text.text.length), 0);
  let covered = 0;
  for (const range of placed) {
    const start = Math.max(range.start, covered);
    if (range.end > start) total += range.end - start;
    covered = Math.max(covered, range.end);
  }
  return total;
}

type Offsets = { start?: number | undefined; end?: number | undefined };

/**
 * Places a shown text in the entry's content. Offsets are trusted only when
 * the content at those offsets is that text; otherwise the text is searched
 * for, and a text that occurs more than once (or not at all) stays unplaced
 * rather than being credited to the first occurrence.
 */
export function locateShownText(content: string, text: string, offsets: Offsets = {}): ShownText {
  if (!text) return { text, range: null };
  const { start, end } = offsets;
  if (
    start !== undefined &&
    end !== undefined &&
    Number.isInteger(start) &&
    Number.isInteger(end) &&
    start >= 0 &&
    end > start &&
    end <= content.length
  ) {
    const stored = content.slice(start, end);
    // A copy may be shortened (a prefix) or trimmed; it still starts where it says.
    if (stored === text) return { text, range: { start, end } };
    if (stored.startsWith(text)) return { text, range: { start, end: start + text.length } };
  }
  const first = content.indexOf(text);
  if (first < 0 || content.indexOf(text, first + 1) >= 0) return { text, range: null };
  return { text, range: { start: first, end: first + text.length } };
}

type ContractExcerpt = { field: string; start: number; end: number; text: string };

/**
 * The content text one entry of the complete knowledge_search response shows: its
 * content excerpts and its preview (the start of the content).
 */
export function contractShownTexts(
  content: string,
  entry: {
    excerpts?: readonly ContractExcerpt[] | undefined;
    revision?: { preview?: string | undefined } | undefined;
  },
): ShownText[] {
  const shown = (entry.excerpts ?? [])
    .filter((excerpt) => excerpt.field === "content")
    .map((excerpt) => locateShownText(content, excerpt.text, excerpt));
  const preview = entry.revision?.preview;
  if (preview) shown.push(locateShownText(content, preview, { start: 0, end: preview.length }));
  return shown;
}

const CONTENT_KEYS = new Set([
  "snippet",
  "snippets",
  "excerpt",
  "excerpts",
  "passage",
  "passages",
  "preview",
  "content",
  "match",
  "matches",
]);

/**
 * The content texts of one model-visible search card. The card's shape belongs
 * to `projectKnowledgeToolResultForModel` and may change, so this reads any
 * snippet, excerpt, passage or preview it carries, as a string or as an object
 * with `text` and optional `start`/`end`. Title excerpts are not content.
 *
 * A snippet is placed by the offset its own card or `more[]` item gives in
 * `at`: it starts there and runs for its own length, which is checked against
 * the content. The card's main snippet has no `at` when it is the start of the
 * entry, so it is tried at 0. Only a snippet whose offset does not check out
 * falls back to being searched for, where a text that occurs more than once
 * stays unplaced.
 */
export function modelCardShownTexts(content: string, card: unknown): ShownText[] {
  const shown: ShownText[] = [];
  const number = (value: unknown) => (typeof value === "number" ? value : undefined);
  const visit = (value: unknown, key: string, depth: number): void => {
    if (depth > 6) return;
    if (typeof value === "string") {
      if (CONTENT_KEYS.has(key)) shown.push(locateShownText(content, value));
      return;
    }
    if (Array.isArray(value)) {
      for (const item of value) visit(item, key, depth + 1);
      return;
    }
    if (!value || typeof value !== "object") return;
    const record = value as Record<string, unknown>;
    if (CONTENT_KEYS.has(key) && typeof record.text === "string") {
      if (record.field === "title") return;
      shown.push(
        locateShownText(content, record.text, {
          start: number(record.start),
          end: number(record.end),
        }),
      );
      return;
    }
    let children = Object.entries(record);
    if (typeof record.snippet === "string") {
      // The card itself (depth 0) or one of its `more[]` items.
      const start = number(record.at) ?? (depth === 0 ? 0 : undefined);
      shown.push(
        locateShownText(content, record.snippet, {
          start,
          end: start === undefined ? undefined : start + record.snippet.length,
        }),
      );
      children = children.filter(([childKey]) => childKey !== "snippet");
    }
    for (const [childKey, child] of children) visit(child, childKey, depth + 1);
  };
  visit(card, "", 0);
  return shown;
}

export type Summary = {
  questions: number;
  entryRecall: number;
  firstResult: number;
  meanReciprocalRank: number;
  passageHit: number;
  answerShown: number;
  /** Mean over questions whose expected entry was returned. */
  meanShownChars: number;
  unlocated: number;
};

export function summarize(scores: readonly QuestionScore[]): Summary {
  const count = scores.length;
  const share = (predicate: (score: QuestionScore) => boolean) =>
    count === 0 ? 0 : scores.filter(predicate).length / count;
  const returned = scores.filter((score) => score.entryHit);
  return {
    questions: count,
    entryRecall: share((score) => score.entryHit),
    firstResult: share((score) => score.rank === 1),
    meanReciprocalRank:
      count === 0
        ? 0
        : scores.reduce((total, score) => total + (score.rank ? 1 / score.rank : 0), 0) / count,
    passageHit: share((score) => score.passageHit),
    answerShown: share((score) => score.answerShown),
    meanShownChars:
      returned.length === 0
        ? 0
        : returned.reduce((total, score) => total + score.shownChars, 0) / returned.length,
    unlocated: scores.reduce((total, score) => total + score.unlocated, 0),
  };
}
