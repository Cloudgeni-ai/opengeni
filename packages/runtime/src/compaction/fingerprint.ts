import { readReasoningConfiguration } from "@opengeni/codex";
import { createHash } from "node:crypto";
import { type CompactionItem, isCompactionSummary } from "./items";
import { canonicalJsonValue } from "@opengeni/contracts/values";

export function compactionReplacementFingerprint(items: readonly CompactionItem[]): string {
  // PostgreSQL JSONB does not preserve JavaScript object-key insertion order.
  // Canonicalize recursively so a replacement has the same identity before
  // and after its durable round trip.
  const serialized = JSON.stringify(canonicalJsonValue(items));
  return createHash("sha256").update(serialized, "utf8").digest("hex");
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
