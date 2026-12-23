import type { DocumentViewTable } from "./view-model";

const GENERIC_FONT = /^(?:serif|sans-serif|monospace|cursive|fantasy|math|system-ui|ui-[a-z-]+)$/i;
const SANS_FONT = /\bsans\b/i;
const MONOSPACE_FONT = /\b(?:mono|code|courier|console|consolas|menlo|monaco|typewriter)\b/i;
const SERIF_FONT =
  /\b(?:serif|times|georgia|cambria|garamond|palatino|baskerville|bodoni|didot|caslon|century schoolbook|book antiqua|bookman|constantia|merriweather|lora|playfair)\b/i;

/**
 * The authored font for display, followed by a generic of the same kind.
 * Documents name fonts the reader's device may not have; without a generic the
 * browser falls back to its own default, usually a serif.
 */
export function displayFontFamily(authored: string | undefined): string | undefined {
  const names = (authored ?? "")
    .split(",")
    .map((name) => name.trim().replace(/^'(.*)'$/, "$1"))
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

/** A table whose columns would average less than this is shown at its authored width and scrolls. */
const MIN_FITTED_COLUMN_PT = 54;

/**
 * Limits and columns for a full-width table, so it fits the space it is shown
 * in, never exceeds its authored width and keeps its column proportions.
 * Display only: the document keeps its authored widths.
 */
export function fittedTableLayout(style: DocumentViewTable["style"]): {
  maxWidth: string | undefined;
  minWidth: string | undefined;
  columns: string[] | undefined;
} {
  const widths = style.columnWidthsPt;
  const total = widths?.reduce((sum, width) => sum + width, 0) ?? 0;
  const needed = widths?.reduce((sum, width) => sum + Math.min(width, MIN_FITTED_COLUMN_PT), 0);
  return {
    maxWidth: style.widthPt ? `${style.widthPt}pt` : undefined,
    // 100% is the available width. Below `needed` the difference is positive
    // and the factor makes the authored width win; otherwise it is no limit.
    minWidth: total > 0 ? `min(${total}pt, calc((${needed}pt - 100%) * 9999))` : undefined,
    columns:
      widths && total > 0
        ? widths.map((width) => `${Number(((width / total) * 100).toFixed(4))}%`)
        : undefined,
  };
}
