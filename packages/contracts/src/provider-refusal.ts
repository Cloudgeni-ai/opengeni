/** The `turn.failed` code for a request the provider's safety systems refused. */
export const PROVIDER_SAFETY_REFUSAL_CODE = "provider_safety_refusal";

/** What the runtime records when Claude ends a response with `stop_reason: "refusal"`. */
export const CLAUDE_REFUSAL_MESSAGE =
  "Claude blocked this request through its safety systems. Automatic retries stopped.";

/** The provider's own reason for a safety refusal. It may leave out either part. */
export type ProviderRefusal = {
  category: string | null;
  explanation: string | null;
};

const MAX_CATEGORY_CHARS = 128;
const MAX_EXPLANATION_CHARS = 4_000;

/** Provider text PostgreSQL can store: no NUL, whole code points, bounded. */
function boundedText(value: unknown, maxChars: number): string | null {
  if (typeof value !== "string") return null;
  const text = Array.from(value.slice(0, maxChars * 2).replaceAll("\u0000", ""))
    .slice(0, maxChars)
    .join("")
    .replace(/[\ud800-\udfff]/gu, "\ufffd")
    .trim();
  return text || null;
}

/**
 * Reads a refusal reason from untrusted JSON: Claude's `stop_details`, or the
 * stored copy. Null when neither part is given.
 */
export function readProviderRefusal(value: unknown): ProviderRefusal | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const category = boundedText(record.category, MAX_CATEGORY_CHARS);
  const explanation = boundedText(record.explanation, MAX_EXPLANATION_CHARS);
  return category || explanation ? { category, explanation } : null;
}
