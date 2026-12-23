import { SiteDataError } from "./types";

export function databaseErrorCode(error: unknown): string {
  let current: unknown = error;
  for (let depth = 0; depth < 8 && current && typeof current === "object"; depth += 1) {
    const code = (current as { code?: unknown }).code;
    if (typeof code === "string" && /^[0-9A-Z]{5}$/u.test(code)) return code;
    current = (current as { cause?: unknown }).cause;
  }
  return "";
}

export function validationError(
  message: string,
  details: Record<string, unknown> = {},
): SiteDataError {
  return new SiteDataError("validation", message, details);
}

// JSON.stringify writes NUL and unpaired surrogates as escapes; the escape is
// real only after an even number of backslashes.
const NUL_ESCAPE = /(?<!\\)(?:\\\\)*\\u0000/u;
const SURROGATE_ESCAPE = /(?<!\\)(?:\\\\)*\\ud[89a-f][0-9a-f]{2}/u;

/** Why PostgreSQL can't store this value's text, or null when it can. */
function unstorableText(value: unknown): string | null {
  const json = JSON.stringify(value) ?? "";
  if (NUL_ESCAPE.test(json)) return "a NUL character (\\u0000)";
  if (SURROGATE_ESCAPE.test(json)) return "a broken Unicode character (an unpaired surrogate)";
  return null;
}

/**
 * Run a write and turn the database refusing the caller's text into a
 * validation error naming it. The values are searched only after a failure,
 * so an ordinary write pays nothing.
 */
export async function withUnstorableErrors<T>(
  values: readonly unknown[],
  run: () => Promise<T>,
  indexed = false,
): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (databaseErrorCode(error).startsWith("22"))
      for (const [index, value] of values.entries()) {
        const problem = unstorableText(value);
        if (problem)
          throw validationError(
            `Text can't contain ${problem}. Remove it and try again.`,
            indexed ? { index } : {},
          );
      }
    throw error;
  }
}

/** A members-only collection holding records can't be widened: they may be shared-account data. */
export function audienceLocked(name: string): SiteDataError {
  return new SiteDataError(
    "conflict",
    `${name} is for workspace members only and holds records, so its audience can't be widened. Reset it first, or keep it members-only.`,
    { reason: "audience_locked" },
  );
}
