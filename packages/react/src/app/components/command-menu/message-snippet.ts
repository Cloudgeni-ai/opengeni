/** Text kept before a message's match, from the start of a word, so the
 * match stays in view even beside a chat title on a phone. */
const LEAD = 16;
/** Characters the server returns on each side of a match; a side this long
 * was cut from a longer message. */
const SERVER_CONTEXT = 120;

/** A found message's snippet as one plain line: markdown marks and code
 * fences dropped, whitespace collapsed, starting a word or two before the
 * match and ending on a whole word, "…" where text was left out. The match
 * itself is kept as found, whitespace aside. */
export function plainMessageSnippet(snippet: {
  text: string;
  matchStart: number;
  matchEnd: number;
}): { text: string; matchStart: number; matchEnd: number } {
  const { text, matchStart, matchEnd } = snippet;
  let before = plain(text.slice(0, matchStart)).trimStart();
  const match = text.slice(matchStart, matchEnd).replace(/\s+/g, " ");
  let after = plain(text.slice(matchEnd)).trimEnd();
  let leading = matchStart >= SERVER_CONTEXT - 1;
  if (leading || before.length > LEAD) {
    // Start after the first space in the kept lead: never mid-word.
    const tail = before.slice(-LEAD);
    const space = tail.search(/\s/);
    before = space === -1 ? "" : tail.slice(space + 1);
    leading = true;
  }
  const trailing = text.length - matchEnd >= SERVER_CONTEXT - 1 && /\S$/.test(after);
  if (trailing) after = after.replace(/\s*\S+$/, "");
  const prefix = `${leading ? "… " : ""}${before}`;
  return {
    text: `${prefix}${match}${after}${trailing ? " …" : ""}`,
    matchStart: prefix.length,
    matchEnd: prefix.length + match.length,
  };
}

/** Message text as a plain sentence: code fences, inline code marks, list,
 * heading, quote and comment markers and bold marks dropped, whitespace
 * collapsed to single spaces. */
function plain(text: string): string {
  return text
    .replace(/```[^\s`]*/g, " ")
    .replace(/`+/g, "")
    .replace(/^[ \t]*(?:[-*+]|\d+[.)])[ \t]+/gm, "")
    .replace(/^[ \t]*(?:#{1,6}|>|\/\/)[ \t]*/gm, "")
    .replace(/\*\*|__/g, "")
    .replace(/\s+/g, " ");
}
