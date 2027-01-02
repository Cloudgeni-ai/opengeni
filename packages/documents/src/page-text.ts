/** What the reading process found on one page. */
export type PageReading = {
  /** The parser's text, with what it read from pictures of the page. */
  text: string;
  /**
   * The text stored in the file, when the parser set it aside and read the
   * page's picture instead. It does so for fonts that don't say which
   * characters they hold. The stored text is often right all the same.
   */
  stored?: string;
  /** Text read from pictures the parser did not see. */
  pictures?: string;
};

/** The text of one page, with nothing the file holds left out. */
export function pageText(page: PageReading): string {
  let text = repairUtf8(page.text);
  if (page.stored) {
    const stored = repairUtf8(page.stored);
    if (agrees(stored, text)) text = withNewLines(stored, text);
  }
  return page.pictures ? withNewLines(text, repairUtf8(page.pictures)) : text;
}

const UTF8_AS_LATIN1 =
  /[\u00c2-\u00df][\u0080-\u00bf]|[\u00e0-\u00ef][\u0080-\u00bf]{2}|[\u00f0-\u00f4][\u0080-\u00bf]{3}/gu;
const strictUtf8 = /* @__PURE__ */ new TextDecoder("utf-8", { fatal: true });

/**
 * The parser passes on some text as UTF-8 read byte by byte, so "å" arrives as
 * "Ã¥". Puts back what is valid UTF-8 and leaves everything else alone.
 */
export function repairUtf8(text: string): string {
  return text.replace(UTF8_AS_LATIN1, (found, at: number) => {
    // "MANHÃ»" ends a quotation; "HÃ»tel" is a broken "û", and "Â»" a broken "»".
    if (/^[^Â][«»]$/u.test(found) && !/^\p{L}/u.test(text.slice(at + found.length))) return found;
    try {
      return strictUtf8.decode(Uint8Array.from(found, (character) => character.charCodeAt(0)));
    } catch {
      return found;
    }
  });
}

const words = (text: string, shortest: number) =>
  new Set(
    (text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).filter((word) => word.length >= shortest),
  );

/**
 * Whether the stored text is what the page shows, and not the codes of a font
 * without its characters: the page's picture, read on its own, then has words
 * in common with it. With hardly a word in the picture, there is nothing to
 * judge by and nothing better to use.
 */
function agrees(stored: string, read: string): boolean {
  const storedWords = words(stored, 4);
  const readWords = words(read, 4);
  if (readWords.size < 5) return /[\p{L}\p{N}]/u.test(stored);
  const shared = [...readWords].filter((word) => storedWords.has(word)).length;
  return shared >= Math.max(1, Math.min(3, Math.ceil(storedWords.size / 2)));
}

/** `text`, and after it the lines of `read` that mostly say something else. */
function withNewLines(text: string, read: string): string {
  const known = words(text, 2);
  const lines = read.split("\n").filter((line) => {
    const found = [...words(line, 2)];
    const unknown = found.filter((word) => !known.has(word));
    return unknown.length * 2 > found.length;
  });
  return lines.length ? [text, lines.join("\n")].filter((part) => part.trim()).join("\n\n") : text;
}
