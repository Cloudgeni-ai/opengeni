/**
 * What changed between two texts, line by line and word by word. Pure and
 * renderer-neutral: the React DiffView draws these lines, and an approval's
 * card counts them ("+6 −2 lines"), so both always agree.
 */

export type DiffLineKind = "context" | "added" | "removed";

export interface DiffLine {
  kind: DiffLineKind;
  text: string;
}

export interface DiffSegment {
  kind: "same" | "added" | "removed";
  text: string;
}

/**
 * Beyond this many cells the middle of two texts is not aligned line by line:
 * every differing line there counts as removed and added. Keeps a huge or
 * hostile input from taking unbounded memory (a 2,000 × 2,000 table is 16 MB).
 */
const MAX_TABLE_CELLS = 4_000_000;

/** Longest common subsequence table, bottom-up. */
function lcsMatrix<T>(a: readonly T[], b: readonly T[]): Uint32Array[] {
  const rows: Uint32Array[] = Array.from(
    { length: a.length + 1 },
    () => new Uint32Array(b.length + 1),
  );
  for (let i = a.length - 1; i >= 0; i -= 1) {
    const row = rows[i]!;
    const next = rows[i + 1]!;
    for (let j = b.length - 1; j >= 0; j -= 1) {
      row[j] = a[i] === b[j] ? next[j + 1]! + 1 : Math.max(next[j]!, row[j + 1]!);
    }
  }
  return rows;
}

/**
 * Longest common subsequence length of `a[aFrom..aTo)` and `b[bFrom..bTo)`,
 * in two rows the length of the shorter side: no table, nothing to copy.
 */
function lcsLength<T>(
  a: readonly T[],
  [aFrom, aTo]: readonly [number, number],
  b: readonly T[],
  [bFrom, bTo]: readonly [number, number],
): number {
  const flip = aTo - aFrom < bTo - bFrom;
  const [long, longFrom, longTo] = flip ? [b, bFrom, bTo] : [a, aFrom, aTo];
  const [short, shortFrom, shortTo] = flip ? [a, aFrom, aTo] : [b, bFrom, bTo];
  const width = shortTo - shortFrom;
  let next = new Uint32Array(width + 1);
  let row = new Uint32Array(width + 1);
  for (let i = longTo - 1; i >= longFrom; i -= 1) {
    const item = long[i];
    for (let j = width - 1; j >= 0; j -= 1) {
      row[j] = item === short[shortFrom + j] ? next[j + 1]! + 1 : Math.max(next[j]!, row[j + 1]!);
    }
    [next, row] = [row, next];
  }
  return next[0]!;
}

/** Line-alignment work (table cells) the diffs of one approval share up front. */
export const DIFF_ALIGN_CELLS = 8_000_000;

/** Diff lines the diffs of one approval build up front; past them, a diff is built when opened. */
export const DIFF_PLAN_LINES = 100_000;

/**
 * Work left for the diffs of one approval, spent as they're planned: table
 * cells for aligning lines, and diff lines built.
 */
export interface DiffAlignBudget {
  cells: number;
  lines: number;
}

/** The changed middle between the shared start and end, and the lines its diff would build at most. */
function changedMiddle<T>(
  a: readonly T[],
  b: readonly T[],
): { start: number; endA: number; endB: number; removed: number; added: number; lines: number } {
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start += 1;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA -= 1;
    endB -= 1;
  }
  return {
    start,
    endA,
    endB,
    removed: endA - start,
    added: endB - start,
    lines: a.length + endB - start,
  };
}

function diffSequence<T>(
  a: readonly T[],
  b: readonly T[],
): Array<{ kind: "same" | "added" | "removed"; value: T }> {
  // The shared start and end need no table: most edits touch a small middle.
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start += 1;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA -= 1;
    endB -= 1;
  }
  const out: Array<{ kind: "same" | "added" | "removed"; value: T }> = [];
  for (let index = 0; index < start; index += 1) out.push({ kind: "same", value: a[index]! });
  const midA = a.slice(start, endA);
  const midB = b.slice(start, endB);
  if ((midA.length + 1) * (midB.length + 1) > MAX_TABLE_CELLS) {
    for (const value of midA) out.push({ kind: "removed", value });
    for (const value of midB) out.push({ kind: "added", value });
  } else {
    const table = lcsMatrix(midA, midB);
    let i = 0;
    let j = 0;
    while (i < midA.length && j < midB.length) {
      if (midA[i] === midB[j]) {
        out.push({ kind: "same", value: midA[i]! });
        i += 1;
        j += 1;
      } else if (table[i + 1]![j]! >= table[i]![j + 1]!) {
        out.push({ kind: "removed", value: midA[i]! });
        i += 1;
      } else {
        out.push({ kind: "added", value: midB[j]! });
        j += 1;
      }
    }
    while (i < midA.length) out.push({ kind: "removed", value: midA[i++]! });
    while (j < midB.length) out.push({ kind: "added", value: midB[j++]! });
  }
  for (let index = endA; index < a.length; index += 1) out.push({ kind: "same", value: a[index]! });
  return out;
}

