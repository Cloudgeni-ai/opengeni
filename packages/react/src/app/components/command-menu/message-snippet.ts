/** Text kept before a message's match, from the start of a word, so the
 * match stays in view even beside a chat title on a phone. */
const LEAD = 16;
/** Characters the server returns on each side of a match; a side this long
 * was cut from a longer message. */
const SERVER_CONTEXT = 120;
/** Stands in for the match while the text around it is cleaned. */
const MATCH = "\uE000";

/** A found message's snippet as one plain line: markdown marks and code
 * fences dropped, list items joined with " · ", whitespace collapsed,
 * starting a word or two before the match and ending on a whole word, "…"
 * where text was left out. The match itself is kept as found, whitespace
 * aside. */
export function plainMessageSnippet(snippet: {
  text: string;
  matchStart: number;
  matchEnd: number;
}): { text: string; matchStart: number; matchEnd: number } {
  const { text, matchStart, matchEnd } = snippet;
  const match = text.slice(matchStart, matchEnd).replace(/\s+/g, " ");
  const marked = plain(
    `${text.slice(0, matchStart).replaceAll(MATCH, "")}${MATCH}${text.slice(matchEnd).replaceAll(MATCH, "")}`,
  );
  const at = marked.indexOf(MATCH);
  let before = marked.slice(0, at).trimStart();
  let after = marked.slice(at + MATCH.length).trimEnd();
  let leading = matchStart >= SERVER_CONTEXT - 1;
  if (leading || before.length > LEAD) {
    // Start after a space in the kept lead, never mid-word; with no space
    // (a long word, a URL, text without spaces) keep the lead as it is.
    let tail = before.slice(-LEAD);
    const space = tail.slice(0, -1).search(/\s/);
    if (space !== -1) tail = tail.slice(space + 1);
    else if (/^[\uDC00-\uDFFF]/.test(tail)) tail = tail.slice(1);
    before = tail;
    leading = true;
  }
  const trailing = text.length - matchEnd >= SERVER_CONTEXT - 1 && /\s\S+$/.test(after);
  if (trailing) after = after.replace(/\s+\S+$/, "");
  const prefix = `${leading ? "… " : ""}${before}`;
  return {
    text: `${prefix}${match}${after}${trailing ? " …" : ""}`,
    matchStart: prefix.length,
    matchEnd: prefix.length + match.length,
  };
}

const LIST_ITEM = /^[ \t]*(?:[-*+]|\d+[.)])[ \t]+/;

/** Message text as a plain sentence, line by line: code fence lines,
 * heading, quote, comment and list markers at the start of a line, inline
 * code marks and bold marks around words dropped; consecutive list items
 * joined with " · ", other lines with a space; whitespace collapsed. */
function plain(text: string): string {
  let out = "";
  let previousItem = false;
  for (const [index, raw] of text.split(/\r?\n/).entries()) {
    const item = LIST_ITEM.test(raw);
    const line = raw
      .replace(/^[ \t]*```\S*/, "")
      .replace(LIST_ITEM, "")
      .replace(/^[ \t]*(?:#{1,6}[ \t]+|>[ \t]*|\/\/[ \t]*)/, "");
    out += index === 0 ? line : `${previousItem && item ? " · " : " "}${line}`;
    previousItem = item;
  }
  return out
    .replace(/`+/g, "")
    .replace(/\*\*(?=\S)(.+?)(?<=\S)\*\*/g, "$1")
    .replace(/\s+/g, " ");
}
