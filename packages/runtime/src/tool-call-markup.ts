/**
 * A model's own tool-call argument markup, left in a field by a provider's
 * parser. GLM writes a call as `name<arg_key>k</arg_key><arg_value>v</arg_value>`
 * and Qwen as `<parameter=k>v</parameter>`; a provider that parses only part of
 * it can leave the rest, or a JSON object, inside the `name` or `arguments`
 * string of a `tool_invoke` call. These helpers read that text back only when
 * it parses completely and unambiguously; anything else is null.
 */

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const CALL_END = /\s*(?:<\/tool_call>|<\/function>)\s*$/u;

type Pair = [key: string, value: string];

/**
 * Key/value pairs in one markup style, consuming the whole text. A missing
 * closing tag is accepted only on the last value and only when `openLast`
 * says that value's end is known; a value holding the next key's opening tag
 * is ambiguous.
 */
function parsePairs(
  text: string,
  open: RegExp,
  close: string,
  nextOpen: string,
  openLast: boolean,
): Pair[] | null {
  const pairs: Pair[] = [];
  let rest = text;
  while (rest.trim() !== "") {
    const opened = open.exec(rest);
    if (!opened) return null;
    const key = opened[1]!.trim();
    if (!key) return null;
    rest = rest.slice(opened[0].length);
    const end = rest.indexOf(close);
    if (end < 0 && !openLast) return null;
    const value = end < 0 ? rest.trimEnd() : rest.slice(0, end);
    if (value.includes(nextOpen)) return null;
    pairs.push([key, value]);
    if (end < 0) return pairs;
    rest = rest.slice(end + close.length);
  }
  return pairs.length > 0 ? pairs : null;
}

/**
 * How a text's end is known. A last value without its closing tag is read
 * only when its end is known: the text is a complete JSON string the provider
 * parsed (`bounded`), or it ends with the call's own closing tag. Otherwise a
 * cut-off generation could run with a truncated value.
 */
export type ArgumentTextOptions = { bounded?: boolean };

/** GLM `<arg_key>` / `<arg_value>` or Qwen `<parameter=…>` pairs, as strings. */
export function parseArgumentMarkup(
  text: string,
  options: ArgumentTextOptions = {},
): Record<string, string> | null {
  const openLast = options.bounded === true || CALL_END.test(text);
  const body = text.replace(CALL_END, "");
  const pairs = /^\s*<arg_key>/u.test(body)
    ? parsePairs(
        body,
        /^\s*<arg_key>([\s\S]*?)<\/arg_key>\s*<arg_value>/u,
        "</arg_value>",
        "<arg_key>",
        openLast,
      )
    : /^\s*<parameter=/u.test(body)
      ? (parsePairs(
          body,
          /^\s*<parameter=([^>]*)>\n?/u,
          "</parameter>",
          "<parameter=",
          openLast,
        )?.map(([key, value]): Pair => [key, value.replace(/\n$/u, "")]) ?? null)
      : null;
  if (!pairs) return null;
  const result: Record<string, string> = {};
  for (const [key, value] of pairs) {
    if (Object.hasOwn(result, key)) return null;
    result[key] = value;
  }
  return result;
}

/** A JSON object, or argument markup, written as text; otherwise null. */
export function parseArgumentText(
  text: string,
  options: ArgumentTextOptions = {},
): Record<string, unknown> | null {
  if (CALL_END.test(text) && !options.bounded) return parseCallText(text);
  const trimmed = text.replace(CALL_END, "").trim();
  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      return isRecord(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }
  return parseArgumentMarkup(trimmed, options);
}

function parseCallText(text: string): Record<string, unknown> | null {
  const trimmed = text.replace(CALL_END, "").trim();
  if (trimmed.startsWith("{")) return parseArgumentText(trimmed, { bounded: true });
  // It ended with the call's closing tag, so its last value is complete.
  return parseArgumentMarkup(trimmed, { bounded: true });
}

const LEADING_CLOSE = /^\s*<\/(?:arg_value|parameter|arg_key)>/u;

/**
 * A `name` that carries more than a name: the leading tool name and the text
 * after it (markup or a JSON object). Null when the name has no such text.
 */
export function splitNameAndArgumentText(name: string): { base: string; rest: string } | null {
  const start = name.search(/[<{]/u);
  if (start < 0) return null;
  const base = name.slice(0, start).trim();
  return { base, rest: name.slice(start).replace(LEADING_CLOSE, "") };
}
