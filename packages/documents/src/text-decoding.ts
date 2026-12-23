const UTF16_LABELS = new Set(["utf-16le", "utf-16be"]);

/**
 * Text of a text-like file. Spreadsheet exports and older editors still write
 * UTF-16 and Windows-1252; decoding those as UTF-8 replaced every accented
 * letter, so the kept text could no longer be found by its own words.
 */
export function decodeDocumentText(bytes: Uint8Array, contentType: string): string {
  // A byte order mark states the encoding, and TextDecoder leaves it out.
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) return decode(bytes, "utf-8");
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return decode(bytes, "utf-16le");
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return decode(bytes, "utf-16be");
  const declared = declaredEncoding(contentType);
  // These encodings can also be valid UTF-8 bytes, so only the label tells them apart.
  if (declared && (UTF16_LABELS.has(declared) || declared === "iso-2022-jp"))
    return decode(bytes, declared);
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    // Not valid UTF-8.
  }
  // A few damaged bytes in UTF-8 text (a log cut mid-character) are not
  // another encoding: keep every character that does decode.
  const lossy = decode(bytes, "utf-8");
  if (mostlyUtf8(lossy)) return lossy;
  return decode(bytes, declared && declared !== "utf-8" ? declared : "windows-1252");
}

function decode(bytes: Uint8Array, encoding: string): string {
  return new TextDecoder(encoding).decode(bytes);
}

function declaredEncoding(contentType: string): string | null {
  const label = /;\s*charset\s*=\s*"?([^\s;"]+)/iu.exec(contentType)?.[1];
  if (!label) return null;
  try {
    return new TextDecoder(label).encoding;
  } catch {
    return null;
  }
}

function mostlyUtf8(lossy: string): boolean {
  let valid = 0;
  let damaged = 0;
  for (const character of lossy) {
    if (character === "\ufffd") damaged += 1;
    else if (character > "\u007f") valid += 1;
  }
  return valid >= damaged;
}
