export const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function decodeCanonicalBase64(value: unknown): Uint8Array | null {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length % 4 !== 0 ||
    !/^[A-Za-z0-9+/]+={0,2}$/.test(value)
  ) {
    return null;
  }
  // Archives reach hundreds of MB: decode once into a view (no copy), and
  // prove canonical form from the length and the final quantum, the only place
  // non-zero pad bits can hide, instead of re-encoding the whole payload.
  const decoded = Buffer.from(value, "base64");
  const padding = value.endsWith("==") ? 2 : value.endsWith("=") ? 1 : 0;
  if (decoded.length !== (value.length / 4) * 3 - padding) return null;
  const lastQuantumStart = (value.length / 4 - 1) * 3;
  if (decoded.subarray(lastQuantumStart).toString("base64") !== value.slice(-4)) return null;
  return new Uint8Array(decoded.buffer, decoded.byteOffset, decoded.length);
}

/** Any hex UUID shape, so a stored attempt id is cast only when castable. */
export const UUID_TEXT_PATTERN_SQL =
  "^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$";

export function confidenceToStorage(value: number): number {
  if (!Number.isFinite(value)) {
    return 50;
  }
  return Math.round(Math.min(Math.max(value, 0), 1) * 100);
}

export function confidenceFromStorage(value: number): number {
  return Number((Math.min(Math.max(value, 0), 100) / 100).toFixed(2));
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

export function isoFromColumn(value: unknown): string {
  return (value instanceof Date ? value : new Date(String(value))).toISOString();
}

export function finiteNumberOrZero(value: unknown): number {
  if (value === null || value === undefined) return 0;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}
