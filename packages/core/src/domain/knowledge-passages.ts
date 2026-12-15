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
/** Distinct terms count as one passage when they fall this close together. */
const TERM_WINDOW_CHARS = 300;
const SNIPPET_BEFORE_CHARS = 80;
const SNIPPET_AFTER_CHARS = 160;

export type KnowledgePassageMatch = { at: number; snippet: string };

export type KnowledgeFindResult = {
  /**
   * `phrase`: the words in order, ignoring case and line breaks. `terms`: the
   * phrase does not occur, so these are the places where most of its words
   * occur together. `none`: nothing matched.
   */
  mode: "phrase" | "terms" | "none";
  matches: KnowledgePassageMatch[];
  /** Further matches exist after the listed ones. */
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

/** Matches at or after `from`, in reading order for a phrase and best first for terms. */
export function findKnowledgePassages(
  content: string,
  query: string,
  from = 0,
): KnowledgeFindResult {
  const words = query.split(/\s+/u).filter(Boolean);
  if (!words.length) return { mode: "none", matches: [], more: false };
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
  if (terms.length < 2) return { mode: "none", matches: [], more: false };
  const found = terms
    .map((term) => occurrences(content, escapeRegExp(term), from, MAX_OCCURRENCES))
    .filter((positions) => positions.length > 0)
    .sort((left, right) => left.length - right.length);
  const [rarest, ...others] = found;
  if (!rarest) return { mode: "none", matches: [], more: false };
  const windows = rarest
    .map((anchor) => {
      let at = anchor;
      let together = 1;
      for (const positions of others) {
        const near = firstAtOrAfter(positions, anchor - TERM_WINDOW_CHARS);
        if (near === undefined || near > anchor + TERM_WINDOW_CHARS) continue;
        together += 1;
        at = Math.min(at, near);
      }
      return { at, anchor, together };
    })
    .sort((left, right) => right.together - left.together || left.at - right.at);
  const kept: typeof windows = [];
  let more = false;
  for (const window of windows) {
    if (kept.some((other) => Math.abs(other.anchor - window.anchor) <= TERM_WINDOW_CHARS)) continue;
    if (kept.length === MAX_MATCHES) {
      more = true;
      break;
    }
    kept.push(window);
  }
  return { mode: "terms", matches: kept.map((window) => match(content, window.at)), more };
}

function occurrences(content: string, pattern: string, from: number, limit: number): number[] {
  const expression = new RegExp(pattern, "giu");
  expression.lastIndex = from;
  const positions: number[] = [];
  for (let found = expression.exec(content); found; found = expression.exec(content)) {
    positions.push(found.index);
    if (positions.length === limit) break;
    // An empty match cannot happen for an escaped non-empty word; stay safe.
    if (found[0].length === 0) expression.lastIndex += 1;
  }
  return positions;
}

/** The first position at or after `minimum` in an ascending list. */
function firstAtOrAfter(positions: readonly number[], minimum: number): number | undefined {
  let low = 0;
  let high = positions.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (positions[middle]! < minimum) low = middle + 1;
    else high = middle;
  }
  return positions[low];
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
