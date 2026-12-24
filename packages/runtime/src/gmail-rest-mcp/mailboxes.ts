import { addressParser, decodeWords } from "postal-mime";
import { GmailRestInputError } from "./errors";
import { encodeHeader, escapeQuoted } from "./headers";

export function mailboxAddress(value: string): string {
  if (/[\r\n\u0000]/u.test(value))
    throw new GmailRestInputError("Email address contains an invalid header character");
  const addresses = addressParser(value, { flatten: true });
  const address = addresses[0]?.address;
  if (addresses.length !== 1 || !address || !/^[^\s<>@]+@[^\s<>@]+\.[^\s<>@]+$/u.test(address))
    throw new GmailRestInputError("Supply exactly one valid mailbox address per recipient");
  return address;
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
    .trim();
  if (!name || /[<>]/u.test(name)) return null;
  return /[",;:()@[\]\\.]/u.test(name) ? `"${escapeQuoted(name)}"` : name;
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

export function formatMailbox(value: string): string {
  const address = mailboxAddress(value),
    parsed = addressParser(value, { flatten: true })[0]!;
  return parsed.name
    ? `${/[^\x20-\x7e]/u.test(parsed.name) ? encodeHeader(parsed.name) : `"${escapeQuoted(parsed.name)}"`} <${address}>`
    : address;
}
