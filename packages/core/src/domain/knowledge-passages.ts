/**
 * Paginated reads of one Knowledge entry's text, with an optional search
 * inside it. Offsets are UTF-16 code units of the entry's content, the same
 * units the search index and `knowledge_get` already use.
 *
 * A long source can be hundreds of pages. Reading it from the start in pages
 * is the only way to reach a passage unless the reader already has an offset;
 * `find` supplies one without any index, so it also works for an entry whose
 * vector index is still pending or unavailable.
 */

export const KNOWLEDGE_READ_DEFAULT_CHARS = 8_000;
export const KNOWLEDGE_READ_MAX_CHARS = 16_000;
export const KNOWLEDGE_FIND_MAX_CHARS = 200;

const MAX_MATCHES = 10;
/** A page opened by `find` starts at most this far before the first match. */
const LEAD_CHARS = 200;
/** Distinct terms count as one passage when they all start within this span. */
const TERM_WINDOW_CHARS = 300;
const SNIPPET_BEFORE_CHARS = 80;
const SNIPPET_AFTER_CHARS = 160;

export type KnowledgePassageMatch = { at: number; snippet: string };

export type KnowledgeFindResult = {
  /**
   * `phrase`: the text occurs in the entry as written, ignoring case and line
   * breaks. `terms`: it occurs nowhere in the entry, so these are the places
   * where the most of its words occur close together, as whole words. `none`:
   * nothing matches at or after the offset.
   */
  mode: "phrase" | "terms" | "none";
  /** `terms` only: how many of the query's distinct words every match holds. */
  terms?: { matched: number; of: number };
  /** In reading order. */
  matches: KnowledgePassageMatch[];
  /**
   * Further matches of the same kind exist after the listed ones; an `offset`
   * just past the last listed match continues with them.
   */
  more: boolean;
};

export type KnowledgeContentRead = {
  content: string;
  contentRange: { start: number; end: number; total: number; nextOffset: number | null };
  find?: KnowledgeFindResult;
};

export type KnowledgeContentReadInput = {
  offset?: number | undefined;
  maxChars?: number | undefined;
  find?: string | undefined;
};

/**
 * One page of an entry's content.
 *
 * Without `find` the page starts at `offset` (default 0). With `find` and no
 * `offset` it starts shortly before the first match, or is empty when nothing
 * matches, so a miss costs no page of unrelated text. With both, the page
 * starts at `offset` and only matches at or after it are listed, which is how a
 * reader continues past the listed matches.
 *
 * The lead before the first match is 200 characters, or a quarter of the page
 * when that is less, so the match always starts inside the page and most of a
 * small page follows it.
 */
export function readKnowledgeContent(
  content: string,
  input: KnowledgeContentReadInput,
): KnowledgeContentRead {
  const total = content.length;
  const maxChars = input.maxChars ?? KNOWLEDGE_READ_DEFAULT_CHARS;
  const query = input.find?.trim();
  const from = Math.min(input.offset ?? 0, total);
  if (!query) return page(content, from, maxChars);
  const find = findKnowledgePassages(content, query, from);
  if (input.offset !== undefined) return { ...page(content, from, maxChars), find };
  const first = find.matches[0];
  if (!first) {
    return { content: "", contentRange: { start: 0, end: 0, total, nextOffset: null }, find };
  }
  const lead = Math.min(LEAD_CHARS, Math.floor(maxChars / 4));
  return { ...page(content, Math.max(0, first.at - lead), maxChars), find };
}

/**
 * The answer of a read that returned no entry. A read that named a revision
 * says so: that exact revision is not readable here (the entry was archived or
 * withdrawn, a pending proposal was replaced or decided, or it was never the
 * caller's to read). No other revision is returned in its place, because
 * offsets measured in one revision are other text in another.
 */
export function knowledgeEntryNotFound(revisionId?: string | undefined): {
  found: false;
  reason?: "revision_not_readable";
} {
  return revisionId === undefined
    ? { found: false }
    : { found: false, reason: "revision_not_readable" };
}

