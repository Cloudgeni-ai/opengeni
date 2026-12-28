import { addressParser } from "postal-mime";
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

export function formatMailbox(value: string): string {
  const address = mailboxAddress(value),
    parsed = addressParser(value, { flatten: true })[0]!;
  return parsed.name
    ? `${/[^\x20-\x7e]/u.test(parsed.name) ? encodeHeader(parsed.name) : `"${escapeQuoted(parsed.name)}"`} <${address}>`
    : address;
}
