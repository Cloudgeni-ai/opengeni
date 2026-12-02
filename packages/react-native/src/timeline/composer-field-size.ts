/** Lines the composer field shows before it scrolls, room allowing. */
export const COMPOSER_FIELD_LINES = 6;
/** Lines it shows before it scrolls whenever they fit (see {@link composerFieldSize}). */
export const COMPOSER_FIELD_MIN_LINES = 4;
/** The most of the window the field may take, whatever the text size. */
export const COMPOSER_FIELD_MAX_SHARE = 1 / 3;

/**
 * How tall the composer's text field may be.
 *
 * With text in it, the field sizes itself from its content and scrolls only
 * once it reaches `maxHeight`: up to {@link COMPOSER_FIELD_LINES} lines, fewer
 * when they would take more than a quarter of the screen, but at least
 * {@link COMPOSER_FIELD_MIN_LINES} while they fit in a third of it
 * ({@link COMPOSER_FIELD_MAX_SHARE}). At accessibility text sizes four lines
 * would take nearly half a small phone, so there the third decides and the
 * field scrolls sooner; at ordinary sizes four lines always fit in it. The
 * field never takes more than half the room above the keyboard, so with large
 * text on a landscape phone or a split-screen iPad it may scroll sooner still.
 * An empty field is pinned to one line at every text size, so a cleared field
 * (after Send) shrinks back and an idle composer is one line plus its toolbar:
 * at accessibility text sizes a prompt that wraps shows on one line, cut with
 * an ellipsis, instead of taking several lines of a small phone.
 *
 * The field never sets its own height from `onContentSizeChange`: on the new
 * architecture iOS reports a content size only when the field's layout
 * changes, so a fixed height never learned that the text grew and the field
 * stayed one line tall while earlier lines scrolled out of view.
 */
export function composerFieldSize(input: {
  /** One line at the person's text size. */
  line: number;
  /** Vertical padding inside the field. */
  padding: number;
  /** The smallest height the field's layout allows. */
  minHeight: number;
  hasText: boolean;
  windowHeight: number;
  /** How much of the window the keyboard covers; 0 when it's down. */
  keyboardHeight?: number;
}): { height?: number; minHeight: number; maxHeight: number } {
  const { line, padding, minHeight, hasText, windowHeight } = input;
  const room = Math.max(0, windowHeight - (input.keyboardHeight ?? 0));
  const preferred = Math.max(
    COMPOSER_FIELD_MIN_LINES,
    Math.floor((windowHeight / 4 - padding) / line),
  );
  const share = Math.floor((windowHeight * COMPOSER_FIELD_MAX_SHARE - padding) / line);
  const fits = Math.floor((room / 2 - padding) / line);
  const lines = Math.max(1, Math.min(COMPOSER_FIELD_LINES, preferred, share, fits));
  const maxHeight = padding + lines * line;
  const oneLine = Math.max(minHeight, padding + line);
  if (hasText) return { minHeight: oneLine, maxHeight };
  return { height: oneLine, minHeight, maxHeight };
}