/**
 * The page of at most `maxChars` units at `start`. Neither edge splits a
 * surrogate pair: a start inside a pair moves to the pair's start, and an end
 * inside a pair moves before it, so every page is well-formed text and
 * `nextOffset` always opens on a whole character.
 */
function page(content: string, offset: number, maxChars: number): KnowledgeContentRead {
  const start = wholeUnit(content, offset);
  let end = wholeUnit(content, Math.min(content.length, start + maxChars));
  // A budget too small for the one character at `start` still returns it,
  // because an empty page with the same `nextOffset` would never advance.
  if (end <= start) end = Math.min(content.length, start + unitsAt(content, start));
  return {
    content: content.slice(start, end),
    contentRange: {
      start,
      end,
      total: content.length,
      nextOffset: end < content.length ? end : null,
    },
  };
}

/**
 * Matches at or after `from`, in reading order.
 *
 * What counts as a match never depends on `from`: the matches are fixed by the
 * whole text, and `from` only chooses where the listing starts. Continuing from
 * just past the last listed match therefore lists exactly what one unbounded
 * listing would have listed next, with nothing skipped, repeated or regrouped.
 *
 * When the text occurs nowhere as written, the matches are the passages that
 * hold the most of its distinct words close together (at least two), and only
 * those: a passage with fewer of the words is not listed. Listing one strength
 * in reading order is what lets `more` promise something a later `from` can
 * reach, which a best-first list of mixed strengths cannot do.
 */
export function findKnowledgePassages(
  content: string,
  query: string,
  from = 0,
): KnowledgeFindResult {
  const words = query.split(/\s+/u).filter(Boolean);
  if (!words.length) return nothing();
  const phrase = words.map(escapeRegExp).join("\\s+");
  const listed = occurrences(content, phrase, from, MAX_MATCHES + 1);
  if (listed.length) {
    return {
      mode: "phrase",
      matches: listed.slice(0, MAX_MATCHES).map((at) => match(content, at)),
      more: listed.length > MAX_MATCHES,
    };
  }
  // The phrase occurs, only before `from`: its listing has simply ended.
  if (from > 0 && occurrences(content, phrase, 0, 1).length) return nothing();
  const terms = new Map<string, number>();
  for (const token of wordTokens(query)) {
    // One-character words are too common to locate a passage. Every other
    // distinct word counts; the query is short, so there is no cap to hide one.
    if (token.word.length > 1 && !terms.has(token.word)) terms.set(token.word, terms.size);
  }
  // A single word that did not match as a phrase cannot match as a term.
  if (terms.size < 2) return nothing();
  const passages = termPassages(content, terms, from);
  // The strongest kind of passage that still has one at or after `from`.
  let strongest = passages.length - 1;
  while (strongest >= 2 && passages[strongest]!.length === 0) strongest -= 1;
  if (strongest < 2) return nothing();
  const found = passages[strongest]!;
  return {
    mode: "terms",
    terms: { matched: strongest, of: terms.size },
    matches: found.slice(0, MAX_MATCHES).map((at) => match(content, at)),
    more: found.length > MAX_MATCHES,
  };
}

function nothing(): KnowledgeFindResult {
  return { mode: "none", matches: [], more: false };
}

/**
 * For every strength k (a passage holding k distinct terms), the starts of the
 * first passages at or after `from`: one more than a page, to know whether
 * more follow. Index 0 and 1 stay empty.
 *
 * The passages of a strength are fixed by the whole text. Reading from the
 * start, a term occurrence opens a passage of strength k when at least k
 * distinct terms start within the span after it and it lies after every
 * earlier passage of that strength or a greater one; the passage is then
 * narrowed to the shortest run of occurrences that still holds k terms and
 * ends where the k-th was first reached. Because every occurrence can open a
 * passage, the strongest one is found whichever of the terms it lacks, and
 * because the rest of a passage opens nothing, reading on from inside one
 * does not list its remainder as a weaker match.
 *
 * The text is read once. Only the occurrences inside one span are held at a
 * time, and a page per strength, so the work and memory do not depend on how
 * often a term occurs and no occurrence is ever left uncounted.
 */
