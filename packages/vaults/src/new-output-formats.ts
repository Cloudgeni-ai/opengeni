import { createPrivateKey } from "node:crypto";
import type { SecretRedactionSpan } from "./output-redaction";

// Authority only. Do not parse and reserialize the URL: that changes escapes,
// query ordering, and sometimes the text surrounding a URL in a tool result.
const database =
  /(?<![\w+.-])(?:postgres(?:ql)?|mysql|mariadb|rediss?|mongodb(?:\+srv)?):(?:\\?\/){2}[^:@\s/\\?#"<>`|]{0,256}:([^@\s/\\?#"<>`|]{1,2048}(?:@[\w.-]+)*)@([\w.-]+|\[[a-f\d:]+\]|%2f[\w.%~-]+)/giu;
const standIn =
  /^(?:\$\{?[\w]+\}?|\{[^}]*\}|%(?:\(\w+\))?s|%\w+%|\[(?:password|passwd|pwd|secret|token)\]|\*+|x+|\.{3}|…|(?:your[-_]?)?(?:pass(?:word)?|passwd|pwd|secret|token)(?:[-_]?here)?|(?:change|replace)[-_]?me|redacted|example)$/iu;
const exampleHost = /(?:^|\.)example(?:\.(?:org|net|com))?\.?$/iu;
const base62 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
const github =
  /\{\{secret(?:file)?:[^{}\r\n]*\}\}|\[redacted(?: secret)?: [^\]\r\n]{1,200}\]|(?<![\w.-])gh[pousr]_([A-Za-z0-9]{30})([A-Za-z0-9]{6})(?![\w-])/gu;
const pem =
  /-----BEGIN ((?:RSA |EC )?PRIVATE KEY)-----((?:[A-Za-z0-9+/=\r\n]|\\[rn]){40,16384})-----END \1-----/gu;

// Node 18 has no zlib.crc32. This runs only for a 30-byte ASCII candidate.
function crc32(text: string): number {
  let crc = -1;
  for (let i = 0; i < text.length; i++) {
    crc ^= text.charCodeAt(i);
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  }
  return ~crc >>> 0;
}

/** Only complete credentials in a newly produced result. Never a history filter. */
export function newOutputFormats(text: string): SecretRedactionSpan[] {
  const found: SecretRedactionSpan[] = [];
  if (text.includes("@") && text.includes(":")) {
    for (const match of text.matchAll(database)) {
      const password = match[1]!;
      if (
        // A passwordless host:port followed by a CSV field and an email
        // cannot be distinguished from an unescaped numeric password.
        /^\d{1,5}[,;&]/u.test(password) ||
        standIn.test(password) ||
        /[{}]|\$\(|\[redacted/iu.test(password) ||
        exampleHost.test(match[2]!)
      )
        continue;
      const end = match.index + match[0].length - match[2]!.length - 1;
      found.push({ start: end - password.length, end, label: "database password" });
    }
  }
  if (text.includes("gh")) {
    for (const match of text.matchAll(github)) {
      if (!match[1]) continue;
      let checksum = 0;
      for (const c of match[2]!) checksum = checksum * 62 + base62.indexOf(c);
      if (crc32(match[1]) === checksum)
        found.push({
          start: match.index,
          end: match.index + match[0].length,
          label: "GitHub token",
        });
    }
  }
  if (text.includes("PRIVATE KEY-----")) {
    for (const match of text.matchAll(pem)) {
      try {
        // Only unencrypted PEM. Neither a header nor a base64-shaped body suffices.
        createPrivateKey(match[0].replaceAll("\\r", "\r").replaceAll("\\n", "\n"));
        found.push({
          start: match.index,
          end: match.index + match[0].length,
          label: "private key",
        });
      } catch {
        /* An incomplete key or documentation example. */
      }
    }
  }
  return found;
}
