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

const LONG_TOKEN = /[!-~\u00c0-\u024f]{21,}/g;
const LONG_TOKEN_PIECE = /.{1,12}/g;

/**
 * Cell text split where a line may break inside a long token (a URL or an id),
 * so one token can't push a table past its space. Ordinary words stay whole:
 * a column still widens for its longest word.
 */
export function breakableCellText(text: string): string[] {
  const pieces: string[] = [];
  let end = 0;
  for (const token of text.matchAll(LONG_TOKEN)) {
    const [first = "", ...rest] = token[0].match(LONG_TOKEN_PIECE) ?? [];
    // Text between two tokens belongs to the piece before it, or starts the first.
    const between = text.slice(end, token.index);
    if (pieces.length > 0) {
      pieces[pieces.length - 1] += between + first;
      pieces.push(...rest);
    } else {
      pieces.push(between + first, ...rest);
    }
    end = token.index + token[0].length;
  }
  const tail = text.slice(end);
  if (pieces.length === 0) return [tail];
  pieces[pieces.length - 1] += tail;
  return pieces;
}

/** A column is not fitted below this width, or below this share of its authored width. */
const MIN_FITTED_COLUMN_PT = 54;
const MIN_FITTED_COLUMN_SHARE = 0.3;
/** Typical letter width relative to the font size. The browser still never cuts a word. */
const LETTER_WIDTH_EM = 0.55;
const DEFAULT_FONT_PT = 11;
/** Text without a break opportunity: no space or hyphen, and no East Asian text. */
const UNBROKEN_TEXT = /[^\s\-\u2e80-\ud7ff\uf900-\uffef]+/g;

/**
 * Limits and columns for a full-width table, so it fits the space it is shown
 * in and never exceeds its authored width. Columns keep their proportions
 * unless a word needs more room. A table without room for readable columns
 * keeps its authored width and scrolls.
 * Display only: the document keeps its authored widths.
 */
export function fittedTableLayout(table: Pick<DocumentViewTable, "rows" | "style">): {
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
    widths.reduce((sum, width, column) => sum + readableColumnWidth(table, column, width), 0),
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

function readableColumnWidth(
  table: Pick<DocumentViewTable, "rows" | "style">,
  column: number,
  authored: number,
): number {
  let longestWord = 0;
  for (const row of table.rows) {
    for (const run of row[column] ?? []) {
      const letterWidth = (run.style.fontSizePt ?? DEFAULT_FONT_PT) * LETTER_WIDTH_EM;
      for (const piece of breakableCellText(run.text)) {
        for (const word of piece.match(UNBROKEN_TEXT) ?? []) {
          longestWord = Math.max(longestWord, word.length * letterWidth);
        }
      }
    }
  }
  const padding = 2 * (table.style.cellPaddingPt ?? 6);
  return Math.min(
    authored,
    Math.max(MIN_FITTED_COLUMN_PT, authored * MIN_FITTED_COLUMN_SHARE, longestWord + padding),
  );
}
