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

/**
 * An address line with its encoded names as a person reads them. Names that
 * would then read as something else in the line are quoted; the rest of the
 * line stays as it was written.
 */
export function readableMailboxes(line: string): string {
  return line.replace(
    /"?([^",;:<>]*=\?[^",;<>]*\?=[^",;:<>]*)"?\s*(?=<)/gu,
    (written: string, encoded: string) => {
      // eslint-disable-next-line no-control-regex
      const name = decodeWords(encoded.trim())
        .replace(/[\u0000-\u001f\u007f]+/gu, " ")
        .trim();
      if (!name || /[<>]/u.test(name)) return written;
      const before = /^"?\s*/u.exec(written)![0].replace('"', "");
      return `${before}${/[",;:()@[\]\\.]/u.test(name) ? `"${escapeQuoted(name)}"` : name} `;
    },
  );
}

export function formatMailbox(value: string): string {
  const address = mailboxAddress(value),
    parsed = addressParser(value, { flatten: true })[0]!;
  return parsed.name
    ? `${/[^\x20-\x7e]/u.test(parsed.name) ? encodeHeader(parsed.name) : `"${escapeQuoted(parsed.name)}"`} <${address}>`
    : address;
}
