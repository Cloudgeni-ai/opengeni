import { createHash } from "node:crypto";

export function digestCanonicalJson(value: unknown): string {
  return createHash("sha256").update(canonicalJsonText(value), "utf8").digest("hex");
}

/** JSON text with every object's keys in canonical order. */
export function canonicalJsonText(value: unknown): string {
  return JSON.stringify(canonicalJsonValue(value));
}

/** Compare canonical JSON keys by JavaScript UTF-16 code units, independent of host locale. */
export function compareCanonicalStrings(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function canonicalJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalJsonValue);
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>).sort(([left], [right]) =>
      compareCanonicalStrings(left, right),
    );
    // These pairs are private copies. Reuse them rather than allocating a
    // second pair array for every object in a potentially large tool schema.
    for (const entry of entries) entry[1] = canonicalJsonValue(entry[1]);
    return Object.fromEntries(entries);
  }
  return value;
}
