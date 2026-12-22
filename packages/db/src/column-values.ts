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

export function cleanDbString(value: string | undefined | null): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

export function requireDbString(value: string, field: string): string {
  const trimmed = cleanDbString(value);
  if (!trimmed) {
    throw new Error(`${field} is required`);
  }
  return trimmed;
}

export function confidenceToStorage(value: number): number {
  if (!Number.isFinite(value)) {
    return 50;
  }
  return Math.round(Math.min(Math.max(value, 0), 1) * 100);
}

export function confidenceFromStorage(value: number): number {
  return Number((Math.min(Math.max(value, 0), 100) / 100).toFixed(2));
}