function splitLines(text: string): string[] {
  if (text === "") return [];
  return text.replace(/\r\n?/g, "\n").split("\n");
}

/**
 * Line diff of two texts. Within each changed block, removed lines come
 * before added ones, like a reviewer reads them.
 */
export function diffLines(before: string, after: string): DiffLine[] {
  return linesOf(diffSequence(splitLines(before), splitLines(after)));
}

/**
 * A line diff that shares `budget` with the other diffs of one approval.
 * "exact" fit the budget and has its lines. "later" didn't: it's built
 * when opened, with its `stats` when they could be counted without
 * building it. "rough" is too large to align line by line at all, so its
 * changed middle reads as removed and added lines, counted in `stats`, and
 * it too is built when opened.
 */
export function planDiffLines(
  before: string,
  after: string,
  budget: DiffAlignBudget,
):
  | { kind: "exact"; lines: DiffLine[] }
  | { kind: "rough"; stats: DiffStats }
  | { kind: "later"; stats?: DiffStats | undefined } {
  const a = splitLines(before);
  const b = splitLines(after);
  const middle = changedMiddle(a, b);
  const cells = (middle.removed + 1) * (middle.added + 1);
  const counted = { added: middle.added, removed: middle.removed };
  if (cells > MAX_TABLE_CELLS) return { kind: "rough", stats: counted };
  // Only added or only removed lines: counted as they are, nothing to align.
  const oneSided = middle.added === 0 || middle.removed === 0;
  if (!oneSided && cells > budget.cells) return { kind: "later" };
  if (!oneSided) budget.cells -= cells;
  if (middle.lines > budget.lines) {
    if (oneSided) return { kind: "later", stats: counted };
    // Aligned, but only counted: the lines are built when it's opened.
    const same = lcsLength(a, [middle.start, middle.endA], b, [middle.start, middle.endB]);
    return {
      kind: "later",
      stats: { added: middle.added - same, removed: middle.removed - same },
    };
  }
  budget.lines -= middle.lines;
  return { kind: "exact", lines: linesOf(diffSequence(a, b)) };
}

function linesOf(raw: Array<{ kind: "same" | "added" | "removed"; value: string }>): DiffLine[] {
  const out: DiffLine[] = [];
  let removed: string[] = [];
  let added: string[] = [];
  const flush = () => {
    for (const text of removed) out.push({ kind: "removed", text });
    for (const text of added) out.push({ kind: "added", text });
    removed = [];
    added = [];
  };
  for (const step of raw) {
    if (step.kind === "same") {
      flush();
      out.push({ kind: "context", text: step.value });
    } else if (step.kind === "removed") removed.push(step.value);
    else added.push(step.value);
  }
  flush();
  return out;
}

/** A word, a run of whitespace, or one other character. */
const WORD_TOKEN = /\s+|[\p{L}\p{N}_'-]+|[^\s\p{L}\p{N}_'-]/gu;

function tokens(text: string): string[] {
  return text.match(WORD_TOKEN) ?? [];
}

/** Word diff of two lines. Whitespace stays attached so the text reads naturally. */
export function diffWords(before: string, after: string): DiffSegment[] {
  const merged: DiffSegment[] = [];
  for (const step of diffSequence(tokens(before), tokens(after))) {
    const last = merged.at(-1);
    if (last && last.kind === step.kind) last.text += step.value;
    else merged.push({ kind: step.kind, text: step.value });
  }
  // Fold whitespace that sits between two changes of the same kind into them,
  // so "since the 1 Sep storage migration" reads as one change, not six.
  const folded: DiffSegment[] = [];
  for (let index = 0; index < merged.length; index += 1) {
    const segment = merged[index]!;
    const previous = folded.at(-1);
    const next = merged[index + 1];
    const bridging =
      segment.kind === "same" &&
      /^\s+$/.test(segment.text) &&
      previous !== undefined &&
      next !== undefined &&
      previous.kind !== "same" &&
      previous.kind === next.kind;
    if (bridging) {
      previous.text += segment.text;
      continue;
    }
    if (previous && previous.kind === segment.kind) previous.text += segment.text;
    else folded.push({ ...segment });
  }
  return folded;
}

