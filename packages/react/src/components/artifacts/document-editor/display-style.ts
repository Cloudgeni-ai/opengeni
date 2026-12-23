import type { DocumentViewTable } from "./view-model";

const GENERIC_FONT = /^(?:serif|sans-serif|monospace|cursive|fantasy|math|system-ui|ui-[a-z-]+)$/i;
const SANS_FONT = /\bsans\b/i;
const MONOSPACE_FONT =
  /\b(?:mono|code|courier\w*|console|consolas|inconsolata|menlo|monaco|typewriter)\b/i;
const SERIF_FONT =
  /\b(?:serif|times\w*|georgia|cambria|garamond|palatino|baskerville|bodoni|didot|caslon|century(?! gothic)|book antiqua|bookman|constantia|merriweather|lora|playfair|goudy|perpetua|bell mt|lucida bright|rockwell|charter|minion|simsun|mincho)\b/i;

/**
 * The authored font for display, followed by a generic of the same kind.
 * Documents name fonts the reader's device may not have; without a generic the
 * browser falls back to its own default, usually a serif.
 */
export function displayFontFamily(authored: string | undefined): string | undefined {
  // A quoted name may contain commas, so quotes are matched before commas.
  const names = (authored?.match(/\s*(?:"[^"]*"|'[^']*'|[^,]+)/g) ?? [])
    .map((name) => name.trim().replace(/^(["'])(.*)\1$/, "$2"))
    .filter(Boolean);
  const primary = names[0];
  if (!primary) return undefined;
  const families = names.map((name) => (GENERIC_FONT.test(name) ? name : JSON.stringify(name)));
  if (!names.some((name) => GENERIC_FONT.test(name))) families.push(genericFor(primary));
  return families.join(", ");
}

function genericFor(name: string): string {
  if (MONOSPACE_FONT.test(name)) return "monospace";
  if (!SANS_FONT.test(name) && SERIF_FONT.test(name)) return "serif";
  return "sans-serif";
}

/**
 * Text of scripts whose letters stand alone, so a line may break between any
 * two. Others keep the browser's own breaks: it knows Thai or Japanese ones,
 * and an extra break would disconnect joined letters such as Arabic.
 */
const LONG_TOKEN =
  /(?:[!-~]|\p{Script=Latin}|\p{Script=Cyrillic}|\p{Script=Greek}|\p{Script=Armenian}|\p{Script=Georgian}|\p{Script=Hebrew}|\p{M}){21,}/gu;
/** Combining marks stay with their letter. */
const LONG_TOKEN_PIECE = /(?:.\p{M}*){1,12}/gu;

/**
 * Each text run of a cell, split where a line may break inside a long token (a
 * URL or an id), so one token can't push a table past its space. A token may
 * span runs; a break at the start of a run gives it an empty first piece.
 * Ordinary words stay whole: a column still widens for its longest word.
 */
export function breakableCellRuns(runs: readonly string[]): string[][] {
  const breaks: number[] = [];
  for (const token of runs.join("").matchAll(LONG_TOKEN)) {
    let offset = token.index;
    for (const piece of token[0].match(LONG_TOKEN_PIECE) ?? []) {
      if (offset > token.index) breaks.push(offset);
      offset += piece.length;
    }
  }
  let start = 0;
  return runs.map((text) => {
    const from = start;
    start += text.length;
    const cuts = breaks.filter((offset) => offset >= from && offset < start);
    return [from, ...cuts].map((cut, index) =>
      text.slice(cut - from, (cuts[index] ?? start) - from),
    );
  });
}

/** A column is not fitted below this width, or below this share of its authored width. */
const MIN_FITTED_COLUMN_PT = 54;
const MIN_FITTED_COLUMN_SHARE = 0.3;

/**
 * Limits and columns for a full-width table, so it fits the space it is shown
 * in and never exceeds its authored width. Columns keep their proportions
 * unless a word needs more room. A table without room for readable columns
 * keeps its authored width and scrolls.
 * `contentWidthsPt` is the narrowest each column's text gets, as measured.
 * Display only: the document keeps its authored widths.
 */
export function fittedTableLayout(
  table: Pick<DocumentViewTable, "rows" | "style">,
  contentWidthsPt: readonly number[] = [],
): {
  maxWidth: string | undefined;
  minWidth: string | undefined;
  columns: string[] | undefined;
} {
  const { columnWidthsPt, widthPt } = table.style;
  const columnCount = table.rows.reduce((most, row) => Math.max(most, row.length), 0);
  const widths =
    columnWidthsPt ?? Array.from({ length: columnCount }, () => (widthPt ?? 0) / columnCount);
  const total = widths.reduce((sum, width) => sum + width, 0);
  const needed = Math.ceil(
    widths.reduce((sum, width, column) => {
      const readable = Math.max(MIN_FITTED_COLUMN_PT, width * MIN_FITTED_COLUMN_SHARE);
      return sum + Math.max(Math.min(width, readable), contentWidthsPt[column] ?? 0);
    }, 0),
  );
  return {
    maxWidth: widthPt ? `${widthPt}pt` : undefined,
    // 100% is the available width. Below `needed` the difference is positive
    // and the factor makes the authored width win; otherwise it is no limit.
    minWidth: total > 0 ? `min(${total}pt, calc((${needed}pt - 100%) * 9999))` : undefined,
    columns:
      columnWidthsPt && total > 0
        ? widths.map((width) => `${Number(((width / total) * 100).toFixed(4))}%`)
        : undefined,
  };
}

const PT_PER_CSS_PX = 0.75;

/** The narrowest each column of a shown table gets without cutting a word. */
export function measureColumnContentPt(table: HTMLTableElement): number[] {
  const { width, minWidth } = table.style;
  const scrollLeft = table.parentElement?.scrollLeft ?? 0;
  table.style.width = "1px";
  table.style.minWidth = "0";
  const widths: number[] = [];
  for (const row of table.rows) {
    if (row.cells.length <= widths.length) continue;
    widths.length = 0;
    // offsetWidth is rounded, so one pixel more is always enough.
    for (const cell of row.cells) {
      widths.push(cell.offsetWidth && (cell.offsetWidth + 1) * PT_PER_CSS_PX);
    }
  }
  table.style.width = width;
  table.style.minWidth = minWidth;
  if (table.parentElement) table.parentElement.scrollLeft = scrollLeft;
  return widths;
}
