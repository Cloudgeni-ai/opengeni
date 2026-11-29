import { expect, test } from "bun:test";
import { composerFieldSize } from "../src/timeline/composer-field-size";

// The stacked iPhone composer (12 Nov 2026) stayed one line tall while typing:
// earlier lines scrolled out of view. It must grow to at least four lines.
const stacked = { line: 22, padding: 16, minHeight: 40 };

test("with text the field sizes itself, up to six lines on a phone", () => {
  const size = composerFieldSize({ ...stacked, hasText: true, windowHeight: 844 });
  expect(size.height).toBeUndefined();
  expect(size.maxHeight).toBe(16 + 6 * 22);
  expect(size.minHeight).toBe(40);
});

test("four lines before it scrolls with large text, while they fit in a third of the screen", () => {
  const line = Math.ceil(22 * 2.4);
  // A tall phone: four lines fit in a third of it.
  expect(composerFieldSize({ ...stacked, line, hasText: true, windowHeight: 844 }).maxHeight).toBe(
    16 + 4 * line,
  );
  // A small phone: four would take more than a third, so three.
  expect(composerFieldSize({ ...stacked, line, hasText: true, windowHeight: 667 }).maxHeight).toBe(
    16 + 3 * line,
  );
  // Room for five lines in a quarter of the screen: five.
  expect(
    composerFieldSize({ ...stacked, line: 30, hasText: true, windowHeight: 700 }).maxHeight,
  ).toBe(16 + 5 * 30);
});

test("at the largest text size the field never takes more than a third of a small phone", () => {
  // AX5 on an iPhone SE: four lines were 292 pt, most of the screen with the
  // toolbar under them. Now two lines, and the field scrolls beyond that.
  const line = Math.ceil(22 * 3.12);
  const size = composerFieldSize({ ...stacked, line, hasText: true, windowHeight: 667 });
  expect(size.maxHeight).toBe(16 + 2 * line);
  expect(size.maxHeight).toBeLessThanOrEqual(667 / 3);
});

test("at ordinary text sizes the third never binds", () => {
  // Default text on a portrait phone and a landscape one, keyboard down.
  for (const windowHeight of [375, 568, 667, 844, 1366]) {
    const size = composerFieldSize({ ...stacked, hasText: true, windowHeight });
    const quarter = Math.floor((windowHeight / 4 - 16) / 22);
    expect(size.maxHeight).toBe(16 + Math.min(6, Math.max(4, quarter)) * 22);
  }
});

test("with little room above the keyboard it takes at most half of it", () => {
  // A landscape phone with large text: four lines wouldn't fit beside the keyboard.
  const landscape = composerFieldSize({
    ...stacked,
    line: 33,
    hasText: true,
    windowHeight: 390,
    keyboardHeight: 200,
  });
  expect(landscape.maxHeight).toBe(16 + 2 * 33);
  // A portrait phone with the keyboard up keeps all six.
  expect(
    composerFieldSize({ ...stacked, hasText: true, windowHeight: 844, keyboardHeight: 336 })
      .maxHeight,
  ).toBe(16 + 6 * 22);
});

test("an empty field is pinned to one line for a one-line placeholder", () => {
  expect(composerFieldSize({ ...stacked, hasText: false, windowHeight: 844 }).height).toBe(40);
  expect(
    composerFieldSize({ line: 22, padding: 14, minHeight: 36, hasText: false, windowHeight: 844 })
      .height,
  ).toBe(36);
  expect(
    composerFieldSize({ ...stacked, line: 44, hasText: false, windowHeight: 844 }).height,
  ).toBe(60);
});

test("an empty field shows a placeholder that wraps at a large text size, up to its maximum", () => {
  // AX5 on a tall phone: the placeholder wraps to three lines and all three show.
  const line = Math.ceil(22 * 3.12);
  expect(
    composerFieldSize({ ...stacked, line, hasText: false, placeholderLines: 3, windowHeight: 844 })
      .height,
  ).toBe(16 + 3 * line);
  // On an iPhone SE two lines fit in a third of the screen: two show.
  expect(
    composerFieldSize({ ...stacked, line, hasText: false, placeholderLines: 2, windowHeight: 667 })
      .height,
  ).toBe(16 + 2 * line);
  // Never taller than the field could grow with text.
  const capped = composerFieldSize({
    ...stacked,
    line,
    hasText: false,
    placeholderLines: 9,
    windowHeight: 667,
  });
  expect(capped.height).toBe(capped.maxHeight);
});