/** Added and removed line counts. */
export interface DiffStats {
  added: number;
  removed: number;
}

export function diffStats(lines: readonly DiffLine[]): DiffStats {
  let added = 0;
  let removed = 0;
  for (const line of lines) {
    if (line.kind === "added") added += 1;
    else if (line.kind === "removed") removed += 1;
  }
  return { added, removed };
}

/**
 * A row the views render: a single line, a changed pair, or a run of hidden
 * context. A changed line paired with one on the other side has it as `pair`.
 */
export type DiffRow =
  | {
      type: "line";
      line: DiffLine;
      words?: DiffSegment[] | undefined;
      pair?: DiffLine | undefined;
    }
  | { type: "collapsed"; lines: DiffLine[]; id: string };

/** Paired lines longer than this together show whole, without word highlights. */
const WORD_DIFF_MAX_CHARS = 4_000;
/** Word-alignment work (token pairs compared) one page of drawn rows may do. */
export const DIFF_WORD_CELLS = 4_000_000;
/** A line that would split into more highlights than this shows whole. */
const ROW_WORD_SEGMENTS = 120;

/**
 * Word highlights for the rows a view draws. Each changed pair is compared
 * once, within `budget` token pairs; a pair past it, too long, or that would
 * split into too many highlights shows as whole lines.
 */
export function drawnRowWords(
  rows: readonly PagedDiffRow[],
  budget = DIFF_WORD_CELLS,
): PagedDiffRow[] {
  let cells = budget;
  // Decided once per pair, so both sides of an edit read the same way.
  const compared = new Map<DiffLine, { removed: DiffSegment[]; added: DiffSegment[] } | null>();
  return rows.map((row) => {
    if (row.type !== "line" || row.words || !row.pair) return row;
    const removed = row.line.kind === "removed" ? row.line : row.pair;
    const added = row.line.kind === "removed" ? row.pair : row.line;
    let pair = compared.get(removed);
    if (pair === undefined) {
      pair = null;
      if (removed.text.length + added.text.length <= WORD_DIFF_MAX_CHARS) {
        const cost = (tokens(removed.text).length + 1) * (tokens(added.text).length + 1);
        if (cost <= cells) {
          cells -= cost;
          const words = diffWords(removed.text, added.text);
          const sides = {
            removed: words.filter((segment) => segment.kind !== "added"),
            added: words.filter((segment) => segment.kind !== "removed"),
          };
          if (
            sides.removed.length <= ROW_WORD_SEGMENTS &&
            sides.added.length <= ROW_WORD_SEGMENTS
          ) {
            pair = sides;
          }
        }
      }
      compared.set(removed, pair);
    }
    if (!pair) return row;
    return { ...row, words: row.line.kind === "removed" ? pair.removed : pair.added };
  });
}

/**
 * Stands for a before and after text, so a view can start over when the
 * content changes. Two different texts rarely share one.
 */
export function diffContentKey(before: string, after: string): string {
  const hash = (text: string) => {
    let value = 0x811c9dc5;
    for (let index = 0; index < text.length; index += 1) {
      value ^= text.charCodeAt(index);
      value = Math.imul(value, 0x01000193);
    }
    return (value >>> 0).toString(36);
  };
  return `${before.length}.${hash(before)}.${after.length}.${hash(after)}`;
}

/**
 * Rows a view draws at first, and again on each "Show more", so a large
 * change opens quickly. An opened fold also shows this many lines at a time.
 */
export const DIFF_ROW_PAGE = 400;

/** A row to draw: a diff row, or a control for a fold the person opened. */
export type PagedDiffRow =
  | DiffRow
  /** "hide" closes an opened fold of `count` lines; "more" shows the next of its `count` lines left. */
  | { type: "fold"; id: string; action: "hide" | "more"; count: number };

/**
 * The rows to draw: the first `limit` rows, with `hidden` counting the lines
 * left out. A fold the person opened shows its first `opened.get(id)` lines
 * in place, between a control to hide it and one to show more of it. Those
 * lines don't count toward `limit`, so opening a fold never pushes a change
 * that was in view out of it.
 */
export function pageDiffRows(
  rows: readonly DiffRow[],
  opened: ReadonlyMap<string, number>,
  limit: number,
): { rows: PagedDiffRow[]; hidden: number } {
  const shown: PagedDiffRow[] = [];
  let hidden = 0;
  rows.forEach((row, index) => {
    if (index >= limit) {
      hidden += row.type === "collapsed" ? row.lines.length : 1;
      return;
    }
    const open = row.type === "collapsed" ? opened.get(row.id) : undefined;
    if (row.type !== "collapsed" || open === undefined) {
      shown.push(row);
      return;
    }
    const count = Math.min(open, row.lines.length);
    shown.push({ type: "fold", id: row.id, action: "hide", count: row.lines.length });
    for (const line of row.lines.slice(0, count)) shown.push({ type: "line", line });
    if (count < row.lines.length) {
      shown.push({ type: "fold", id: row.id, action: "more", count: row.lines.length - count });
    }
  });
  return { rows: shown, hidden };
}

