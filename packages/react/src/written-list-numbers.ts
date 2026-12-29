// Which numbers a numbered list shows. Markdown keeps only the first number of
// a list and counts up from it, so `3. november` and `10. november` on two
// lines would read 3 and 4, and a date after a bullet would turn into a list of
// its own. People and agents write these numbers on purpose, so they are shown
// as written.
//
// Renderer-neutral, so the web and the React Native renderer show the same.

/** The number at the start of a list item, as written: `3.` or `3)`. */
export type WrittenListMarker = {
  number: number;
  /** The marker itself, delimiter included. */
  marker: string;
  /** What follows the marker on its line. */
  text: string;
};

const MARKER = /^(\d{1,9})([.)])(?=[ \t\r\n]|$)[ \t]*([^\r\n]*)/;
/**
 * A task checkbox and the emphasis or opening quote before the first word. Not
 * inline code: a name keeps its own case, so it says nothing about the text.
 */
const BEFORE_FIRST_WORD = /^(?:\[[ xX]\][ \t]+)?[*_~[("'“«]*/;
const STARTS_LOWERCASE = /^\p{Ll}/u;
const CHECKBOX = /^\[[ xX]\](?=[ \t]|$)/;

/** Read the marker that a list item's source starts with. */
export function readWrittenListMarker(source: string): WrittenListMarker | null {
  const match = MARKER.exec(source);
  if (!match) return null;
  return { number: Number(match[1]), marker: `${match[1]}${match[2]}`, text: match[3]! };
}

/**
 * The number to show on each item, or null when the "list" is really text that
 * starts with a number and should be shown as written.
 *
 * - One item right after another list marker, on the same line, is text:
 *   `- 3. november: 2,5 timer`, `- 2. etasje`.
 * - Items that all start with a lowercase letter are text when their numbers
 *   can't be steps: one item that isn't number 1, or several that don't count up
 *   by one. `3. november`, or `3. november` and `10. november` on two lines.
 *   `3. november` and `4. november` can't be told from steps 3 and 4, so they
 *   stay a list, and so does a list with a checkbox.
 * - Otherwise each item keeps its own number.
 * - Markdown authors may write every item as `1.` and let the renderer count.
 *   That still counts up, unless an item starts with a lowercase letter:
 *   `1. januar` and `1. Mai` are two dates, not steps 1 and 2.
 */
export function writtenListNumbers(
  items: readonly WrittenListMarker[],
  options: {
    /** The list starts on the line of the list item that holds it. */
    afterMarker: boolean;
  },
): number[] | null {
  if (options.afterMarker && items.length === 1) return null;
  const lowercase = items.filter((item) =>
    STARTS_LOWERCASE.test(item.text.replace(BEFORE_FIRST_WORD, "")),
  ).length;
  const steps =
    items.length === 1
      ? items[0]!.number === 1
      : items.every((item, index) => index === 0 || item.number === items[index - 1]!.number + 1);
  const checklist = items.some((item) => CHECKBOX.test(item.text));
  if (lowercase === items.length && !steps && !checklist) return null;
  const countsUp = items.length > 1 && lowercase === 0 && items.every((item) => item.number === 1);
  return items.map((item, index) => (countsUp ? index + 1 : item.number));
}
