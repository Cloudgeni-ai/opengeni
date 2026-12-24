import {
  markModelSocketFailure,
  withModelTransportObservation,
  withResponsesContinuationAdmission,
} from "@opengeni/network/responses-websocket";
import { SseProgressScanner, streamTimeoutEvidence } from "@opengeni/network/stream-progress";
import type { CodexResponseTimeoutClass } from "../request-context";
import { CODEX_RESPONSE_TIMEOUT_ERROR_TYPE, CodexResponseTimeoutError } from "../response-timeout";
import { CODEX_TRANSPORT_HEADER, parseCodexRequestTransport } from "../responses-websocket";
import {
  type RequestAudit,
  type SemanticTerminalState,
  emitRequestEvent,
  markSemanticTerminal,
  providerRequestId,
  recordSocketLiveness,
  requestFailureCause,
  semanticCompletionEvidence,
  settleProviderRequest,
} from "./request-audit";
import { interruptedCodexStreamError } from "./sse-failure";
import { CODEX_TRANSPORT_ERROR_HEADER } from "./transport-headers";

export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export async function fetchBeforeHeaders(
  base: FetchLike,
  input: string,
  init: RequestInit,
  audit: RequestAudit,
): Promise<Response> {
  const elapsed = Date.now() - audit.logicalStartedAt;
  const wholeRemainingMs = audit.policy.wholeRequestTimeoutMs - elapsed;
  const timeoutClass =
    wholeRemainingMs <= audit.policy.headersTimeoutMs ? "whole_request" : "headers";
  const deadlineMs = Math.max(1, Math.min(audit.policy.headersTimeoutMs, wholeRemainingMs));
  if (wholeRemainingMs <= 0) {
    throw new CodexResponseTimeoutError("whole_request", audit.requestId, false);
  }

  const externalSignal = init.signal;
  if (externalSignal?.aborted) throw externalSignal.reason;
  const controller = new AbortController();
  const forwardAbort = () => controller.abort(externalSignal?.reason);
  externalSignal?.addEventListener("abort", forwardAbort, { once: true });
  // The one-shot admission is the last awaited step before the physical fetch.
  // Neither a diagnostic `started` nor token loading is dispatch authority.
  let basePromise: Promise<Response>;
  let continuationPending: Promise<void> | undefined;
  try {
    await audit.ctx.beforeProviderDispatch?.({
      requestId: audit.requestId,
      transportAttempt: audit.transportAttempt,
    });
    audit.admitted = true;
    // A cancellation/deadline during DB admission is known pre-dispatch, not
    // an ambiguous physical request. Do not spend the newly admitted permit.
    if (
      controller.signal.aborted ||
      Date.now() - audit.logicalStartedAt >= audit.policy.wholeRequestTimeoutMs
    ) {
      await settleProviderRequest(audit, "refused");
      controller.signal.throwIfAborted();
      throw new CodexResponseTimeoutError("whole_request", audit.requestId, false);
    }
    basePromise = withResponsesContinuationAdmission(
      (replacementSignal) =>
        (continuationPending = (async () => {
          await emitRequestEvent(audit, { phase: "failed", responseObserved: true, status: 400 });
          replacementSignal.throwIfAborted();
          controller.signal.throwIfAborted();
          if (Date.now() - audit.logicalStartedAt >= audit.policy.wholeRequestTimeoutMs) {
            throw new CodexResponseTimeoutError("whole_request", audit.requestId, false);
          }
          audit.transportAttempt = audit.nextTransportAttempt();
          audit.terminalOutcome = null;
          audit.settlement = null;
          audit.admitted = false;
          delete audit.transport;
          delete audit.dispatchDelayMs;
          audit.attemptStartedAtMonotonic = performance.now();
          await emitRequestEvent(audit, { phase: "started", responseObserved: false });
          replacementSignal.throwIfAborted();
          controller.signal.throwIfAborted();
          await audit.ctx.beforeProviderDispatch?.({
            requestId: audit.requestId,
            transportAttempt: audit.transportAttempt,
          });
          audit.admitted = true;
          if (controller.signal.aborted || replacementSignal.aborted) {
            await settleProviderRequest(audit, "refused");
            controller.signal.throwIfAborted();
            replacementSignal.throwIfAborted();
          }
        })()),
      () =>
        withModelTransportObservation(
          (transport) => {
            audit.transport = transport;
            audit.dispatchDelayMs = Math.max(
              0,
              performance.now() - audit.attemptStartedAtMonotonic,
            );
          },
          () => base(input, { ...init, redirect: "error", signal: controller.signal }),
        ),
    );
  } catch (error) {
    externalSignal?.removeEventListener("abort", forwardAbort);
    throw error;
  }
  let deadlineError: CodexResponseTimeoutError | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      deadlineError = new CodexResponseTimeoutError(timeoutClass, audit.requestId, false);
      recordSocketLiveness(deadlineError, audit);
      reject(deadlineError);
    }, deadlineMs);
  });
  try {
    return await Promise.race([basePromise, deadline]);
  } catch (error) {
    if (deadlineError) {
      if (audit.transport?.kind === "websocket") markModelSocketFailure(deadlineError);
      controller.abort(deadlineError);
      // A timeout may race replacement admission; join its refused settlement
      // before the enclosing request audit or turn recovery can finish.
      await continuationPending?.catch(() => undefined);
      void basePromise
        .then((late) => late.body?.cancel(deadlineError ?? undefined))
        .catch(() => undefined);
      throw deadlineError;
    }
    throw error;
  } finally {
    if (timer) clearTimeout(timer);
    externalSignal?.removeEventListener("abort", forwardAbort);
  }
}