/** How many rows `buildDiffRows(lines, context)` makes, without pairing words. */
export function countDiffRows(lines: readonly DiffLine[], context = 3): number {
  let count = 0;
  let index = 0;
  while (index < lines.length) {
    let end = index;
    const kind = lines[index]!.kind === "context";
    while (end < lines.length && (lines[end]!.kind === "context") === kind) end += 1;
    const run = end - index;
    if (kind) {
      const keep = (index === 0 ? 0 : context) + (end === lines.length ? 0 : context);
      const least = context === 0 ? 0 : 1;
      count += Number.isFinite(context) && run > keep + least ? keep + 1 : run;
    } else count += run;
    index = end;
  }
  return count;
}

/**
 * Shares one page of rows across the diffs of one approval, in order: each
 * diff starts with what's left, so many files together still open quickly.
 * A diff that starts with none shows its title and counts, and its rows a
 * click away.
 */
export function shareDiffRowPage(rowCounts: readonly number[], page = DIFF_ROW_PAGE): number[] {
  let left = page;
  return rowCounts.map((count) => {
    const start = left;
    left -= Math.min(left, count);
    return start;
  });
}

/**
 * Splits one page's word-highlight work between the diffs of one approval,
 * in proportion to the rows each draws at first (`shareDiffRowPage`).
 */
export function shareDiffWordCells(
  rowCounts: readonly number[],
  initialRows: readonly number[],
  cells = DIFF_WORD_CELLS,
): number[] {
  const drawn = rowCounts.map((count, index) => Math.min(count, initialRows[index] ?? 0));
  const total = drawn.reduce((sum, each) => sum + each, 0);
  return drawn.map((each) => (total > 0 ? Math.floor((cells * each) / total) : 0));
}

/**
 * Pairs removed and added lines one to one for word highlights, and hides
 * long runs of unchanged lines, keeping `context` lines around each change.
 * With `words: false` the pairs are kept but their highlights are left to
 * `drawnRowWords`, so a long diff only compares the rows it draws.
 */
export function buildDiffRows(
  lines: readonly DiffLine[],
  context = 3,
  options: { words?: boolean | undefined } = {},
): DiffRow[] {
  const eager = options.words !== false;
  const rows: DiffRow[] = [];
  let index = 0;
  while (index < lines.length) {
    const line = lines[index]!;
    if (line.kind === "context") {
      let end = index;
      while (end < lines.length && lines[end]!.kind === "context") end += 1;
      const run = lines.slice(index, end);
      const atStart = index === 0;
      const atEnd = end === lines.length;
      const keepBefore = atStart ? 0 : context;
      const keepAfter = atEnd ? 0 : context;
      // With no context asked for, even one unchanged line folds.
      const least = context === 0 ? 0 : 1;
      if (Number.isFinite(context) && run.length > keepBefore + keepAfter + least) {
        for (const each of run.slice(0, keepBefore)) rows.push({ type: "line", line: each });
        rows.push({
          type: "collapsed",
          id: `collapsed-${index}`,
          lines: run.slice(keepBefore, run.length - keepAfter),
        });
        for (const each of run.slice(run.length - keepAfter))
          rows.push({ type: "line", line: each });
      } else {
        for (const each of run) rows.push({ type: "line", line: each });
      }
      index = end;
      continue;
    }
    // A changed block: removed lines, then added lines.
    let end = index;
    while (end < lines.length && lines[end]!.kind !== "context") end += 1;
    const block = lines.slice(index, end);
    const removed = block.filter((each) => each.kind === "removed");
    const added = block.filter((each) => each.kind === "added");
    const paired = removed.length === added.length;
    removed.forEach((each, at) =>
      rows.push({
        type: "line",
        line: each,
        pair: paired ? added[at] : undefined,
        words:
          paired && eager
            ? diffWords(each.text, added[at]!.text).filter((s) => s.kind !== "added")
            : undefined,
      }),
    );
    added.forEach((each, at) =>
      rows.push({
        type: "line",
        line: each,
        pair: paired ? removed[at] : undefined,
        words:
          paired && eager
            ? diffWords(removed[at]!.text, each.text).filter((s) => s.kind !== "removed")
            : undefined,
      }),
    );
    index = end;
  }
  return rows;
}
