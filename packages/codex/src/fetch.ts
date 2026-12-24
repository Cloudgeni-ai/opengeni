// codexSubscriptionFetch — the transport installed on the OpenAI client for the
// "codex-subscription" provider. Mirrors the runtime's computerCallNormalizingFetch
// pattern: wraps a base fetch and returns a (input, init) => Promise<Response>.
//
// It reads the per-request Codex context from AsyncLocalStorage at CALL time, so a
// single process-cached client serves every workspace with the correct token. It:
//   - rewrites /responses -> /codex/responses
//   - injects the subscription auth headers (omits OpenAI-Beta on SSE; spec §1.2)
//   - normalizes the request body (spec §0 verdict)
//   - retries once on 401 after a forced token refresh (spec §1.9)
// Stream parsing is delegated to the SDK (SSE passthrough; spec §0(d)).
import {
  MODEL_SOCKET_FAILURE_HEADER,
  isModelSocketTransportError,
  markModelSocketFailure,
} from "@opengeni/network/responses-websocket";
import { randomUUID } from "node:crypto";
import { CODEX_ORIGINATOR } from "./constants";
import {
  type FetchLike,
  fetchBeforeHeaders,
  observedResponse,
  timeoutErrorResponse,
} from "./fetch/before-headers";
import { bufferCodexErrorResponse } from "./fetch/error-response";
import {
  type RequestAudit,
  type SemanticTerminalState,
  emitRequestEvent,
  markSemanticTerminal,
  providerRequestId,
  requestFailureCause,
  semanticCompletionEvidence,
  settleProviderRequest,
} from "./fetch/request-audit";
import { CodexStreamingTerminalError } from "./fetch/sse-failure";
import { sseToJsonResponse } from "./fetch/sse-response";
import { validateCodexStream } from "./fetch/stream-validation";
import {
  CODEX_REQUEST_BODY_NORMALIZED_HEADER,
  CODEX_REQUEST_CALLER_STREAM_HEADER,
  CODEX_REQUEST_ID_HEADER,
  CODEX_REQUEST_MODEL_HEADER,
  REPLAYABLE_REQUEST_BODY_FACTORY,
  type ReplayableRequestInit,
} from "./fetch/transport-headers";
import { parseCodexReportedUsage, parseCodexUsageHeaders } from "./fetch/usage-headers";
import { normalizeCodexRequestBody } from "./normalize";
import { opaqueProviderArtifactFingerprints } from "./opaque-artifact";
import {
  CODEX_TURN_STATE_HEADER,
  type CodexRequestContext,
  type CodexRequestPreparationPhase,
  type CodexTokenSnapshot,
  codexRequestStorage,
} from "./request-context";
import {
  CodexResponseTimeoutError,
  classifyCodexResponseTimeoutError,
  isPreHeadersTimeoutError,
  resolveCodexResponseTimeoutPolicy,
} from "./response-timeout";
import {
  CODEX_TRANSPORT_HEADER,
  type CodexResponsesTransport,
  parseCodexRequestTransport,
} from "./responses-websocket";

export type { FetchLike } from "./fetch/before-headers";
export * from "./fetch/encrypted-artifact-rejection";
export { type CodexSseFailureProjection, CodexStreamingTerminalError } from "./fetch/sse-failure";
export {
  CODEX_TRANSPORT_ERROR_HEADER,
  CODEX_REQUEST_BODY_NORMALIZED_HEADER,
  CODEX_REQUEST_MODEL_HEADER,
  CODEX_REQUEST_ID_HEADER,
  CODEX_REQUEST_CALLER_STREAM_HEADER,
  isCodexTransportError,
} from "./fetch/transport-headers";
export * from "./fetch/usage-headers";
export * from "./fetch/usage-limit";

function emitRequestPreparationDiagnostic(
  ctx: CodexRequestContext,
  phase: CodexRequestPreparationPhase,
): void {
  try {
    ctx.onRequestPreparationDiagnostic?.(phase);
  } catch {
    // Diagnostic observers are non-blocking and cannot affect transport.
  }
}

/** Rewrites the SDK's /responses URL to the backend's /codex/responses. */
function codexResponsesUrl(rawUrl: string): string {
  // Idempotent: the negative lookbehind skips URLs whose base already includes
  // /codex (avoids /codex/codex/responses).
  return rawUrl.replace(/(?<!\/codex)\/responses(\b|$)/, "/codex/responses$1");
}

/**
 * The headers that identify a Codex request's account, client and
 * conversation. Every request carries them, and the Responses WebSocket
 * handshake is opened with them.
 */
