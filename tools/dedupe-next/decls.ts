/** The value as a record, or null when it isn't an object or is an array. */
export function recordOrNull(value: unknown): Record<string, unknown> | null {
  return isRecord(value) ? value : null;
}

/** The value as a record, or an empty one when it isn't an object or is an array. */
export function recordOrEmpty(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {};
}

/** The value when it is a string with at least one character. */
export function nonEmptyText(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

/** The value when it is a string with at least one character, or null. */
export function nonEmptyTextOrNull(value: unknown): string | null {
  return nonEmptyText(value) ?? null;
}

/** The value, untrimmed, when it is a string that isn't only white space. */
export function nonBlankString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

/** The value, untrimmed, when it is a string that isn't only white space, or null. */
export function nonBlankStringOrNull(value: unknown): string | null {
  return nonBlankString(value) ?? null;
}

/** The value when it is a finite number, or null. */
export function finiteNumberOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/** An `Error` as it is, or one with the value converted to a string as its message. */
export function asError(value: unknown): Error {
  return value instanceof Error ? value : new Error(String(value));
}

/** Orders strings by UTF-16 code unit, the same in every locale. */
export function compareCodeUnits(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

/** Whether a string is an RFC 4122 UUID of any version. */
export function isUuid(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(value);
}

/** The length of a string's UTF-8 encoding. */
export function utf8ByteLength(value: string): number {
  return new TextEncoder().encode(value).byteLength;
}

/** Whether two byte arrays hold the same bytes. */
export function equalBytes(left: Uint8Array, right: Uint8Array): boolean {
  if (left.byteLength !== right.byteLength) return false;
  for (let index = 0; index < left.byteLength; index += 1) {
    if (left[index] !== right[index]) return false;
  }
  return true;
}

/** The text with its first letter in upper case. */
export function capitalized(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** The text with its first letter in lower case. */
export function lowerFirst(text: string): string {
  return text.charAt(0).toLowerCase() + text.slice(1);
}

/** The text, or its start and an ellipsis when it is longer than `max` characters. */
export function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

/** The trimmed values without empty ones and repeats, in their first order. */
export function uniqueStrings(values: readonly string[]): string[] {
  return [...new Set(values.map((value) => value.trim()).filter(Boolean))];
}

/** Whether two values have the same JSON, key order included. */
export function sameJson(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

/** Resolves after `ms` milliseconds. */
export function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** The text as one single-quoted POSIX shell word. */
export function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

/** The start of the current month in UTC. */
export function startOfUtcMonth(): Date {
  const now = new Date();
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
}

/** Escapes text for XML or HTML element content. */
export function escapeXmlText(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

/** A timestamp column's value as ISO text; the driver returns a `Date` or text. */
export function isoTimestamp(value: Date | string): string {
  return new Date(value).toISOString();
}

/** A timestamp column's value as a `Date`; the driver returns a `Date` or text. */
export function timestampDate(value: Date | string): Date {
  return value instanceof Date ? value : new Date(value);
}

/** A nullable timestamp column's value as a `Date`. */
export function nullableTimestampDate(value: Date | string | null | undefined): Date | null {
  return value === null || value === undefined ? null : new Date(value);
}

/** The strings of an array, trimmed, without empty ones and repeats; empty for anything else. */
export function uniqueStringList(value: unknown): string[] {
  return Array.isArray(value)
    ? uniqueStrings(value.filter((entry): entry is string => typeof entry === "string"))
    : [];
}

/** The value when it is a string, or an empty one. */
export function stringOrEmpty(value: unknown): string {
  return typeof value === "string" ? value : "";
}

/** The records of an array; empty for anything else. */
export function recordList(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value) ? value.filter(isRecord) : [];
}

/** The segment with its percent encoding undone once, or as it is when that isn't valid. */
export function decodedUriComponent(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

/** Whether two lists hold the same strings in the same order. */
export function sameStringList(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

/** The value as JSON with every object's keys sorted. */
export function stableJson(value: unknown): string {
  return JSON.stringify(sortJson(value));
}

/** The SHA-256 digest of text (as UTF-8) or bytes, in hexadecimal. */
export function hexDigest(data: string | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

/** The SHA-256 digest of text (as UTF-8) or bytes, written `sha256:<hex>`. */
export function prefixedDigest(data: string | Uint8Array): `sha256:${string}` {
  return `sha256:${hexDigest(data)}`;
}

/** The SHA-256 digest of a value's JSON, in hexadecimal. */
export function jsonDigest(value: unknown): string {
  return hexDigest(JSON.stringify(value));
}

/** The length of a string's UTF-8 encoding, without building it. */
export function utf8Bytes(value: string): number {
  return Buffer.byteLength(value, "utf8");
}

/** The length of a value's JSON in UTF-8. */
export function jsonBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), "utf8");
}

/** Bytes as unpadded base64url. */
export function base64Url(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64url");
}

/** The form of a name that decides whether two names are the same: case and outer white space don't count. */
export function nameKey(name: string): string {
  return name.normalize("NFC").trim().toLowerCase();
}

/** Whether the value is an object or an array. */
export function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

/** The value as a record, or undefined when it isn't an object or is an array. */
export function recordOrUndefined(value: unknown): Record<string, unknown> | undefined {
  return isRecord(value) ? value : undefined;
}

/** The trimmed text, or null when the value isn't a string or has only white space. */
export function trimmedStringOrNull(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

/** The strings of an array; empty for anything else. */
export function stringList(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === "string")
    : [];
}

/** Whether the value is a digest written `sha256:<hex>`. */
export function isPrefixedDigest(value: unknown): value is string {
  return typeof value === "string" && /^sha256:[0-9a-f]{64}$/u.test(value);
}
