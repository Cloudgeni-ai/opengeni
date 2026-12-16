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
const MAX_TERMS = 8;
/** Per-term bound on remembered positions; a longer text stops counting there. */
const MAX_OCCURRENCES = 20_000;
/** A page opened by `find` starts this far before the first match. */
const LEAD_CHARS = 200;
/** Distinct terms count as one passage when they all start within this span. */
const TERM_WINDOW_CHARS = 300;
const SNIPPET_BEFORE_CHARS = 80;
const SNIPPET_AFTER_CHARS = 160;

export type KnowledgePassageMatch = { at: number; snippet: string };

export type KnowledgeFindResult = {
  /**
   * `phrase`: the words in order, ignoring case and line breaks. `terms`: the
   * phrase does not occur, so these are the places where the most of its words
   * occur close together. `none`: nothing matched, or no two of the words occur
   * close together.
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
 * `offset` it starts just before the first match, or is empty when nothing
 * matches, so a miss costs no page of unrelated text. With both, the page
 * starts at `offset` and only matches at or after it are listed, which is how a
 * reader continues past the listed matches.
 */
export function readKnowledgeContent(
  content: string,
  input: KnowledgeContentReadInput,
): KnowledgeContentRead {
  const total = content.length;
  const maxChars = input.maxChars ?? KNOWLEDGE_READ_DEFAULT_CHARS;
  const query = input.find?.trim();
  if (!query) return page(content, Math.min(input.offset ?? 0, total), maxChars);
  const from = Math.min(input.offset ?? 0, total);
  const find = findKnowledgePassages(content, query, from);
  if (input.offset !== undefined) return { ...page(content, from, maxChars), find };
  const first = find.matches[0];
  if (!first) {
    return { content: "", contentRange: { start: 0, end: 0, total, nextOffset: null }, find };
  }
  return {
    ...page(content, wholeUnit(content, Math.max(0, first.at - LEAD_CHARS)), maxChars),
    find,
  };
}

function page(content: string, start: number, maxChars: number): KnowledgeContentRead {
  const end = Math.min(content.length, start + maxChars);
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
 * When the phrase does not occur, the matches are the passages that hold the
 * most of its distinct words close together (at least two), and only those: a
 * passage with fewer of the words is not listed. Listing one strength in
 * reading order is what lets `more` and a later `from` continue without
 * skipping anything, which a best-first list of mixed strengths cannot do.
 */
export function findKnowledgePassages(
  content: string,
  query: string,
  from = 0,
): KnowledgeFindResult {
  const words = query.split(/\s+/u).filter(Boolean);
  if (!words.length) return nothing();
  const phrase = occurrences(content, words.map(escapeRegExp).join("\\s+"), from, MAX_MATCHES + 1);
  if (phrase.length) {
    return {
      mode: "phrase",
      matches: phrase.slice(0, MAX_MATCHES).map((at) => match(content, at)),
      more: phrase.length > MAX_MATCHES,
    };
  }
  const terms = [
    ...new Map(
      query
        .split(/[^\p{L}\p{N}]+/u)
        .filter((term) => term.length > 1)
        .map((term) => [term.toLowerCase(), term] as const),
    ).values(),
  ].slice(0, MAX_TERMS);
  // A single word that did not match as a phrase cannot match as a term.
  if (terms.length < 2) return nothing();
  // Every occurrence of every term, in reading order.
  const found = terms
    .flatMap((term, index) =>
      occurrences(content, escapeRegExp(term), from, MAX_OCCURRENCES).map((at) => ({
        at,
        term: index,
      })),
    )
    .sort((left, right) => left.at - right.at || left.term - right.term);
  // together[i]: the distinct terms that start within the span opening at
  // occurrence i. Every occurrence opens a span, so the strongest passage is
  // found whichever of the terms it lacks.
  const together = new Uint8Array(found.length);
  const held = new Array<number>(terms.length).fill(0);
  let distinct = 0;
  let strongest = 0;
  for (let start = 0, end = 0; start < found.length; start += 1) {
    const limit = found[start]!.at + TERM_WINDOW_CHARS;
    for (; end < found.length && found[end]!.at <= limit; end += 1) {
      const entering = found[end]!.term;
      const before = held[entering] ?? 0;
      if (before === 0) distinct += 1;
      held[entering] = before + 1;
    }
    together[start] = distinct;
    strongest = Math.max(strongest, distinct);
    const leaving = found[start]!.term;
    const left = (held[leaving] ?? 1) - 1;
    held[leaving] = left;
    if (left === 0) distinct -= 1;
  }
  if (strongest < 2) return nothing();
  const matches: KnowledgePassageMatch[] = [];
  let more = false;
  // The last occurrence of the passage listed before; the next one starts after it.
  let listedThrough = -1;
  for (let start = 0; start < found.length; start += 1) {
    if (together[start] !== strongest || found[start]!.at <= listedThrough) continue;
    if (matches.length === MAX_MATCHES) {
      more = true;
      break;
    }
    // The occurrence that completes the passage, then the latest start that
    // still holds every term up to it: the passage without a stray early word.
    const seen = new Set<number>();
    let last = start;
    for (; ; last += 1) {
      seen.add(found[last]!.term);
      if (seen.size === strongest) break;
    }
    seen.clear();
    let first = last;
    for (; ; first -= 1) {
      seen.add(found[first]!.term);
      if (seen.size === strongest) break;
    }
    matches.push(match(content, found[first]!.at));
    listedThrough = found[last]!.at;
  }
  return { mode: "terms", terms: { matched: strongest, of: terms.length }, matches, more };
}

function nothing(): KnowledgeFindResult {
  return { mode: "none", matches: [], more: false };
}

/** Positions of a pattern at or after `from`, in reading order. */
function occurrences(content: string, pattern: string, from: number, limit: number): number[] {
  const expression = new RegExp(pattern, "giu");
  // A Unicode expression started inside a surrogate pair backs up to the pair's
  // start and would report a match before `from`; start after the pair instead.
  expression.lastIndex = wholeUnit(content, from) === from ? from : from + 1;
  const positions: number[] = [];
  for (let found = expression.exec(content); found; found = expression.exec(content)) {
    positions.push(found.index);
    if (positions.length === limit) break;
    // An empty match cannot happen for an escaped non-empty word; stay safe.
    if (found[0].length === 0) expression.lastIndex += 1;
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

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\/]/gu, "\\$&");
}
