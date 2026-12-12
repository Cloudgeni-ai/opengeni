import { randomUUID } from "node:crypto";
import { ANTIGRAVITY_BASE_URL } from "./constants";
import { antigravityRequest } from "./request";
import { antigravityResponse } from "./response";
import {
  AntigravitySubscriptionReloginRequired,
  antigravitySubscriptionRequestStorage,
  type AntigravityProviderRequestSettlement,
} from "./request-context";

const MARKER = "x-opengeni-antigravity-subscription";
type Outcome = AntigravityProviderRequestSettlement["outcome"];

export function isAntigravitySubscriptionTransportError(error: unknown): boolean {
  const seen = new Set<unknown>();
  while (error && typeof error === "object" && !seen.has(error)) {
    seen.add(error);
    if (error instanceof AntigravitySubscriptionReloginRequired) return true;
    const { headers, cause } = error as { headers?: Headers; cause?: unknown };
    if (headers instanceof Headers && headers.get(MARKER) === "1") return true;
    error = cause;
  }
  return false;
}

function failure(response: Response) {
  const { status } = response;
  const headers = new Headers();
  if (status === 401 || status === 403 || status === 429) headers.set(MARKER, "1");
  if (status === 429) {
    for (const key of ["retry-after", "retry-after-ms"]) {
      const delay = response.headers.get(key);
      if (
        delay &&
        (/^\d+(?:\.\d+)?$/u.test(delay) ||
          (key === "retry-after" && new Date(delay).toUTCString() === delay))
      )
        headers.set(key, delay);
    }
  }
  const message =
    status === 401
      ? "Reconnect Google Antigravity in Models."
      : status === 403
        ? "Google did not authorize this Antigravity model for this connection."
        : status === 429
          ? "Google Antigravity has reached its current usage limit."
          : `Google Antigravity could not complete this request (HTTP ${status}).`;
  return Response.json(
    { error: { message } },
    { status: status >= 400 && status <= 599 ? status : 502, headers },
  );
}

function settledStream(response: Response, settle: (outcome: Outcome) => Promise<void>) {
  const reader = response.body!.getReader();
  return new Response(
    new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          const next = await reader.read();
          if (next.done) {
            await settle("response_received");
            controller.close();
          } else controller.enqueue(next.value);
        } catch (error) {
          await settle("unknown");
          throw error;
        }
      },
      async cancel(reason) {
        const settlement = settle("unknown");
        await reader.cancel(reason).catch(() => undefined);
        await settlement;
      },
    }),
    { headers: response.headers },
  );
}

type Transport = {
  models: ReadonlySet<string>;
  source: (body: RequestInit["body"]) => unknown;
  encode: (body: unknown) => ReadableStream<Uint8Array>;
  /** The runtime checks residency and checkpoints the actual provider request,
   * then calls admit as the last awaited step before handing it to fetch. */
  send: (url: string, init: RequestInit, admit: () => Promise<void>) => Promise<Response>;
};

/** Operates on an application OAuth grant, never a CLI login or an API key. */
export function antigravitySubscriptionFetch(transport: Transport): typeof fetch {
  return (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const ctx = antigravitySubscriptionRequestStorage.getStore();
    if (!ctx) throw new AntigravitySubscriptionReloginRequired();
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (
      url.origin !== ANTIGRAVITY_BASE_URL ||
      url.pathname !== "/chat/completions" ||
      init?.method !== "POST"
    )
      throw new Error("Unexpected Antigravity route");
    const signal = init.signal;
    signal?.throwIfAborted();
    const { model, request, stream } = antigravityRequest(
      transport.source(init.body),
      transport.models,
      ctx.sessionId,
    );
    const endpoint = `${ANTIGRAVITY_BASE_URL}/v1internal:${stream ? "streamGenerateContent?alt=sse" : "generateContent"}`;
    const requestId = ctx.nextRequestId?.() ?? randomUUID();
    const first = await ctx.getToken();
    for (const transportAttempt of [1, 2]) {
      signal?.throwIfAborted();
      const token = transportAttempt === 1 ? first : await ctx.refresh();
      if (
        !token.accessToken?.trim() ||
        !token.projectId?.trim() ||
        token.projectId !== first.projectId
      )
        throw new AntigravitySubscriptionReloginRequired();
      const identity = { requestId, transportAttempt };
      let admitted = false;
      let settlement: Promise<void> | undefined;
      const settle = (outcome: Outcome): Promise<void> => {
        if (!admitted) return Promise.resolve();
        return (settlement ??= Promise.resolve().then(() =>
          ctx.onProviderRequestSettled({ ...identity, outcome }),
        ));
      };
      const admit = async () => {
        signal?.throwIfAborted();
        await ctx.beforeProviderDispatch(identity);
        admitted = true;
        if (signal?.aborted) {
          await settle("refused");
          signal.throwIfAborted();
        }
      };
      let response: Response | undefined;
      try {
        const options = {
          method: "POST",
          redirect: "error" as const,
          duplex: "half",
          ...(signal ? { signal } : {}),
          headers: {
            "content-type": "application/json",
            accept: stream ? "text/event-stream" : "application/json",
            authorization: `Bearer ${token.accessToken}`,
          },
          body: transport.encode({
            model,
            project: token.projectId,
            user_prompt_id: requestId,
            request,
          }),
        };
        response = await transport.send(endpoint, options, admit);
        if (!response.ok) {
          await response.body?.cancel().catch(() => undefined);
          await settle(
            response.status >= 400 && ![408, 409, 504].includes(response.status)
              ? "refused"
              : "unknown",
          );
          if (response.status === 401 && transportAttempt === 1) continue;
          return failure(response);
        }
        const converted = await antigravityResponse(
          response,
          model,
          requestId,
          stream,
          ctx.onFinalContextUsage,
        );
        if (stream) return settledStream(converted, settle);
        await settle("response_received");
        return converted;
      } catch (error) {
        await response?.body?.cancel().catch(() => undefined);
        await settle("unknown");
        throw error;
      }
    }
    throw new AntigravitySubscriptionReloginRequired();
  }) as typeof fetch;
}
