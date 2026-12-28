/** The codex backend's hard-cap error type (ChatGPT/Codex usage limit reached). */
export const CODEX_USAGE_LIMIT_ERROR_TYPE = "usage_limit_reached";

export type CodexUsageLimitInfo = {
  /** Seconds until the usage cap resets, when the backend reported it. */
  resetsInSeconds: number | null;
};

/** No usage window is this long: a later reset is a malformed or misread value. */
const MAX_PLAUSIBLE_RESET_SECONDS = 366 * 24 * 60 * 60;

/**
 * Seconds until the cap resets. The backend reports them, the reset time as
 * epoch seconds, or both. An implausibly distant reset counts as unreported,
 * so it cannot park an account.
 */
export function codexUsageLimitResetSeconds(
  error: Record<string, unknown> | undefined,
): number | undefined {
  const seconds = error?.resets_in_seconds;
  if (
    typeof seconds === "number" &&
    seconds <= MAX_PLAUSIBLE_RESET_SECONDS &&
    Number.isFinite(seconds)
  )
    return seconds;
  const at = error?.resets_at;
  if (typeof at !== "number" || !Number.isFinite(at) || at <= 0) return undefined;
  const remaining = Math.max(0, Math.ceil(at - Date.now() / 1000));
  return remaining <= MAX_PLAUSIBLE_RESET_SECONDS ? remaining : undefined;
}

/**
 * Classify a thrown error as a ChatGPT/Codex usage-cap (429 usage_limit_reached)
 * and extract the reset window. The SDK surfaces the codex backend's 429 as an
 * OpenAI APIError whose `.type` (and `.error.type`) is `usage_limit_reached` and
 * whose `.error.resets_in_seconds` carries the cap reset. Walks the cause chain
 * and tolerates the message-only shape so it survives any SDK re-wrapping.
 * Returns null for anything that is not a usage cap.
 */
export function classifyCodexUsageLimitError(error: unknown): CodexUsageLimitInfo | null {
  let cur: unknown = error;
  for (let depth = 0; depth < 6 && cur && typeof cur === "object"; depth++) {
    const e = cur as Record<string, unknown>;
    const body = (e.error && typeof e.error === "object" ? e.error : undefined) as
      | Record<string, unknown>
      | undefined;
    const type =
      (typeof e.type === "string" ? e.type : undefined) ??
      (typeof body?.type === "string" ? body.type : undefined);
    const message = typeof e.message === "string" ? e.message : "";
    const status = Number(e.status);
    if (
      type === CODEX_USAGE_LIMIT_ERROR_TYPE ||
      message.includes(CODEX_USAGE_LIMIT_ERROR_TYPE) ||
      (status === 429 && /usage limit/i.test(message))
    ) {
      const resets = codexUsageLimitResetSeconds(body) ?? codexUsageLimitResetSeconds(e) ?? null;
      return { resetsInSeconds: resets };
    }
    cur = e.cause;
  }
  return null;
}

/**
 * An explicit `usage_limit_reached` type or code anywhere on the error: its
 * message, code, type, name or param, through `error`, `cause`, `response`
 * and `data`. Unlike the looser 429 "usage limit" wording, this closed type
 * is Codex usage-cap evidence however the error was wrapped.
 */
export function hasCodexUsageLimitType(value: unknown, seen = new WeakSet<object>()): boolean {
  if (typeof value === "string") return value.includes(CODEX_USAGE_LIMIT_ERROR_TYPE);
  if (!value || typeof value !== "object" || seen.has(value)) return false;
  seen.add(value);
  const record = value as Record<string, unknown>;
  for (const key of ["message", "code", "type", "name", "param"]) {
    const field = record[key];
    if (typeof field === "string" && field.includes(CODEX_USAGE_LIMIT_ERROR_TYPE)) return true;
  }
  return ["error", "cause", "response", "data"].some((key) =>
    hasCodexUsageLimitType(record[key], seen),
  );
}