function setCodexIdentityHeaders(
  headers: Headers,
  ctx: CodexRequestContext,
  auth: CodexTokenSnapshot,
): void {
  headers.set("Authorization", `Bearer ${auth.accessToken}`);
  if (auth.chatgptAccountId) {
    headers.set("ChatGPT-Account-ID", auth.chatgptAccountId);
  }
  headers.set("originator", CODEX_ORIGINATOR);
  headers.set("User-Agent", `${CODEX_ORIGINATOR}/${ctx.clientVersion}`);
  headers.set("version", ctx.clientVersion);
  const affinityKey = ctx.cacheAffinityKey ?? ctx.sessionId;
  if (affinityKey) {
    // Cache affinity is not conversation identity. Keep the body's session
    // key and the transport's conversation-scoped continuation unchanged.
    headers.set("session_id", affinityKey);
  }
  if (auth.isFedramp) {
    headers.set("X-OpenAI-Fedramp", "true");
  }
  // Codex CLI advertises betas via x-codex-beta-features (not OpenAI-Beta).
  if (ctx.betaFeatures && ctx.betaFeatures.length > 0) {
    headers.set("x-codex-beta-features", ctx.betaFeatures.join(","));
  }
  // Turn analytics / request_kind live in x-codex-turn-metadata — body
  // metadata is stripped by normalizeCodexRequestBody and rejected upstream.
  if (ctx.turnMetadata && Object.keys(ctx.turnMetadata).length > 0) {
    headers.set("x-codex-turn-metadata", JSON.stringify(ctx.turnMetadata));
  }
  const turnState = ctx.turnState?.current;
  if (turnState && turnState.accountId === (auth.chatgptAccountId ?? null)) {
    headers.set(CODEX_TURN_STATE_HEADER, turnState.token);
  }
}

/**
 * Keeps the turn's sticky-routing token from its first successful response.
 * A response to a request that sent one does not return another. A token
 * from another account is replaced, so a credential change gets fresh routing.
 */
function captureCodexTurnState(
  ctx: CodexRequestContext,
  auth: CodexTokenSnapshot,
  response: Response,
): void {
  const turnState = ctx.turnState;
  if (!turnState || !response.ok) return;
  const accountId = auth.chatgptAccountId ?? null;
  if (turnState.current?.accountId === accountId) return;
  const token = response.headers.get(CODEX_TURN_STATE_HEADER);
  if (token) turnState.current = { token, accountId };
}

/**
 * Opens the current Codex conversation's Responses WebSocket ahead of its first
 * model request, so the handshake overlaps the rest of turn preparation rather
 * than delaying the first response. Call inside the turn's Codex request
 * context with the transport and base URL the model client uses. It sends no
 * model request and never throws; a transport without WebSockets ignores it,
 * and the first request still resolves and checks its own credential.
 */
export async function warmCodexResponsesConnection(
  transport: FetchLike,
  baseUrl: string,
): Promise<void> {
  const ctx = codexRequestStorage.getStore();
  const warm = (transport as Partial<CodexResponsesTransport>).warm;
  if (!ctx || typeof warm !== "function") return;
  try {
    const auth = await ctx.getToken();
    const headers = new Headers();
    setCodexIdentityHeaders(headers, ctx, auth);
    warm(codexResponsesUrl(`${baseUrl.replace(/\/+$/, "")}/responses`), headers);
  } catch {
    // Only an optimization: the first request opens its own connection.
  }
}

