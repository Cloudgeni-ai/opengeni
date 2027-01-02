/**
 * A personal Cursor account's requests. Cursor's own software runs the model
 * on the local engine service; each request carries the key of the exact
 * account the turn leased, so the service stores no account.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";

type RequestIdentity = { requestId: string; transportAttempt: number };
type Settlement = RequestIdentity & { outcome: "response_received" | "refused" | "unknown" };

/** Only the owning attempt can authorize a physical request. */
export type CursorSubscriptionRequestContext = {
  getToken: () => Promise<{ apiKey: string }>;
  nextRequestId?: () => string;
  beforeProviderDispatch: (request: RequestIdentity) => Promise<void> | void;
  onProviderRequestSettled: (request: Settlement) => Promise<void> | void;
};

export const cursorSubscriptionRequestStorage =
  new AsyncLocalStorage<CursorSubscriptionRequestContext>();

export class CursorSubscriptionReloginRequired extends Error {
  override name = "CursorSubscriptionReloginRequired";
  constructor(message = "Sign in to your Cursor account again in Models.") {
    super(message);
  }
}

export const CURSOR_STREAM_INTERRUPTED_CODE = "cursor_stream_interrupted";

/** What the account itself refused: a used-up plan, too many requests, or an ended sign-in. */
export type CursorAccountRefusal = "limit" | "busy" | "sign_in";
const REFUSALS: Record<CursorAccountRefusal, { status: number; message: string }> = {
  limit: { status: 429, message: "This Cursor account has reached its usage limit." },
  busy: { status: 429, message: "Cursor is limiting how often this account can be used." },
  sign_in: { status: 401, message: new CursorSubscriptionReloginRequired().message },
};
const MARKER = "x-opengeni-cursor-refusal";
const TOO_LONG_CODE = "context_length_exceeded";

/** The account refusal this transport marked, or null for any other error. */
export function cursorAccountRefusal(error: unknown): CursorAccountRefusal | null {
  const seen = new Set<unknown>();
  while (error && typeof error === "object" && !seen.has(error)) {
    seen.add(error);
    if (error instanceof CursorSubscriptionReloginRequired) return "sign_in";
    const { headers, cause } = error as { headers?: unknown; cause?: unknown };
    const marked = headers instanceof Headers ? headers.get(MARKER) : null;
    if (marked && Object.hasOwn(REFUSALS, marked)) return marked as CursorAccountRefusal;
    error = cause;
  }
  return null;
}

/** The service's own refusal. Its text stays private; only a known reason passes. */
async function refusal(response: Response): Promise<Response> {
  let code: unknown;
  if (response.status === 400 || response.status === 401 || response.status === 429) {
    const body = (await response.json().catch(() => null)) as {
      error?: { code?: unknown };
    } | null;
    code = body?.error?.code;
  } else await response.body?.cancel().catch(() => undefined);
  // Not the account's fault: the host shortens the conversation and asks again.
  if (response.status === 400 && code === TOO_LONG_CODE)
    return Response.json(
      { error: { message: "This chat is longer than the model's context window.", code } },
      { status: 400 },
    );
  const known =
    typeof code === "string" && Object.hasOwn(REFUSALS, code)
      ? (code as CursorAccountRefusal)
      : undefined;
  // Without a reason the service itself refused, which says nothing about the account.
  if (!known || REFUSALS[known].status !== response.status)
    return Response.json(
      { error: { message: "Cursor could not complete this request." } },
      { status: response.status === 400 || response.status === 422 ? response.status : 502 },
    );
  const headers = new Headers({ [MARKER]: known });
  const wait = response.headers.get("retry-after");
  if (wait && /^\d+$/u.test(wait)) headers.set("retry-after", wait);
  return Response.json(
    { error: { message: REFUSALS[known].message } },
    { ...REFUSALS[known], headers },
  );
}

function settledStream(
  response: Response,
  settle: (outcome: Settlement["outcome"]) => Promise<void>,
  signal: AbortSignal | null | undefined,
) {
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
          if (signal?.aborted) throw error;
          throw Object.assign(new Error("Cursor's answer was cut off.", { cause: error }), {
            code: CURSOR_STREAM_INTERRUPTED_CODE,
          });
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

export function cursorSubscriptionFetch(transport: {
  /** Identifies Opengeni to the service; never an account's own key. */
  serviceKey: string;
  /** Checks and records the request, then calls admit as its last awaited step. */
  send: (
    input: Parameters<typeof fetch>[0],
    init: RequestInit,
    admit: () => Promise<void>,
  ) => Promise<Response>;
}): typeof fetch {
  return (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const ctx = cursorSubscriptionRequestStorage.getStore();
    if (!ctx) throw new CursorSubscriptionReloginRequired();
    const signal = init?.signal;
    signal?.throwIfAborted();
    const identity = { requestId: ctx.nextRequestId?.() ?? randomUUID(), transportAttempt: 1 };
    const { apiKey } = await ctx.getToken();
    if (!apiKey.trim()) throw new CursorSubscriptionReloginRequired();
    let admitted = false;
    let settlement: Promise<void> | undefined;
    const settle = (outcome: Settlement["outcome"]): Promise<void> => {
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
    const headers = new Headers(init?.headers);
    headers.set("authorization", `Bearer ${transport.serviceKey}`);
    headers.set("x-cursor-key", apiKey);
    try {
      const response = await transport.send(input, { ...init, redirect: "error", headers }, admit);
      if (!response.ok) {
        // A conflict or a fault can follow work Cursor already did.
        const refused = response.status >= 400 && response.status < 500 && response.status !== 422;
        await settle(refused ? "refused" : "unknown");
        return await refusal(response);
      }
      if (response.body && response.headers.get("content-type")?.startsWith("text/event-stream"))
        return settledStream(response, settle, signal);
      const body = await response.arrayBuffer();
      await settle("response_received");
      return new Response(body, { headers: response.headers });
    } catch (error) {
      await settle("unknown");
      throw error;
    }
  }) as typeof fetch;
}
