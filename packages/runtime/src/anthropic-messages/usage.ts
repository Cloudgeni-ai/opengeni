import { Usage } from "@openai/agents";
import type { Json } from "./values";

/**
 * Usage of one logical response. A paused turn's continuations are separate
 * billed requests, each re-sending the whole prefix: the totals sum them for
 * billing, and the per-request entries keep the final request's input as the
 * real context size.
 */
export function normalizeUsage(raw: Json, perRequest: Json[] = []): Usage {
  const usage = requestUsage(raw);
  if (perRequest.length < 2) return usage;
  return new Usage({
    requests: perRequest.length,
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    totalTokens: usage.totalTokens,
    inputTokensDetails: usage.inputTokensDetails[0],
    outputTokensDetails: usage.outputTokensDetails[0],
    requestUsageEntries: perRequest.map((entry) => {
      const request = requestUsage(entry);
      return {
        inputTokens: request.inputTokens,
        outputTokens: request.outputTokens,
        totalTokens: request.totalTokens,
        inputTokensDetails: request.inputTokensDetails[0],
        outputTokensDetails: request.outputTokensDetails[0],
      };
    }),
  });
}

function requestUsage(raw: Json): Usage {
  const count = (value: unknown) =>
    typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : 0;
  const cached = count(raw.cache_read_input_tokens);
  const written = count(raw.cache_creation_input_tokens);
  const input = count(raw.input_tokens) + cached + written;
  const output = count(raw.output_tokens);
  return new Usage({
    requests: 1,
    inputTokens: input,
    outputTokens: output,
    totalTokens: input + output,
    inputTokensDetails: {
      cached_tokens: cached,
      cache_write_tokens: written,
      ...(raw.cache_creation?.ephemeral_5m_input_tokens === undefined
        ? {}
        : { cache_write_tokens_5m: count(raw.cache_creation.ephemeral_5m_input_tokens) }),
      ...(raw.cache_creation?.ephemeral_1h_input_tokens === undefined
        ? {}
        : { cache_write_tokens_1h: count(raw.cache_creation.ephemeral_1h_input_tokens) }),
    },
    outputTokensDetails: { reasoning_tokens: count(raw.output_tokens_details?.thinking_tokens) },
  });
}

/** Sums every numeric usage counter, keeping the latest non-numeric fields. */
export function addUsage(previous: unknown, next: unknown): unknown {
  if (typeof previous === "number" && typeof next === "number") return previous + next;
  if (
    previous &&
    next &&
    typeof previous === "object" &&
    typeof next === "object" &&
    !Array.isArray(previous) &&
    !Array.isArray(next)
  ) {
    const result: Json = { ...(previous as Json) };
    for (const [key, value] of Object.entries(next as Json))
      result[key] = key in result ? addUsage(result[key], value) : value;
    return result;
  }
  return next ?? previous;
}
