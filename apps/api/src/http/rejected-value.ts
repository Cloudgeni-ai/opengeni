import type { Context } from "hono";
import { ApiHttpError } from "./api-error";

const NUMBER_OUT_OF_RANGE = /value "([^"]*)" is out of range for type (?:smallint|integer|bigint)/u;
const LONE_SURROGATE = /[\uD800-\uDFFF]/u;
const INVALID_JSON_TEXT = "invalid input syntax for type json";

/**
 * A number too large for its column (SQLSTATE 22003), or text with half of a
 * surrogate pair bound for a jsonb column (22P02): PostgreSQL refuses the
 * statement and would again, so answer 400, not a retryable 500.
 *
 * Deliberately narrow: the request itself must hold the refused value. One the
 * server produced stays a genuine 500.
 */
export async function rejectedValueHttpError(
  error: unknown,
  c: Context,
): Promise<ApiHttpError | null> {
  const rejection = databaseRejection(error);
  if (!rejection) return null;
  if (rejection.kind === "number") {
    const { text } = rejection;
    const sent = (value: unknown) => String(Number(value)) === text;
    const url = new URL(c.req.url);
    const inUrl = [...url.searchParams.values(), ...url.pathname.split("/")].some(sent);
    if (!inUrl && !(await requestBodyHolds(c, (value) => typeof value === "number" && sent(value))))
      return null;
    return refusal(`${text.slice(0, 64)} is too large.`, "number_out_of_range");
  }
  if (
    !(await requestBodyHolds(c, (value) => typeof value === "string" && LONE_SURROGATE.test(value)))
  )
    return null;
  return refusal(
    "Text contains half of a surrogate pair, which is not valid Unicode. Remove it and try again.",
    "malformed_unicode",
  );
}

function refusal(message: string, code: string): ApiHttpError {
  return new ApiHttpError(400, {
    code: "validation_failed",
    message,
    retryable: false,
    outcomeUnknown: false,
    details: { code },
  });
}

/** What PostgreSQL refused, found through a bounded cause chain. */
function databaseRejection(
  error: unknown,
): { kind: "number"; text: string } | { kind: "unicode" } | null {
  let current: unknown = error;
  for (let depth = 0; depth < 6 && current instanceof Error; depth += 1) {
    const code = (current as { code?: unknown }).code;
    if (code === "22003") {
      const text = NUMBER_OUT_OF_RANGE.exec(current.message)?.[1];
      if (text) return { kind: "number", text };
    }
    if (code === "22P02" && current.message.includes(INVALID_JSON_TEXT)) return { kind: "unicode" };
    current = current.cause;
  }
  return null;
}

/** Whether any value or key of the request's JSON body matches. */
async function requestBodyHolds(
  c: Context,
  matches: (value: unknown) => boolean,
): Promise<boolean> {
  // The route has read the body, so this returns hono's cached copy. A body
  // consumed any other way cannot be read again and proves nothing.
  const text = await c.req.text().catch(() => "");
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return false;
  }
  const pending: unknown[] = [body];
  while (pending.length > 0) {
    const value = pending.pop();
    if (matches(value)) return true;
    if (value !== null && typeof value === "object") {
      for (const [key, child] of Object.entries(value)) pending.push(key, child);
    }
  }
  return false;
}