export async function observedResponse(
  res: Response,
  audit: RequestAudit,
  externalSignal: AbortSignal | null | undefined,
  semanticTerminal?: SemanticTerminalState,
): Promise<Response> {
  const requestId = providerRequestId(res.headers);
  if (!res.body) {
    if (semanticTerminal) markSemanticTerminal(semanticTerminal, "failed");
    await emitRequestEvent(audit, {
      phase: semanticTerminal?.phase ?? (res.ok ? "completed" : "failed"),
      failureCause: requestFailureCause(res.ok ? "stream_reset" : "transport_error"),
      ...semanticCompletionEvidence(semanticTerminal),
      responseObserved: true,
      status: res.status,
      ...(requestId ? { providerRequestId: requestId } : {}),
    });
    return res;
  }

  const reader = res.body.getReader();
  const overSocket =
    parseCodexRequestTransport(res.headers.get(CODEX_TRANSPORT_HEADER))?.kind === "websocket";
  // Every transport is scanned, so a timeout records which events kept the
  // stream alive. A socket keeps itself alive with protocol pings, so every
  // message on it is a response event, and messages without model output
  // mean a wedged response: the socket is bounded by progress. HTTP SSE must
  // carry its keepalive in band through proxies, and long silent reasoning
  // legitimately looks like that, so HTTP keeps only the silence bound.
  const scanner = new SseProgressScanner();
  const progressBounded = overSocket;
  let lastProgressAt = performance.now();
  let terminal = false;
  let firstByte = false;
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  let progressTimer: ReturnType<typeof setTimeout> | undefined;
  let wholeTimer: ReturnType<typeof setTimeout> | undefined;
  let armIdle: () => void = () => undefined;
  let armProgress: () => void = () => undefined;
  let abortFromOutside: (() => void) | undefined;

  const clearTimers = () => {
    if (idleTimer) clearTimeout(idleTimer);
    if (progressTimer) clearTimeout(progressTimer);
    if (wholeTimer) clearTimeout(wholeTimer);
    if (abortFromOutside) externalSignal?.removeEventListener("abort", abortFromOutside);
  };

  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      const timeOut = (klass: "idle_stream" | "progress_stream" | "whole_request") => {
        if (terminal) return;
        terminal = true;
        clearTimers();
        const semanticPhase = semanticTerminal?.phase;
        const phase = semanticPhase ?? "timed_out";
        const error = new CodexResponseTimeoutError(klass, audit.requestId, true);
        recordSocketLiveness(error, audit);
        const streamEvidence = streamTimeoutEvidence(scanner, lastProgressAt, performance.now());
        if (streamEvidence) error.streamEvidence = streamEvidence;
        if (overSocket) markModelSocketFailure(error);
        void reader.cancel(error).catch(() => undefined);
        void emitRequestEvent(audit, {
          phase,
          ...semanticCompletionEvidence(semanticTerminal),
          responseObserved: true,
          ...(phase === "timed_out" ? { timeoutClass: klass } : {}),
          ...(phase === "timed_out" && streamEvidence ? { streamEvidence } : {}),
          status: res.status,
          ...(requestId ? { providerRequestId: requestId } : {}),
        }).then(
          () => (phase === "completed" ? controller.close() : controller.error(error)),
          () => (phase === "completed" ? controller.close() : controller.error(error)),
        );
      };
      armIdle = () => {
        if (idleTimer) clearTimeout(idleTimer);
        idleTimer = setTimeout(() => timeOut("idle_stream"), audit.policy.streamIdleTimeoutMs);
      };
      // Every provider event proves the connection is alive; only model output
      // proves the generation is. A socket that keeps delivering status,
      // structural or unknown events behind a wedged generation resets the
      // idle bound forever, so it is bounded by progress separately.
      armProgress = () => {
        lastProgressAt = performance.now();
        if (!progressBounded) return;
        if (progressTimer) clearTimeout(progressTimer);
        progressTimer = setTimeout(
          () => timeOut("progress_stream"),
          audit.policy.streamProgressTimeoutMs,
        );
      };
      armIdle();
      const wholeRemaining = Math.max(
        1,
        audit.policy.wholeRequestTimeoutMs - (Date.now() - audit.logicalStartedAt),
      );
      wholeTimer = setTimeout(() => timeOut("whole_request"), wholeRemaining);
      abortFromOutside = () => {
        if (terminal) return;
        terminal = true;
        clearTimers();
        const reason = externalSignal?.reason ?? new DOMException("Aborted", "AbortError");
        void reader.cancel(reason).catch(() => undefined);
        void emitRequestEvent(audit, {
          phase: semanticTerminal?.phase ?? "failed",
          failureCause: requestFailureCause("caller_abort", reason, reason),
          ...semanticCompletionEvidence(semanticTerminal),
          responseObserved: true,
          status: res.status,
          ...(requestId ? { providerRequestId: requestId } : {}),
        }).then(
          () =>
            semanticTerminal?.phase === "completed" ? controller.close() : controller.error(reason),
          () =>
            semanticTerminal?.phase === "completed" ? controller.close() : controller.error(reason),
        );
      };
      if (externalSignal?.aborted) {
        abortFromOutside();
      } else {
        externalSignal?.addEventListener("abort", abortFromOutside, {
          once: true,
        });
      }
    },
    async pull(controller) {
      if (terminal) return;
      try {
        const chunk = await reader.read();
        if (terminal) return;
        if (chunk.done) {
          terminal = true;
          clearTimers();
          // The SSE parser owns EOF classification: it may still have a final
          // terminal block buffered without a blank separator.
          if (!semanticTerminal || semanticTerminal.phase !== null) {
            await emitRequestEvent(audit, {
              phase: semanticTerminal?.phase ?? (res.ok ? "completed" : "failed"),
              ...semanticCompletionEvidence(semanticTerminal),
              responseObserved: true,
              status: res.status,
              ...(requestId ? { providerRequestId: requestId } : {}),
            });
          }
          controller.close();
          return;
        }
        if (!firstByte) {
          firstByte = true;
          scanner.push(chunk.value);
          // Deliver the provider byte before durable audit I/O. Audit latency
          // is not provider silence and must not manufacture an idle timeout.
          if (idleTimer) clearTimeout(idleTimer);
          controller.enqueue(chunk.value);
          await emitRequestEvent(audit, {
            phase: "first_byte",
            responseObserved: true,
            status: res.status,
            ...(requestId ? { providerRequestId: requestId } : {}),
          });
          if (!terminal) {
            armIdle();
            // The progress window opens with the response itself.
            armProgress();
          }
          return;
        }
        armIdle();
        if (scanner.push(chunk.value)) armProgress();
        controller.enqueue(chunk.value);
      } catch (error) {
        // EOF sets terminal before awaiting the durable observer. If that
        // observer rejects, do not leave the consumer waiting on an open body.
        if (terminal) {
          controller.error(error);
          return;
        }
        terminal = true;
        clearTimers();
        const semanticPhase = semanticTerminal?.phase;
        if (semanticTerminal && semanticPhase === null) {
          markSemanticTerminal(semanticTerminal, "failed");
        }
        await emitRequestEvent(audit, {
          phase: semanticPhase ?? "failed",
          failureCause: requestFailureCause("stream_reset", error),
          ...semanticCompletionEvidence(semanticTerminal),
          responseObserved: true,
          status: res.status,
          ...(requestId ? { providerRequestId: requestId } : {}),
        });
        if (semanticPhase === "completed") {
          controller.close();
        } else {
          // The connection broke before a terminal event (a reset HTTP body
          // or a WebSocket that closed mid-response). That is the same
          // interrupted stream as one that ends without a terminal event, so
          // it gets the same typed failure and the same recovery.
          controller.error(interruptedCodexStreamError(res, error));
        }
      }
    },
    async cancel(reason) {
      if (!terminal) {
        terminal = true;
        clearTimers();
        if (semanticTerminal && semanticTerminal.phase === null) {
          markSemanticTerminal(semanticTerminal, "failed");
        }
        await emitRequestEvent(audit, {
          phase: semanticTerminal?.phase ?? "failed",
          failureCause: requestFailureCause("consumer_cancel", reason),
          ...semanticCompletionEvidence(semanticTerminal),
          responseObserved: true,
          status: res.status,
          ...(requestId ? { providerRequestId: requestId } : {}),
        }).catch(() => undefined);
      }
      await reader.cancel(reason).catch(() => undefined);
    },
  });
  const headers = new Headers(res.headers);
  headers.delete("content-length");
  return new Response(body, {
    status: res.status,
    statusText: res.statusText,
    headers,
  });
}

export function timeoutErrorResponse(info: {
  timeoutClass: CodexResponseTimeoutClass;
  requestId: string;
  responseObserved: boolean;
  message: string;
}): Response {
  return new Response(
    JSON.stringify({
      error: {
        type: CODEX_RESPONSE_TIMEOUT_ERROR_TYPE,
        code: CODEX_RESPONSE_TIMEOUT_ERROR_TYPE,
        message: info.message,
        timeout_class: info.timeoutClass,
        response_observed: info.responseObserved,
        request_id: info.requestId,
      },
    }),
    {
      status: 504,
      headers: {
        "content-type": "application/json",
        "x-should-retry": "false",
        [CODEX_TRANSPORT_ERROR_HEADER]: "1",
      },
    },
  );
}
