import type { ResolvedModelProvider } from "@opengeni/config";
import { ANTIGRAVITY_BASE_URL } from "@opengeni/antigravity-subscription/constants";

import { readErrorDetail } from "./anthropic-messages/errors";
import { isContextOverflowText, providerErrorFields } from "./model-provider-failure";
import {
  GATEWAY_REQUEST_BODY_NORMALIZED_HEADER,
  normalizeVercelGatewayRequestBody,
  type GatewayRequestPolicyLookup,
} from "./model-provider-request-policy";

/** Bound on reading a refusal's body, which must not delay the refusal itself. */
const GATEWAY_ERROR_DETAIL_TIMEOUT_MS = 5_000;

/**
 * Compatibility fallback for callers that did not apply the object-stage
 * request policy. Inject the reviewed route from the serialized body and
 * replace any caller gateway options. Only the ordered, reviewed endpoint
 * providers are allowed; no model fallback list is sent. Unknown models/body
 * shapes fail before I/O.
 */
export function vercelGatewayRoutingFetch(
  kind: Extract<
    ResolvedModelProvider["kind"],
    "vercel-gateway-managed" | "vercel-gateway-workspace" | "vercel-gateway-organization"
  >,
  inner: typeof fetch,
  configuredPolicies?: GatewayRequestPolicyLookup,
): typeof fetch {
  return (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    if (!isModelCallFetch(input)) {
      return await inner(input, init);
    }
    const headers = new Headers(init?.headers);
    const bodyAlreadyNormalized = headers.get(GATEWAY_REQUEST_BODY_NORMALIZED_HEADER) === "1";
    headers.delete(GATEWAY_REQUEST_BODY_NORMALIZED_HEADER);
    let nextInit: RequestInit = { ...init, headers };
    if (!bodyAlreadyNormalized) {
      if (typeof init?.body !== "string") {
        throw new Error("Model request could not be prepared");
      }
      try {
        const parsed = JSON.parse(init.body) as unknown;
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          throw new Error("invalid body");
        }
        const body = parsed as Record<string, unknown>;
        normalizeVercelGatewayRequestBody(body, configuredPolicies);
        nextInit = { ...nextInit, body: JSON.stringify(body) };
      } catch (error) {
        if (error instanceof Error && error.message.includes("approved catalogue")) throw error;
        throw new Error("Model request could not be prepared", { cause: error });
      }
    }
    const response = await inner(input, nextInit);
    if (response.ok) {
      return response;
    }
    // The public error below replaces the upstream response, whose text stays
    // private. Only two facts recovery depends on pass through: that the
    // request no longer fits the context window, and when to retry.
    let contextExceeded = false;
    if (response.status === 400 || response.status === 413) {
      const detail = await readErrorDetail(
        response.body,
        GATEWAY_ERROR_DETAIL_TIMEOUT_MS,
        init?.signal ?? undefined,
      );
      contextExceeded = errorBodyFields(detail).some(isContextOverflowText);
    } else {
      // Cancel the unread body now so buffered bytes and the connection are
      // not retained until GC.
      await response.body?.cancel().catch(() => undefined);
    }
    const retryAfter = response.headers.get("retry-after");
    const authenticationFailure = response.status === 401 || response.status === 403;
    const message =
      kind === "vercel-gateway-organization" && authenticationFailure
        ? "The organization Gateway connection needs attention. Ask an organization admin to reconnect it in Organization settings."
        : kind === "vercel-gateway-workspace" && authenticationFailure
          ? "Your Gateway connection needs attention. Reconnect it in workspace Settings."
          : "The selected model is temporarily unavailable.";
    return new Response(
      JSON.stringify({
        error: {
          type: "model_unavailable",
          ...(contextExceeded ? { code: "context_length_exceeded" } : {}),
          message,
        },
      }),
      {
        status: response.status,
        statusText: response.statusText,
        headers: {
          "content-type": "application/json",
          ...(retryAfter ? { "retry-after": retryAfter } : {}),
        },
      },
    );
  }) as typeof fetch;
}

/** The code, type and message of a provider's JSON error body, or its raw text. */
function errorBodyFields(detail: string): string[] {
  try {
    return providerErrorFields(JSON.parse(detail));
  } catch {
    return [detail];
  }
}

export function isModelCallFetch(input: Parameters<typeof fetch>[0]): boolean {
  const rawUrl =
    typeof input === "string"
      ? input
      : input instanceof URL
        ? input.toString()
        : (input as { url?: unknown }).url;
  if (typeof rawUrl !== "string" || rawUrl.length === 0) {
    return false;
  }
  try {
    const { origin, pathname } = new URL(rawUrl, "http://opengeni.local");
    return (
      (origin === ANTIGRAVITY_BASE_URL &&
        (pathname === "/v1internal:generateContent" ||
          pathname === "/v1internal:streamGenerateContent")) ||
      pathname.endsWith("/messages") ||
      pathname.endsWith("/responses") ||
      pathname.endsWith("/chat/completions") ||
      pathname.endsWith("/codex/responses")
    );
  } catch {
    return /\/(?:codex\/)?responses(?:\?|$)|\/chat\/completions(?:\?|$)/.test(rawUrl);
  }
}
