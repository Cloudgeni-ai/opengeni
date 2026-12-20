import type { ResolvedModelProvider, Settings } from "@opengeni/config";
import { withModelProviderConnections } from "@opengeni/network";
import {
  assertInferenceResidencyForRequest,
  inferenceResidencyRequirement,
} from "./inference-residency";
import { organizationDirectProviderFetch } from "./model-provider-client";

/**
 * One embeddings request to an organization's own OpenAI model or Azure
 * OpenAI embeddings deployment. The request fields are forwarded unchanged and
 * the provider's answer is returned as the exact bytes it sent, so vectors are
 * never parsed into numbers and re-serialized, rounded, normalized or
 * re-encoded. The body is parsed only to check its shape and read usage.
 *
 * No retries: the caller owns its retry budget, and a retried request would
 * be a second billed request the caller never sees.
 */

export type EmbeddingsCallTarget = {
  provider: ResolvedModelProvider;
  /** The exact OpenAI model or Azure deployment name. */
  modelId: string;
  settings: Settings;
};

export type EmbeddingsCallRequest = {
  input: string | readonly string[];
  dimensions?: number;
  encodingFormat?: "float" | "base64";
  signal?: AbortSignal;
};

export type EmbeddingsCallResult = {
  /** The provider's response body, byte for byte. */
  body: Uint8Array<ArrayBuffer>;
  /** Input tokens the provider reported, or null without a usage report. */
  inputTokens: number | null;
  totalTokens: number | null;
};

const PROVIDER_MESSAGE_MAX_LENGTH = 512;

/** The provider refused or failed the request; `status` is its HTTP status (502 for a malformed answer). */
export class EmbeddingsProviderError extends Error {
  constructor(
    readonly status: number,
    message: string,
    /** The provider's `retry-after-ms` and `retry-after` headers, passed on to the caller. */
    readonly retryAfter: { retryAfterMs: string | null; retryAfter: string | null } = {
      retryAfterMs: null,
      retryAfter: null,
    },
  ) {
    super(message);
    this.name = "EmbeddingsProviderError";
  }
}

export async function runEmbeddingsCall(
  target: EmbeddingsCallTarget,
  request: EmbeddingsCallRequest,
  options: { fetch?: typeof fetch } = {},
): Promise<EmbeddingsCallResult> {
  const { provider, modelId, settings } = target;
  if (!provider.baseUrl) throw new Error(`Provider ${provider.id} has no base URL`);
  const send = organizationDirectProviderFetch(
    provider,
    settings,
    options.fetch ?? withModelProviderConnections(globalThis.fetch),
  );
  const url = new URL(`${provider.baseUrl.replace(/\/+$/u, "")}/embeddings`);
  for (const [name, value] of Object.entries(provider.defaultQuery ?? {}))
    url.searchParams.set(name, value);
  const body = JSON.stringify({
    model: modelId,
    input: request.input,
    ...(request.dimensions !== undefined ? { dimensions: request.dimensions } : {}),
    ...(request.encodingFormat !== undefined ? { encoding_format: request.encodingFormat } : {}),
  });
  const init: RequestInit = {
    method: "POST",
    redirect: "error",
    headers: { ...provider.defaultHeaders, "content-type": "application/json" },
    body,
    ...(request.signal ? { signal: request.signal } : {}),
  };
  // EU-only inference: the same route check every model request passes.
  const checked =
    (await assertInferenceResidencyForRequest(
      provider.id,
      url.toString(),
      init,
      inferenceResidencyRequirement(settings),
    )) ?? init;
  const response = await send(url.toString(), checked);
  if (!response.ok) {
    const text = await response.text().catch(() => "");
    throw new EmbeddingsProviderError(response.status, providerMessage(text), {
      retryAfterMs: response.headers.get("retry-after-ms"),
      retryAfter: response.headers.get("retry-after"),
    });
  }
  const bytes = new Uint8Array(await response.arrayBuffer());
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    throw new EmbeddingsProviderError(
      502,
      "The embeddings provider returned an unreadable answer.",
    );
  }
  const expected = typeof request.input === "string" ? 1 : request.input.length;
  const data = (parsed as { data?: unknown } | null)?.data;
  if (
    !Array.isArray(data) ||
    data.length !== expected ||
    !data.every((entry) => {
      const embedding = (entry as { embedding?: unknown } | null)?.embedding;
      return Array.isArray(embedding) || typeof embedding === "string";
    })
  )
    throw new EmbeddingsProviderError(
      502,
      "The embeddings provider's answer did not contain one embedding per input.",
    );
  const usage = (parsed as { usage?: Record<string, unknown> }).usage;
  return {
    body: bytes,
    inputTokens: tokenCount(usage?.prompt_tokens),
    totalTokens: tokenCount(usage?.total_tokens),
  };
}

function tokenCount(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

/** The provider's own error message (never its whole body), bounded. */
function providerMessage(text: string): string {
  let message = "";
  try {
    const error = (JSON.parse(text) as { error?: { message?: unknown } } | null)?.error;
    if (typeof error?.message === "string") message = error.message.trim();
  } catch {
    // Not JSON: no message to pass on.
  }
  return message.length > PROVIDER_MESSAGE_MAX_LENGTH
    ? `${message.slice(0, PROVIDER_MESSAGE_MAX_LENGTH)}…`
    : message;
}
