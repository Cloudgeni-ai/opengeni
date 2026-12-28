import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { AnthropicRequestError } from "../anthropic-request-error";
import type { Json } from "./values";

/**
 * The order in which a session tries an organization's Anthropic API keys
 * (rendezvous hashing of the session over the key ids). A session keeps its
 * first key while that key serves: Anthropic's prompt cache, signed thinking
 * and search results belong to the key's Anthropic organization, so moving
 * would throw them away. Removing or refusing one key moves only the sessions
 * that were on it, and adding one moves only the sessions it now ranks first.
 */
export function anthropicApiKeyOrder<T extends { id: string }>(
  keys: readonly T[],
  session: string,
): T[] {
  const score = (id: string) =>
    createHash("sha256").update(`${session}\0${id}`).digest().readBigUInt64BE(0);
  return keys
    .map((key) => ({ key, score: score(key.id) }))
    .sort((a, b) => (a.score === b.score ? 0 : a.score > b.score ? -1 : 1))
    .map(({ key }) => key);
}

/**
 * Anthropic refused an API key because its organization can't pay: the
 * credit balance is too low (HTTP 400), a billing error (402), or the
 * organization's own spend limit. Credits don't come back by themselves, so
 * the key stays out until an administrator checks it again.
 */
export function isAnthropicApiKeyCreditRefusal(error: unknown): boolean {
  if (!(error instanceof AnthropicRequestError)) return false;
  if (error.status === 402 || error.errorType === "billing_error") return true;
  if (error.code === "anthropic_billing_error" || error.code === "enforced_spend_limit_reached")
    return true;
  return error.status === 400 && /\bcredit balance is too low\b/i.test(error.detail ?? "");
}

/** Every key of the organization's pool is out of credits; nothing was sent. */
export const ANTHROPIC_API_KEYS_OUT_OF_CREDITS = "anthropic_api_keys_out_of_credits";

type AnthropicApiKeyRefusalReporter = (providerId: string, keyId: string) => void;

export const apiKeyObservers = new AsyncLocalStorage<{
  refused: AnthropicApiKeyRefusalReporter;
  accepted?: AnthropicApiKeyRefusalReporter;
}>();

/**
 * Runs `run` with `report` told of each pooled Anthropic API key that runs
 * out of credits during it, so the caller can record it for later turns.
 */
export function withAnthropicApiKeyRefusals<T>(
  report: AnthropicApiKeyRefusalReporter,
  run: () => Promise<T>,
  accepted?: AnthropicApiKeyRefusalReporter,
): Promise<T> {
  return apiKeyObservers.run({ refused: report, ...(accepted ? { accepted } : {}) }, run);
}

/** Preserve documented spend proof, without retaining an arbitrary error body. */
export function anthropicSpendLimitCode(error: unknown): string | undefined {
  if (!error || typeof error !== "object" || Array.isArray(error)) return undefined;
  const value = error as Json;
  if (
    value.type === "rate_limit_error" &&
    value.details?.error_code === "enforced_spend_limit_reached"
  )
    return "enforced_spend_limit_reached";
  if (
    value.type === "invalid_request_error" &&
    typeof value.message === "string" &&
    /^You have reached your specified (?:workspace )?API usage limits\b/.test(value.message)
  )
    return "enforced_spend_limit_reached";
  return undefined;
}

export function anthropicHttpSpendLimitCode(detail: string): string | undefined {
  try {
    return anthropicSpendLimitCode(JSON.parse(detail)?.error);
  } catch {
    return undefined;
  }
}
