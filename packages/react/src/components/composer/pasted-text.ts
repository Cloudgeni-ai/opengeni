/** Pasted text longer than this becomes a "Pasted text" chip instead of filling the box. */
const PASTED_TEXT_CHIP_MAX_LINES = 20;

const PASTED_TEXT_CHIP_MAX_CHARS = 2_000;

/**
 * The line count when a plain-text paste is long enough to become a chip
 * (over 20 lines or 2,000 characters), or `null` when it goes into the box as
 * usual.
 */
export function pastedTextAttachmentLines(text: string): number | null {
  if (!text.trim()) return null;
  const lines = text.replace(/(\r?\n)+$/, "").split("\n").length;
  return lines > PASTED_TEXT_CHIP_MAX_LINES || text.length > PASTED_TEXT_CHIP_MAX_CHARS
    ? lines
    : null;
}
