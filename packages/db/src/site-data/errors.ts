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

/** A members-only collection holding records can't be widened: they may be shared-account data. */
export function audienceLocked(name: string): SiteDataError {
  return new SiteDataError(
    "conflict",
    `${name} is for workspace members only and holds records, so its audience can't be widened. Reset it first, or keep it members-only.`,
    { reason: "audience_locked" },
  );
}