export function codexSubscriptionFetch(base: FetchLike = globalThis.fetch): FetchLike {
  return async (input, init) => {
    const ctx = codexRequestStorage.getStore();
    if (!ctx) {
      return base(input, init); // not a codex turn — passthrough, untouched
    }
    emitRequestPreparationDiagnostic(ctx, "transport_entry");

    const rawUrl =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const rewritten = codexResponsesUrl(rawUrl);

    const policy = resolveCodexResponseTimeoutPolicy(ctx.responseTimeoutPolicy);
    const handedRequestId = new Headers(init?.headers).get(CODEX_REQUEST_ID_HEADER);
    const requestId = handedRequestId ?? ctx.nextRequestId?.() ?? randomUUID();
    const logicalStartedAt = Date.now();
    let transportAttempt = 0;

    const attempt = async (
      auth: CodexTokenSnapshot,
      authenticationAttempt: number,
    ): Promise<Response> => {
      const headers = new Headers(init?.headers);
      const bodyAlreadyNormalized = headers.get(CODEX_REQUEST_BODY_NORMALIZED_HEADER) === "1";
      const normalizedModel = headers.get(CODEX_REQUEST_MODEL_HEADER) ?? undefined;
      const normalizedCallerStream = headers.get(CODEX_REQUEST_CALLER_STREAM_HEADER);
      headers.delete(CODEX_REQUEST_BODY_NORMALIZED_HEADER);
      headers.delete(CODEX_REQUEST_MODEL_HEADER);
      headers.delete(CODEX_REQUEST_ID_HEADER);
      headers.delete(CODEX_REQUEST_CALLER_STREAM_HEADER);
      setCodexIdentityHeaders(headers, ctx, auth);
      headers.set("accept", "text/event-stream");
      headers.set("content-type", "application/json");
      headers.delete("OpenAI-Beta"); // omit on SSE (spec §1.2); fallback: "responses=experimental" if backend 400s
      headers.delete("x-api-key");

      // The backend is streaming-only; force stream=true on the wire but remember
      // the caller's intent for legacy/unowned non-streaming consumers. The owned
      // compaction path consumes the same streaming model boundary as normal turns.
      let callerWantsStream = bodyAlreadyNormalized ? normalizedCallerStream !== "0" : true;
      let model: string | undefined = normalizedModel;
      let requestOpaqueArtifacts: string[] = [];
      const replayableBodyFactory = (init as ReplayableRequestInit | undefined)?.[
        REPLAYABLE_REQUEST_BODY_FACTORY
      ];
      const nextInit: RequestInit = {
        ...init,
        headers,
        ...(replayableBodyFactory ? { body: replayableBodyFactory() } : {}),
      };
      if (!bodyAlreadyNormalized && typeof init?.body === "string") {
        try {
          const parsed = JSON.parse(init.body) as Record<string, unknown>;
          callerWantsStream = parsed.stream === true;
          const normalized = normalizeCodexRequestBody(parsed, ctx.resolveModel);
          model = typeof normalized.model === "string" ? normalized.model : undefined;
          nextInit.body = JSON.stringify(normalized);
          requestOpaqueArtifacts = opaqueProviderArtifactFingerprints(normalized.input);
        } catch {
          // This is the final request-policy boundary for the strict Responses
          // endpoint. Never let malformed bytes bypass the reviewed policy.
          throw new Error("Model request could not be prepared");
        }
      } else if (!bodyAlreadyNormalized) {
        throw new Error("Model request could not be prepared");
      }
      if (!bodyAlreadyNormalized) {
        ctx.onRequestOpaqueArtifacts?.({
          requestId,
          fingerprints: requestOpaqueArtifacts,
        });
      }
      headers.set(
        "Idempotency-Key",
        authenticationAttempt === 0 ? requestId : `${requestId}:auth-${authenticationAttempt}`,
      );
      if (process.env.CODEX_DEBUG) {
        console.error("[codex-debug] request dispatched", {
          method: "POST",
          origin: "codex-subscription",
          route: "codex_responses",
          stream: callerWantsStream,
        });
      }
      let res: Response;
      transportAttempt += 1;
      const audit: RequestAudit = {
        ctx,
        requestId,
        transportAttempt,
        nextTransportAttempt: () => ++transportAttempt,
        ...(model ? { model } : {}),
        logicalStartedAt,
        attemptStartedAtMonotonic: performance.now(),
        policy,
        terminalOutcome: null,
        admitted: false,
        settlement: null,
      };
      emitRequestPreparationDiagnostic(ctx, "wire_request_ready");
      await emitRequestEvent(audit, {
        phase: "started",
        responseObserved: false,
      });
      const semanticTerminal: SemanticTerminalState = {
        phase: null,
      };
      let opened: Response | undefined;
      try {
        res = await fetchBeforeHeaders(base, rewritten, nextInit, audit);
        opened = res;
        captureCodexTurnState(ctx, auth, res);
        const upstreamRequestId = providerRequestId(res.headers);
        await emitRequestEvent(audit, {
          phase: "headers",
          responseObserved: true,
          status: res.status,
          ...(upstreamRequestId ? { providerRequestId: upstreamRequestId } : {}),
          // A response the socket transport did not label never passed through it.
          transport: parseCodexRequestTransport(res.headers.get(CODEX_TRANSPORT_HEADER)) ?? {
            kind: "http",
            reason: "unavailable",
          },
        });
        res = await observedResponse(res, audit, nextInit.signal, semanticTerminal);
      } catch (error) {
        if (nextInit.signal?.aborted) {
          await emitRequestEvent(audit, {
            phase: "failed",
            failureCause: requestFailureCause("caller_abort", error, nextInit.signal.reason),
            responseObserved: false,
          }).catch(() => undefined);
          throw error;
        }
        const klass = isPreHeadersTimeoutError(error);
        if (!klass) {
          await emitRequestEvent(audit, {
            phase: "failed",
            failureCause: requestFailureCause("transport_error", error),
            responseObserved: false,
          });
          throw error;
        }
        // An absent response does not prove that the provider never accepted
        // this operation. Until a provider-specific receipt can prove
        // non-acceptance or resume the same operation, never replay it.
        // Audit persistence must not replace the typed transport timeout.
        await emitRequestEvent(audit, {
          phase: "timed_out",
          responseObserved: false,
          timeoutClass: klass,
          willRetry: false,
        }).catch(() => undefined);
        const timeoutError = new CodexResponseTimeoutError(klass, requestId, false);
        if (audit.transport?.kind === "websocket") markModelSocketFailure(timeoutError);
        throw timeoutError;
      }
      // Multi-account P4 (Part A): scrape the usage headers ONCE, before the
      // OK/!res.ok branch, so the same observation also covers the 429
      // hard-cap path (an exhausted serving account stamps its own fresh
      // used_percent with no extra fetch). The latest-cache observer is sync;
      // the optional durable observer is awaited independently of that cache.
      // `if (usage)` makes an absent/malformed header set a safe no-op. We read
      // res.headers only — the SSE body is never touched here.
      const reported = parseCodexReportedUsage(res.headers);
      if (reported) ctx.onReportedUsage?.(reported);
      const usage = parseCodexUsageHeaders(res.headers);
      if (usage) {
        ctx.onUsageHeaders?.(usage);
        // Join the durable observer before returning the response. Failure is
        // telemetry-only and must not replace a provider response or refusal.
        try {
          await ctx.persistUsageHeaders?.(usage);
        } catch {
          // Both synchronous throws and rejected promises are telemetry-only.
        }
      }
      if (process.env.CODEX_DEBUG && !res.ok) {
        // Never log provider bodies, identifiers, or headers: they can contain
        // request-derived or account content. A bounded status is sufficient.
        console.error("[codex-debug] request failed", {
          origin: "codex-subscription",
          route: "codex_responses",
          status: res.status,
        });
      }
      // The backend leaves terminal response.output empty and delivers assistant
      // items through output_item.done. The typed model reducer reconstructs normal
      // streaming calls; only the legacy non-streaming transport fallback collapses
      // SSE into one JSON response here.
      if (!res.ok) {
        // Buffer the error body once and re-emit it as a concrete JSON Response.
        // A streaming responses request whose error body is left as the raw
        // (possibly SSE / already-streamed) Response makes the SDK throw
        // "<status> status code (no body)" — the JSON error (type/message/
        // resets_in_seconds) is lost, so a 429 usage cap surfaces as a generic,
        // wrongly-retryable rate-limit. Re-emitting a clean application/json
        // Response lets the SDK reconstruct error.error for EVERY codex error
        // (401/400/5xx too). For a hard usage cap we also pin x-should-retry:false
        // so the SDK does not burn its retry budget on a limit that won't lift.
        const buffered = await bufferCodexErrorResponse(res);
        const upstreamRequestId = providerRequestId(res.headers);
        markSemanticTerminal(semanticTerminal, "failed");
        await emitRequestEvent(audit, {
          phase: "failed",
          responseObserved: true,
          status: res.status,
          ...(upstreamRequestId ? { providerRequestId: upstreamRequestId } : {}),
        }).catch(() => undefined);
        return buffered;
      }
      if (callerWantsStream) {
        res = validateCodexStream(
          res,
          (phase, meaningfulOutput, refused) => {
            markSemanticTerminal(semanticTerminal, phase);
            semanticTerminal.meaningfulOutput = meaningfulOutput === true;
            // Over a WebSocket the token can follow the first event.
            if (phase === "completed" && opened) captureCodexTurnState(ctx, auth, opened);
            if (phase === "completed") void settleProviderRequest(audit, "response_received");
            else if (refused) void settleProviderRequest(audit, "refused");
          },
          async (error) => {
            const upstreamRequestId = providerRequestId(res.headers);
            await emitRequestEvent(audit, {
              phase: semanticTerminal.phase ?? "failed",
              failureCause: requestFailureCause(
                error instanceof CodexStreamingTerminalError &&
                  error.code === "invalid_sse_terminal"
                  ? "stream_reset"
                  : "transport_error",
                error,
              ),
              ...semanticCompletionEvidence(semanticTerminal),
              responseObserved: true,
              status: res.status,
              ...(upstreamRequestId ? { providerRequestId: upstreamRequestId } : {}),
            });
          },
        );
      } else {
        res = await sseToJsonResponse(res, audit, semanticTerminal);
      }
      return res;
    };

    try {
      const token = await ctx.getToken();
      emitRequestPreparationDiagnostic(ctx, "credential_ready");
      let res = await attempt(token, 0);
      if (res.status === 401) {
        res = await attempt(await ctx.refresh(), 1); // single refresh-on-401 retry (spec §1.9)
      }
      return res;
    } catch (error) {
      const timeout = classifyCodexResponseTimeoutError(error);
      if (!timeout) throw error;
      const response = timeoutErrorResponse({
        timeoutClass: timeout.timeoutClass,
        requestId: timeout.requestId ?? requestId,
        responseObserved: timeout.responseObserved,
        message: timeout.message,
      });
      if (isModelSocketTransportError(error))
        response.headers.set(MODEL_SOCKET_FAILURE_HEADER, "1");
      return response;
    }
  };
}
