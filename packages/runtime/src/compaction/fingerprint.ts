import { readReasoningConfiguration } from "@opengeni/codex";
import { createHash } from "node:crypto";
import { type CompactionItem, isCompactionSummary } from "./items";

export function compactionReplacementFingerprint(items: readonly CompactionItem[]): string {
  // PostgreSQL JSONB does not preserve JavaScript object-key insertion order.
  // Canonicalize recursively so a replacement has the same identity before
  // and after its durable round trip.
  const serialized = JSON.stringify(canonicalJsonValue(items));
  return createHash("sha256").update(serialized, "utf8").digest("hex");
}

function canonicalJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalJsonValue);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>)
      .filter(([, entry]) => entry !== undefined)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, entry]) => [key, canonicalJsonValue(entry)]),
  );
}

/** Fingerprint the latest durable replacement prefix in active history. */
export function latestCompactionReplacementFingerprint(
  items: readonly CompactionItem[],
): string | null {
  for (let index = items.length - 1; index >= 0; index -= 1) {
    if (isCompactionSummary(items[index])) {
      const end =
        items[index + 1] && readReasoningConfiguration(items[index + 1]!) ? index + 2 : index + 1;
      return compactionReplacementFingerprint(items.slice(0, end));
    }
  }
  return null;
}