function termPassages(
  content: string,
  terms: ReadonlyMap<string, number>,
  from: number,
): number[][] {
  const passages: number[][] = Array.from({ length: terms.size + 1 }, () => []);
  // The last occurrence of the latest passage of each strength.
  const through = new Array<number>(terms.size + 1).fill(-1);
  // Occurrences whose span is not complete yet, in reading order. Each of them
  // starts within the span of the first, so the first one's span is all of them.
  const open: { at: number; term: number }[] = [];
  const seen = new Set<number>();
  const close = (): void => {
    const opener = open[0]!;
    seen.clear();
    for (let last = 0; last < open.length && seen.size < terms.size; last += 1) {
      const before = seen.size;
      seen.add(open[last]!.term);
      const strength = seen.size;
      // Only the occurrence that first brings the span to this strength.
      if (strength === before || strength < 2) continue;
      // An occurrence inside an earlier passage of this strength or a greater
      // one opens nothing: that place is already a passage.
      if (through.some((end, other) => other >= strength && opener.at <= end)) continue;
      through[strength] = open[last]!.at;
      const listed = passages[strength]!;
      if (listed.length > MAX_MATCHES) continue;
      // The latest start that still holds `strength` terms up to here: the
      // passage without a stray earlier word.
      const held = new Set<number>();
      let first = last;
      for (; ; first -= 1) {
        held.add(open[first]!.term);
        if (held.size === strength) break;
      }
      if (open[first]!.at >= from) listed.push(open[first]!.at);
    }
    open.shift();
  };
  for (const token of wordTokens(content)) {
    const term = terms.get(token.word);
    if (term === undefined) continue;
    while (open.length && open[0]!.at + TERM_WINDOW_CHARS < token.at) close();
    open.push({ at: token.at, term });
  }
  while (open.length) close();
  return passages;
}

/**
 * The words of a text with where each starts: runs of letters, digits and
 * combining marks, lowercased and in composed form. The query and the source
 * are split by this one rule, so a query word matches a whole word of the
 * source and never a fragment of a longer one.
 */
function* wordTokens(text: string): Generator<{ at: number; word: string }> {
  const expression = /[\p{L}\p{N}\p{M}]+/gu;
  for (let found = expression.exec(text); found; found = expression.exec(text)) {
    yield { at: found.index, word: found[0].normalize("NFC").toLowerCase() };
  }
}

/**
 * Where a pattern occurs at or after `from`, in reading order. Every
 * occurrence is listed, also one that begins inside the previous one, so the
 * list from a later `from` is always the tail of the list from an earlier one.
 */
function occurrences(content: string, pattern: string, from: number, limit: number): number[] {
  const expression = new RegExp(pattern, "giu");
  // A Unicode expression started inside a surrogate pair backs up to the pair's
  // start and would report a match before `from`; start after the pair instead.
  expression.lastIndex = wholeUnit(content, from) === from ? from : from + 1;
  const positions: number[] = [];
  for (let found = expression.exec(content); found; found = expression.exec(content)) {
    positions.push(found.index);
    if (positions.length === limit) break;
    expression.lastIndex = found.index + unitsAt(content, found.index);
  }
  return positions;
}

function match(content: string, at: number): KnowledgePassageMatch {
  const start = wholeUnit(content, Math.max(0, at - SNIPPET_BEFORE_CHARS));
  const end = wholeUnit(content, Math.min(content.length, at + SNIPPET_AFTER_CHARS));
  return { at, snippet: content.slice(start, end).replace(/\s+/gu, " ").trim() };
}

/** Moves an offset that would split a surrogate pair to the pair's start. */
function wholeUnit(content: string, offset: number): number {
  const unit = content.charCodeAt(offset);
  const previous = content.charCodeAt(offset - 1);
  const splits = unit >= 0xdc00 && unit <= 0xdfff && previous >= 0xd800 && previous <= 0xdbff;
  return splits ? offset - 1 : offset;
}

/** The UTF-16 units of the character that starts at `offset`: 2 for a pair. */
function unitsAt(content: string, offset: number): number {
  const point = content.codePointAt(offset);
  return point !== undefined && point > 0xffff ? 2 : 1;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\/]/gu, "\\$&");
}
