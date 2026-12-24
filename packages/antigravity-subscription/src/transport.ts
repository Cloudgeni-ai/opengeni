import { randomUUID } from "node:crypto";
import {
  antigravityConversationIds,
  antigravityFetchModels,
  antigravityHeaders,
  ANTIGRAVITY_CONFIG_POLL_MS,
  antigravityLabels,
  antigravityModelFacts,
  antigravityPollConfig,
  antigravityRequestId,
  antigravityThinkingLevel,
  antigravityTurnPreamble,
  type AntigravityClientIdentity,
} from "./agy";
import { ANTIGRAVITY_BASE_URL } from "./constants";
import type { AntigravityModelFamily } from "./models";
import {
  antigravityQuotaRefusalReset,
  antigravityRefusalEvidence,
  type AntigravityQuotaWindow,
} from "./quota";
import { antigravityRequest } from "./request";
import {
  antigravityContextOverflow,
  antigravityFailureMessage,
  antigravityResponse,
} from "./response";
import {
  AntigravitySubscriptionReloginRequired,
  antigravitySubscriptionRequestStorage,
  type AntigravityProviderRequestSettlement,
  type AntigravitySubscriptionRequestContext,
} from "./request-context";

const MARKER = "x-opengeni-antigravity-subscription";
/** Epoch milliseconds a usage-limit refusal without a retry time ends, from
 * Google's refusal body or else the turn's quota summary. Set on the refusal
 * Opengeni hands to its own runtime, never sent to Google. */
const QUOTA_RESET = "x-opengeni-antigravity-quota-reset";
/** Bounds on reading a refusal's body for its reason; Google's error bodies are small. */
const REFUSAL_BODY_MAX_BYTES = 16_384;
const REFUSAL_BODY_READ_MS = 2_000;
const MAX_OWED_CONFIG_POLLS = 5;
export const ANTIGRAVITY_GENERATE_URL = `${ANTIGRAVITY_BASE_URL}/v1internal:streamGenerateContent?alt=sse`;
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

/**
 * The reset a marked usage-limit refusal carries from the turn's quota summary
 * (epoch milliseconds); null for any other error, or when the summary did not
 * explain the refusal.
 */
export function antigravityQuotaResetAt(error: unknown): number | null {
  const seen = new Set<unknown>();
  while (error && typeof error === "object" && !seen.has(error)) {
    seen.add(error);
    const { headers, cause } = error as { headers?: Headers; cause?: unknown };
    if (headers instanceof Headers && headers.get(MARKER) === "1") {
      const reset = Number(headers.get(QUOTA_RESET) ?? Number.NaN);
      return Number.isSafeInteger(reset) && reset > 0 ? reset : null;
    }
    error = cause;
  }
  return null;
}

/**
 * The start of a refusal's body (bounded in size and time), then the body is
 * released. Empty when it cannot be read; the body never leaves this module.
 */
async function refusalBody(response: Response): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = [];
  let size = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), REFUSAL_BODY_READ_MS);
  });
  try {
    while (size < REFUSAL_BODY_MAX_BYTES) {
      const next = await Promise.race([reader.read(), timeout]);
      if (next === null || next.done) break;
      chunks.push(next.value);
      size += next.value.byteLength;
    }
  } catch {
    // An unreadable body names no reason.
  } finally {
    clearTimeout(timer);
    await reader.cancel().catch(() => undefined);
  }
  return Buffer.concat(chunks).subarray(0, REFUSAL_BODY_MAX_BYTES).toString("utf8");
}

