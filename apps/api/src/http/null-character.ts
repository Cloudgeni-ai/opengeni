import type { Context } from "hono";
import { ApiHttpError } from "./api-error";

/** A JSON-escaped, a literal and a percent-encoded null character. */
const NULL_CHARACTER_IN_BODY = /\\u0000|\0/u;
const NULL_CHARACTER_IN_URL = /%00/u;

/**
 * PostgreSQL text cannot hold a null character, so a request that puts one in
 * a name, a title or a search fails on its statement (SQLSTATE 22021, or
 * 22P05 for a jsonb escape). Sending it again cannot succeed: answer 400, not
 * a retryable 500.
 *
 * Deliberately narrow: the request itself must contain the character. Text
 * the server produced (tool output, a stored value) stays a genuine 500.
 */
export async function nullCharacterHttpError(
  error: unknown,
  c: Context,
): Promise<ApiHttpError | null> {
  if (!isNullCharacterRejection(error)) return null;
  if (!NULL_CHARACTER_IN_URL.test(c.req.url)) {
    // The route has read the body, so this returns hono's cached copy. A body
    // consumed any other way cannot be read again and proves nothing.
    const body = await c.req.text().catch(() => "");
    if (!NULL_CHARACTER_IN_BODY.test(body)) return null;
  }
  return new ApiHttpError(400, {
    code: "validation_failed",
    message: "Text can't contain a null character (U+0000). Remove it and try again.",
    retryable: false,
    outcomeUnknown: false,
    details: { code: "null_character" },
  });
}

/** The two ways PostgreSQL refuses a null character, found through a bounded cause chain. */
export function isNullCharacterRejection(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 6 && current instanceof Error; depth += 1) {
    const code = (current as { code?: unknown }).code;
    if (code === "22021" && /: 0x00$/u.test(current.message)) return true;
    if (code === "22P05") return true;
    current = current.cause;
  }
  return false;
}
