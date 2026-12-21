/**
 * A tool the agent called was refused because the organization has no
 * verified card: its result's error carries this code (see
 * `sandboxCardRequiredRefusal` in @opengeni/runtime). The timeline then tells
 * the person at that step, outside the folded work row, so they see how to
 * continue whatever the agent says next.
 */
const SANDBOX_CARD_REQUIRED_CODE = "sandbox_card_required";

/** Tool outputs larger than this are never an error result worth parsing. */
const MAX_PARSED_TEXT = 8_192;

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function errorCode(value: unknown): unknown {
  return record(record(value)?.error)?.code;
}

function parsed(text: unknown): unknown {
  if (typeof text !== "string" || text.length > MAX_PARSED_TEXT) return null;
  if (!text.includes(SANDBOX_CARD_REQUIRED_CODE)) return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

/** True when a tool output is the refusal for a missing verified card. */
export function cardRequiredFromToolOutput(output: unknown): boolean {
  if (typeof output === "string") return errorCode(parsed(output)) === SANDBOX_CARD_REQUIRED_CODE;
  const result = record(output);
  if (!result) return false;
  if (errorCode(result) === SANDBOX_CARD_REQUIRED_CODE) return true;
  if (errorCode(result.structuredContent) === SANDBOX_CARD_REQUIRED_CODE) return true;
  const content = Array.isArray(result.content) ? result.content : [];
  return content.some(
    (part) => errorCode(parsed(record(part)?.text)) === SANDBOX_CARD_REQUIRED_CODE,
  );
}