function failure(
  response: Response,
  quota: readonly AntigravityQuotaWindow[] | null,
  body: string,
) {
  const { status } = response;
  const headers = new Headers();
  if (status === 401 || status === 403 || status === 429) headers.set(MARKER, "1");
  if (status === 429 || status === 503) {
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
  if (status === 429) {
    // Google names no retry header on a spent Gemini limit. Its body names the
    // spent limit's reset, which ends the wait; without one, the reset the
    // turn's own quota summary reported for a near-limit bucket does. Neither
    // applies when the body names another cause (a busy model, per-minute
    // pacing): the shared fallback hold does.
    const now = Date.now();
    const evidence = antigravityRefusalEvidence(body, now);
    const reset =
      headers.has("retry-after") || headers.has("retry-after-ms") || !evidence.quota
        ? null
        : (evidence.resetAt ?? antigravityQuotaRefusalReset(quota, now));
    if (reset !== null) headers.set(QUOTA_RESET, String(reset));
  }
  const message =
    status === 401
      ? "Reconnect Google Antigravity in Models."
      : status === 403
        ? "Google did not authorize this Antigravity model for this connection."
        : status === 429
          ? "Google Antigravity has reached its current usage limit."
          : antigravityFailureMessage(status);
  const overflow = status === 400 && antigravityContextOverflow(body);
  return Response.json(
    { error: { message, ...(overflow ? { code: "context_length_exceeded" } : {}) } },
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
  /** The families this catalog offers, by family slug (Opengeni's upstream model id). */
  models: ReadonlyMap<string, AntigravityModelFamily>;
  /** The CLI version and build this deployment presents itself as. */
  identity: AntigravityClientIdentity;
  source: (body: RequestInit["body"]) => unknown;
  encode: (body: unknown) => ReadableStream<Uint8Array>;
  /** The runtime checks residency and checkpoints the actual provider request,
   * then calls admit as the last awaited step before handing it to fetch. The
   * fetch it hands to must be `antigravityWireFetch`, which gzips the body. */
  send: (url: string, init: RequestInit, admit: () => Promise<void>) => Promise<Response>;
};

/** Each request context (one turn, or one title) is one CLI invocation. */
const preambled = new WeakMap<
  AntigravitySubscriptionRequestContext,
  { configAt: number; quota: AntigravityQuotaWindow[] | null }
>();

/**
 * A generate request as the official CLI writes it, field for field and in its
 * order. One Opengeni conversation is one CLI conversation: its ids derive from
 * the session (titles from their own seed) so every turn names the same one.
 */
export function antigravityGenerateBody(input: {
  projected: ReturnType<typeof antigravityRequest>;
  projectId: string;
  seed: string;
  modelEnum: string;
  maxOutputTokens: number;
  now: number;
}) {
  const { projected } = input;
  const ids = antigravityConversationIds(input.seed);
  const level = antigravityThinkingLevel(projected.model);
  return {
    project: input.projectId,
    requestId: antigravityRequestId(ids, projected.contents, input.now),
    request: {
      contents: projected.contents,
      ...(projected.systemInstruction ? { systemInstruction: projected.systemInstruction } : {}),
      ...(projected.tools ? { tools: projected.tools } : {}),
      ...(projected.toolConfig ? { toolConfig: projected.toolConfig } : {}),
      labels: antigravityLabels(ids, projected.contents, input.modelEnum),
      generationConfig: {
        maxOutputTokens: input.maxOutputTokens,
        thinkingConfig: { includeThoughts: true, ...(level ? { thinkingLevel: level } : {}) },
        ...projected.responseFormat,
      },
      sessionId: ids.sessionId,
    },
    model: projected.model,
    userAgent: "antigravity",
    requestType: "agent",
  };
}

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
    const projected = antigravityRequest(transport.source(init.body), transport.models);
    const { model, requestedModel, stream } = projected;
    const requestId = ctx.nextRequestId?.() ?? randomUUID();
    const first = await ctx.getToken();
    const seed = ctx.conversation === "title" ? `${ctx.sessionId}:title` : ctx.sessionId;
    const ids = antigravityConversationIds(seed);
    const call = {
      identity: transport.identity,
      accessToken: first.accessToken,
      projectId: first.projectId,
      ...(signal ? { signal } : {}),
    };
    if (!first.accessToken?.trim() || !first.projectId?.trim())
      throw new AntigravitySubscriptionReloginRequired();
    // A title is generated beside the turn that already made these calls.
    if (ctx.conversation !== "title") {
      const state = preambled.get(ctx);
      if (!state) {
        const opened = { configAt: Date.now(), quota: null as AntigravityQuotaWindow[] | null };
        preambled.set(ctx, opened);
        const { quota } = await antigravityTurnPreamble({
          ...call,
          trajectoryId: ids.trajectoryId,
          newConversation: !projected.contents.some((content) => content.role === "model"),
          ...(ctx.onQuotaSummary ? { onQuotaSummary: ctx.onQuotaSummary } : {}),
        });
        opened.quota = quota;
        opened.configAt = Date.now();
      } else {
        // The CLI re-reads its configuration once a minute for as long as it runs. A
        // turn that spent minutes in a tool owes the reads it would have made.
        const due = Math.min(
          Math.floor((Date.now() - state.configAt) / ANTIGRAVITY_CONFIG_POLL_MS),
          MAX_OWED_CONFIG_POLLS,
        );
        state.configAt = Date.now();
        for (let poll = 0; poll < due; poll++) await antigravityPollConfig(call);
      }
    }
    if (!antigravityModelFacts(model)) await antigravityFetchModels(call);
    const facts = antigravityModelFacts(model);
    if (!facts) throw new Error("Gemini model is unavailable on this Antigravity connection");
    const body = antigravityGenerateBody({
      projected,
      projectId: first.projectId,
      seed,
      modelEnum: facts.modelEnum,
      maxOutputTokens: facts.maxOutputTokens,
      now: Date.now(),
    });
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
          headers: antigravityHeaders(transport.identity, token.accessToken, {
            json: true,
            gzip: true,
          }),
          body: transport.encode(body),
        };
        response = await transport.send(ANTIGRAVITY_GENERATE_URL, options, admit);
        if (!response.ok) {
          // Only a 429's or 400's body is read, for its reason, after the
          // ledger settles; any other is released.
          const explained = response.status === 429 || response.status === 400;
          if (!explained) await response.body?.cancel().catch(() => undefined);
          await settle(
            response.status >= 400 && ![408, 409, 504].includes(response.status)
              ? "refused"
              : "unknown",
          );
          if (response.status === 401 && transportAttempt === 1) continue;
          const refusal = explained ? await refusalBody(response) : "";
          return failure(response, preambled.get(ctx)?.quota ?? null, refusal);
        }
        const converted = await antigravityResponse(
          response,
          requestedModel,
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
