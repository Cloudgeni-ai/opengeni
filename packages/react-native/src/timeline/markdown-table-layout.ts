// Column sizing for markdown tables on the phone. Columns are sized from their
// content as a browser's auto table layout sizes them, but a column never
// wraps narrower than a comfortable reading measure: on a phone, a sentence
// squeezed to two or three words a line reads worse than a table that scrolls.

/** A cell's horizontal padding: the renderer's 5 before the text, and 16 after it. */
const TABLE_CELL_PADDING = 21;
/** The widest a column grows to keep a long cell on fewer lines. */
const TABLE_COLUMN_MAX = 280;
/** The narrowest any column gets, however short its words. */
const TABLE_COLUMN_MIN = 48;
/**
 * A column holding sentences keeps about 25 characters a line, so its prose
 * still reads as lines, not a word list. Short cells (names, prices, labels)
 * still wrap down to their longest word, as a browser wraps them.
 */
const TABLE_PROSE_CELL_CHARACTERS = 40;
const TABLE_PROSE_COLUMN_MIN = 220;

/**
 * A column's width range: on one line (`max`), and the narrowest it wraps to
 * (`min`): its longest word, or a readable measure for a column of sentences.
 */
export type TableColumn = { min: number; max: number };

/**
 * Estimated width of a text, in font sizes. Capitals, digits and wide
 * letters count for more than narrow ones, so a short word such as "Owner" is
 * never wider than the column made for it and broken in the middle.
 */
function textWidth(text: string): number {
  let width = 0;
  for (const character of text) {
    if (/[mwMW%@æÆœŒ—]/.test(character) || character >= "\u2e80") width += 1.02;
    else if (/\p{Lu}/u.test(character)) width += 0.78;
    else if (/[\d$€&+<=>~#]/.test(character)) width += 0.67;
    else if (/[fijlrtI.,:;'|!()[\]/\\]/.test(character)) width += 0.42;
    else width += 0.63;
  }
  return width;
}

/** `fontSize` is the size the text is drawn at, with the phone's own text size counted in. */
export function tableColumns(rows: string[][], fontSize: number): TableColumn[] {
  const count = Math.max(0, ...rows.map((row) => row.length));
  const width = (text: number) => Math.ceil(Math.max(0.6, text) * fontSize) + TABLE_CELL_PADDING;
  return Array.from({ length: count }, (_, index) => {
    const cells = rows.map((row) => row[index] ?? "");
    const longestCell = Math.max(0, ...cells.map((cell) => cell.length));
    const widestWord = Math.max(0, ...cells.flatMap((cell) => cell.split(/\s+/).map(textWidth)));
    const max = Math.min(TABLE_COLUMN_MAX, width(Math.max(0, ...cells.map(textWidth))));
    const readable =
      longestCell > TABLE_PROSE_CELL_CHARACTERS ? TABLE_PROSE_COLUMN_MIN : TABLE_COLUMN_MIN;
    return { min: Math.min(max, Math.max(readable, width(widestWord))), max };
  });
}

/**
 * Column widths for the available width, as a browser lays out an auto table:
 * every column on one line when that fits (spare room goes to the longer
 * columns), otherwise cells wrap toward their minimum, and a table
 * that still can't fit scrolls sideways at those widths.
 */
export function tableLayout(
  columns: readonly TableColumn[],
  available: number,
): { widths: number[]; scrolls: boolean } {
  const sumMin = columns.reduce((sum, column) => sum + column.min, 0);
  const sumMax = columns.reduce((sum, column) => sum + column.max, 0);
  if (sumMax <= available) {
    const spare = available - sumMax;
    return {
      widths: columns.map(
        (column) => column.max + (sumMax > 0 ? (spare * column.max) / sumMax : 0),
      ),
      scrolls: false,
    };
  }
  if (sumMin <= available) {
    const share = (available - sumMin) / (sumMax - sumMin);
    return {
      widths: columns.map((column) => column.min + (column.max - column.min) * share),
      scrolls: false,
    };
  }
  return { widths: columns.map((column) => column.min), scrolls: true };
}
