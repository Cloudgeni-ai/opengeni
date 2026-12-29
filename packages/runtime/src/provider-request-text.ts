/** One member of a JSON object's text: its key and where its value is. */
export type JsonMemberText = {
  readonly key: string;
  readonly start: number;
  readonly end: number;
  /** Where the items are, when the value is an array and its items were asked for. */
  readonly items?: readonly (readonly [start: number, end: number])[];
};

const QUOTE = 0x22;
const COMMA = 0x2c;
const COLON = 0x3a;
const OPEN_ARRAY = 0x5b;
const CLOSE_ARRAY = 0x5d;
const OPEN_OBJECT = 0x7b;
const CLOSE_OBJECT = 0x7d;

/**
 * The members of a compact JSON object's text, as `JSON.stringify` writes it,
 * without parsing any value. `itemsOf` names the members whose array items are
 * wanted too.
 *
 * Null when the text is not such an object: whitespace between tokens, a
 * repeated key or a broken structure. The values themselves are not checked;
 * when every value (or every item of an array) found here parses as JSON, the
 * whole text does.
 */
export function compactJsonMembers(
  text: string,
  itemsOf: ReadonlySet<string>,
): JsonMemberText[] | null {
  if (text.charCodeAt(0) !== OPEN_OBJECT) return null;
  if (text.charCodeAt(1) === CLOSE_OBJECT) return text.length === 2 ? [] : null;
  const members: JsonMemberText[] = [];
  const keys = new Set<string>(["__proto__"]);
  for (let index = 1; ; index += 1) {
    if (text.charCodeAt(index) !== QUOTE) return null;
    const keyEnd = stringEnd(text, index);
    if (keyEnd < 0 || text.charCodeAt(keyEnd) !== COLON) return null;
    let key: string;
    try {
      key = JSON.parse(text.slice(index, keyEnd)) as string;
    } catch {
      return null;
    }
    if (keys.has(key)) return null;
    keys.add(key);
    const start = keyEnd + 1;
    const commas: number[] | null =
      itemsOf.has(key) && text.charCodeAt(start) === OPEN_ARRAY ? [] : null;
    const end = valueEnd(text, start, commas);
    if (end < 0 || (commas && text.charCodeAt(end - 1) !== CLOSE_ARRAY)) return null;
    members.push({ key, start, end, ...(commas ? { items: itemRanges(start, end, commas) } : {}) });
    index = end;
    const code = text.charCodeAt(index);
    if (code === CLOSE_OBJECT) return index === text.length - 1 ? members : null;
    if (code !== COMMA) return null;
  }
}

function itemRanges(start: number, end: number, commas: readonly number[]): [number, number][] {
  if (end - start === 2) return [];
  const edges = [start, ...commas, end - 1];
  return edges.slice(1).map((edge, index) => [edges[index]! + 1, edge]);
}

/** The offset after the string that opens at `open`, or -1. */
function stringEnd(text: string, open: number): number {
  let quote = text.indexOf('"', open + 1);
  while (quote >= 0) {
    let backslashes = 0;
    while (text.charCodeAt(quote - 1 - backslashes) === 0x5c) backslashes += 1;
    if (backslashes % 2 === 0) return quote + 1;
    quote = text.indexOf('"', quote + 1);
  }
  return -1;
}

/** The offset after the value at `start`, or -1; adds the commas between an array's own items. */
function valueEnd(text: string, start: number, commas: number[] | null): number {
  let depth = 0;
  for (let index = start; index < text.length;) {
    const code = text.charCodeAt(index);
    if (code === QUOTE) {
      // Most of a request is string content: `indexOf` passes it far faster than this loop.
      index = stringEnd(text, index);
      if (index < 0 || depth === 0) return index;
      continue;
    }
    if (code <= 0x20) return -1;
    if (code === OPEN_OBJECT || code === OPEN_ARRAY) depth += 1;
    else if (code === CLOSE_OBJECT || code === CLOSE_ARRAY) {
      if (depth === 0) return index > start ? index : -1;
      depth -= 1;
      if (depth === 0) return index + 1;
    } else if (code === COMMA) {
      if (depth === 0) return index > start ? index : -1;
      if (depth === 1) commas?.push(index);
    }
    index += 1;
  }
  return -1;
}
