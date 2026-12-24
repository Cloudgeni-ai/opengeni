import type { ToolReviewContext } from "@opengeni/contracts";
import { decodeWords } from "postal-mime";

type ReviewEmail = NonNullable<ToolReviewContext["email"]>;

const ADDRESS_LINES = ["from", "to", "cc", "bcc"] as const;

/** Whether any name in the email's address lines is written as encoded words. */
export const hasEncodedNames = (email: ReviewEmail): boolean =>
  ADDRESS_LINES.some((field) => email[field].includes("=?"));

/** The saved email with the names in its address lines as a person reads them. */
export function withReadableNames(context: ToolReviewContext): ToolReviewContext {
  const { email } = context;
  if (!email || !hasEncodedNames(email)) return context;
  const lines = Object.fromEntries(
    ADDRESS_LINES.map((field) => [field, readableMailboxes(email[field])]),
  );
  return { ...context, email: { ...email, ...lines } };
}

/** One encoded word of a header; no part of it can match another's text. */
const ENCODED_WORD = /=\?[^?\s]+\?[bq]\?[^?\s]*\?=/iu;

/** A mailbox's name as a person reads it, or null to leave it as it was written. */
function readableName(written: string): string | null {
  if (!ENCODED_WORD.test(written)) return null;
  let plain = "";
  for (let index = 0; index < written.length; index += 1) {
    const character = written[index]!;
    if (character === '"') continue;
    plain += character === "\\" && index + 1 < written.length ? written[(index += 1)]! : character;
  }
  const name = decodeWords(plain.trim())
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f]+/gu, " ")
    .replace(/\p{Surrogate}/gu, "\ufffd")
    .trim();
  if (!name || /[<>]/u.test(name)) return null;
  return /[",;:()@[\]\\.]/u.test(name) ? `"${name.replace(/["\\]/gu, "\\$&")}"` : name;
}

/**
 * An address line with its encoded names as a person reads them. Names that
 * would then read as something else in the line are quoted; the rest of the
 * line stays as it was written. One pass over the line, whatever it holds: an
 * agent or a stranger's draft writes it.
 */
export function readableMailboxes(line: string): string {
  if (!line.includes("=?")) return line;
  let out = "";
  // Where the name being read starts: after a comma, a semicolon or a group's colon.
  let start = 0;
  let quoted = false;
  let bracket = false;
  for (let index = 0; index < line.length; index += 1) {
    const character = line[index]!;
    if (quoted && character === "\\") index += 1;
    else if (character === '"' && !bracket) quoted = !quoted;
    else if (quoted) continue;
    else if (bracket) bracket = character !== ">";
    else if (character === "<") {
      bracket = true;
      const written = line.slice(start, index);
      const name = readableName(written);
      out += name === null ? written : `${/^\s*/u.exec(written)![0]}${name} `;
      start = index;
    } else if (character === "," || character === ";" || character === ":") {
      out += line.slice(start, index + 1);
      start = index + 1;
    }
  }
  return out + line.slice(start);
}
