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

import { randomUUID } from "node:crypto";
import {
  ENCRYPTED_CONTENT_REJECTION_CODE,
  isEncryptedReasoningRefusalText,
} from "@opengeni/contracts/encrypted-reasoning-refusal";
import {
  withResponsesContinuationAdmission,
  withModelTransportObservation,
  markModelSocketFailure,
  isModelSocketTransportError,
  MODEL_SOCKET_FAILURE_HEADER,
  snapshotModelRequestTransport,
  type ModelRequestTransport,
} from "@opengeni/network/responses-websocket";
import { SseProgressScanner, streamTimeoutEvidence } from "@opengeni/network/stream-progress";
import { hasMeaningfulCodexOutput } from "./meaningful-output";
import { CODEX_ORIGINATOR } from "./constants";
import { normalizeCodexRequestBody } from "./normalize";
import { opaqueProviderArtifactFingerprints } from "./opaque-artifact";
import {
  CODEX_TRANSPORT_HEADER,
  parseCodexRequestTransport,
  type CodexResponsesTransport,
} from "./responses-websocket";
import { CODEX_FIVE_HOUR_WINDOW_SECONDS, CODEX_WEEKLY_WINDOW_SECONDS } from "./usage-normalize";
import {
  CODEX_TURN_STATE_HEADER,
  codexRequestStorage,
  type CodexModelRequestEvent,
  type CodexProviderRequestSettlement,
  type CodexRequestPreparationPhase,
  type CodexRequestContext,
  type CodexReportedUsage,
  type CodexResponseTimeoutClass,
  type CodexResponseTimeoutPolicy,
  type CodexTokenSnapshot,
  type CodexUsageHeaderSnapshot,
} from "./request-context";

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
import {
  CODEX_RESPONSE_TIMEOUT_ERROR_TYPE,
  CodexResponseTimeoutError,
  classifyCodexResponseTimeoutError,
  isPreHeadersTimeoutError,
  resolveCodexResponseTimeoutPolicy,
} from "./response-timeout";

export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

/**
 * Internal provenance marker copied onto buffered non-OK Codex responses.
 * OpenAI's APIError preserves response headers, which lets the worker
 * distinguish a model-provider refusal from an unrelated sandbox/MCP HTTP
 * error that happened during the same Codex turn.
 */
export const CODEX_TRANSPORT_ERROR_HEADER = "x-opengeni-codex-transport-error";
/** Internal transport handoff; always removed before network I/O. */
export const CODEX_REQUEST_BODY_NORMALIZED_HEADER = "x-opengeni-request-body-normalized";
const REPLAYABLE_REQUEST_BODY_FACTORY = Symbol.for("opengeni.replayable-request-body-factory");

type ReplayableRequestInit = RequestInit & {
  [REPLAYABLE_REQUEST_BODY_FACTORY]?: () => ReadableStream<Uint8Array>;
};
/** Internal resolved-model handoff; always removed before network I/O. */
export const CODEX_REQUEST_MODEL_HEADER = "x-opengeni-request-model";
/** Internal durable request-identity handoff; always removed before network I/O. */
export const CODEX_REQUEST_ID_HEADER = "x-opengeni-request-id";
/** Internal original response-mode handoff; always removed before network I/O. */
export const CODEX_REQUEST_CALLER_STREAM_HEADER = "x-opengeni-request-caller-stream";
const MAX_CODEX_ERROR_BODY_BYTES = 64 * 1024;

function headersCarryCodexTransportMarker(headers: unknown): boolean {
  if (!headers || typeof headers !== "object") return false;
  const getter = (headers as { get?: unknown }).get;
  if (typeof getter === "function") {
    return getter.call(headers, CODEX_TRANSPORT_ERROR_HEADER) === "1";
  }
  const record = headers as Record<string, unknown>;
  return (
    record[CODEX_TRANSPORT_ERROR_HEADER] === "1" ||
    record[CODEX_TRANSPORT_ERROR_HEADER.toLowerCase()] === "1"
  );
}

/** True only for an error produced from this Codex transport's non-OK response. */
export function isCodexTransportError(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 6 && current && typeof current === "object"; depth += 1) {
    const value = current as Record<string, unknown>;
    if (headersCarryCodexTransportMarker(value.headers)) return true;
    current = value.cause;
  }
  return false;
}

export type CodexEncryptedArtifactRejection = {
  status: 400;
  kind: "encrypted_content_rejected";
};

/** Exact Codex `error.code` for an opaque artifact the backend can no longer use. */
export const CODEX_ENCRYPTED_CONTENT_REJECTION_CODE = ENCRYPTED_CONTENT_REJECTION_CODE;

/**
 * Classify only the provider's definitive request rejection for an opaque
 * reasoning artifact that it can no longer decrypt/parse. A Codex transport
 * marker plus HTTP 400 proves this request was rejected before inference; the
 * semantic match prevents unrelated malformed prompts from entering recovery.
 */
export function classifyCodexEncryptedArtifactRejection(
  error: unknown,
): CodexEncryptedArtifactRejection | null {
  if (!isCodexTransportError(error)) return null;
  return classifyEncryptedArtifactRejection(error);
}

/**
 * The same definitive HTTP 400 rejection of an opaque artifact from any
 * Responses provider, such as one that cannot read ciphertext another provider
 * issued ("Could not decrypt the provided encrypted_content"). Callers that
 * need proof of the Codex transport use
 * {@link classifyCodexEncryptedArtifactRejection}.
 */
export function classifyEncryptedArtifactRejection(
  error: unknown,
): CodexEncryptedArtifactRejection | null {
  let current: unknown = error;
  for (let depth = 0; depth < 6 && current && typeof current === "object"; depth += 1) {
    const value = current as Record<string, unknown>;
    const body =
      value.error && typeof value.error === "object"
        ? (value.error as Record<string, unknown>)
        : null;
    const status = Number(value.status ?? body?.status);
    // The exact provider error code names this family without a message
    // match: production compaction requests have been rejected with it while
    // the human-readable text varied. It is never a generic 400.
    const exactCode =
      typeof body?.code === "string" ? body.code : typeof value.code === "string" ? value.code : "";
    if (status === 400 && exactCode === CODEX_ENCRYPTED_CONTENT_REJECTION_CODE) {
      return { status: 400, kind: "encrypted_content_rejected" };
    }
    const message = [
      typeof value.message === "string" ? value.message : "",
      typeof body?.message === "string" ? body.message : "",
      typeof value.code === "string" ? value.code : "",
      typeof body?.code === "string" ? body.code : "",
      typeof value.type === "string" ? value.type : "",
      typeof body?.type === "string" ? body.type : "",
    ].join(" ");
    if (status === 400 && isEncryptedReasoningRefusalText(message)) {
      return { status: 400, kind: "encrypted_content_rejected" };
    }
    current = value.cause;
  }
  return null;
}

/** Parse an integer header value; null when absent or not a finite integer. */
function parseIntHeader(value: string | null): number | null {
  if (value === null) {
    return null;
  }
  const n = Number.parseInt(value.trim(), 10);
  return Number.isFinite(n) ? n : null;
}

/**
 * Resolve a window reset instant from the response headers: prefer the absolute
 * `*-reset-at` (epoch SECONDS → ms, mirroring codex-token-resolver's usage parse),
 * else the relative `*-reset-after-seconds` from now. Absent timing is unknown,
 * not already cleared; the ranker keeps an exhausted window capped under a
 * bounded cooldown until live refresh.
 */
function resolveResetAt(
  headers: Headers,
  atKey: string,
  afterKey: string,
  nowMs: number,
): Date | null {
  const at = parseIntHeader(headers.get(atKey));
  if (at !== null) {
    return new Date(at * 1000);
  }
  const after = parseIntHeader(headers.get(afterKey));
  if (after !== null) {
    return new Date(nowMs + after * 1000);
  }
  return null;
}

/**
 * Only cache response-header usage when BOTH windows have an explicit, known
 * duration. The provider's primary/secondary slots are not stable 5h/weekly
 * labels: a weekly-only account can place its weekly quota in primary. Most
 * responses omit duration headers, in which case the authoritative /wham/usage
 * poll supplies the labeled windows instead. Never clobber a good cache with
 * percentages whose time windows cannot be identified.
 */
export function parseCodexUsageHeaders(headers: Headers): CodexUsageHeaderSnapshot | null {
  const duration = (slot: "primary" | "secondary"): number | null => {
    const raw = headers.get(`x-codex-${slot}-limit-window-seconds`);
    if (raw === null || !/^\d+$/.test(raw.trim())) return null;
    return Number(raw.trim());
  };
  const primarySeconds = duration("primary");
  const secondarySeconds = duration("secondary");
  if (
    !(
      (primarySeconds === CODEX_FIVE_HOUR_WINDOW_SECONDS &&
        secondarySeconds === CODEX_WEEKLY_WINDOW_SECONDS) ||
      (primarySeconds === CODEX_WEEKLY_WINDOW_SECONDS &&
        secondarySeconds === CODEX_FIVE_HOUR_WINDOW_SECONDS)
    )
  ) {
    return null;
  }
  const first = parseIntHeader(headers.get("x-codex-primary-used-percent"));
  const second = parseIntHeader(headers.get("x-codex-secondary-used-percent"));
  if (first === null || second === null) return null; // never write a partial snapshot
  const nowMs = Date.now();
  const primaryResetAt = resolveResetAt(
    headers,
    "x-codex-primary-reset-at",
    "x-codex-primary-reset-after-seconds",
    nowMs,
  );
  const secondaryResetAt = resolveResetAt(
    headers,
    "x-codex-secondary-reset-at",
    "x-codex-secondary-reset-after-seconds",
    nowMs,
  );
  const firstIsFiveHour = primarySeconds === CODEX_FIVE_HOUR_WINDOW_SECONDS;
  return {
    primaryUsedPercent: firstIsFiveHour ? first : second,
    primaryResetAt: firstIsFiveHour ? primaryResetAt : secondaryResetAt,
    secondaryUsedPercent: firstIsFiveHour ? second : first,
    secondaryResetAt: firstIsFiveHour ? secondaryResetAt : primaryResetAt,
    checkedAt: new Date(nowMs),
  };
}

/**
 * Every usage window the response headers report, whether or not a duration
 * identifies it. Unlike `parseCodexUsageHeaders`, which caches only fully
 * identified windows, this serves request-boundary credit admission, which needs
 * only whether a reported window is used up. A weekly-only account reports one
 * identified window, so it never yields a `CodexUsageHeaderSnapshot`.
 */
export function parseCodexReportedUsage(headers: Headers): CodexReportedUsage | null {
  const nowMs = Date.now();
  const windows: CodexReportedUsage["windows"] = [];
  for (const slot of ["primary", "secondary"] as const) {
    const usedPercent = parseIntHeader(headers.get(`x-codex-${slot}-used-percent`));
    if (usedPercent === null) continue;
    windows.push({
      usedPercent,
      resetAt: resolveResetAt(
        headers,
        `x-codex-${slot}-reset-at`,
        `x-codex-${slot}-reset-after-seconds`,
        nowMs,
      ),
    });
  }
  return windows.length ? { windows, checkedAt: new Date(nowMs) } : null;
}

type RequestAudit = {
  transport?: ModelRequestTransport;
  dispatchDelayMs?: number;
  nextTransportAttempt: () => number;
  ctx: CodexRequestContext;
  requestId: string;
  transportAttempt: number;
  model?: string;
  logicalStartedAt: number;
  attemptStartedAtMonotonic: number;
  policy: CodexResponseTimeoutPolicy;
  terminalOutcome: RequestTerminalOutcome | null;
  admitted: boolean;
  settlement: Promise<void> | null;
};

type RequestTerminalOutcome = "completed" | "failed" | "timed_out";

function settleProviderRequest(
  audit: RequestAudit,
  outcome: CodexProviderRequestSettlement["outcome"],
): Promise<void> {
  if (!audit.admitted) return Promise.resolve();
  if (!audit.settlement) {
    audit.settlement = (async () => {
      await audit.ctx.onProviderRequestSettled?.({
        requestId: audit.requestId,
        transportAttempt: audit.transportAttempt,
        outcome,
      });
    })();
    // Semantic response observation is synchronous, before bytes reach the
    // SDK. Its observer is joined by the terminal path, independently of audit.
    void audit.settlement.catch(() => undefined);
  }
  return audit.settlement;
}

type SemanticTerminalState = {
  phase: "completed" | "failed" | null;
  meaningfulOutput?: boolean;
};

type CodexSseEvent = {
  type?: string;
  response?: Record<string, unknown>;
  error?: unknown;
  code?: unknown;
  message?: unknown;
  param?: unknown;
  item?: unknown;
};

type CodexSseTerminalClassification =
  | { phase: "completed" }
  | {
      phase: "failed";
      rawError: unknown;
      fallbackCode: string;
      fallbackMessage: string;
    }
  | null;

function classifyCodexSseTerminal(ev: CodexSseEvent): CodexSseTerminalClassification {
  if (ev.type === "response.failed") {
    return {
      phase: "failed",
      rawError: ev.response?.error,
      fallbackCode: "response_failed",
      fallbackMessage: "The Codex response failed",
    };
  }
  if (ev.type === "error" || ev.type === "response.error") {
    return {
      phase: "failed",
      rawError: ev.error ?? ev.response?.error ?? ev,
      fallbackCode: "response_error",
      fallbackMessage: "The Codex response stream reported an error",
    };
  }
  if (ev.type === "response.incomplete") {
    const details = ev.response?.incomplete_details;
    const reason =
      details && typeof details === "object"
        ? (details as Record<string, unknown>).reason
        : undefined;
    return {
      phase: "failed",
      rawError: {
        code: "response_incomplete",
        message:
          typeof reason === "string" && reason.length > 0
            ? `The Codex response was incomplete (${reason})`
            : "The Codex response was incomplete",
      },
      fallbackCode: "response_incomplete",
      fallbackMessage: "The Codex response was incomplete",
    };
  }
  if (ev.type !== "response.completed" && ev.type !== "response.done") {
    return null;
  }
  if (!ev.response) {
    return null;
  }

  const responseStatus = ev.response.status;
  if (
    (responseStatus !== undefined && responseStatus !== "completed") ||
    (ev.response.error !== null && ev.response.error !== undefined)
  ) {
    const incomplete = responseStatus === "incomplete";
    return {
      phase: "failed",
      rawError: ev.response.error,
      fallbackCode: incomplete ? "response_incomplete" : "response_failed",
      fallbackMessage: incomplete
        ? "The Codex response was incomplete"
        : "The Codex response failed",
    };
  }
  return { phase: "completed" };
}

function markSemanticTerminal(state: SemanticTerminalState, phase: "completed" | "failed"): void {
  if (state.phase === null) {
    state.phase = phase;
  }
}

/** EOF and post-terminal cleanup must preserve the same recovery evidence. */
function semanticCompletionEvidence(state: SemanticTerminalState | undefined): {
  meaningfulOutput?: boolean;
} {
  return state?.phase === "completed" ? { meaningfulOutput: state.meaningfulOutput === true } : {};
}

function terminalOutcomeForPhase(
  phase: CodexModelRequestEvent["phase"],
): RequestTerminalOutcome | null {
  if (phase === "completed" || phase === "failed" || phase === "timed_out") {
    return phase;
  }
  return null;
}

function requestFailureCause(
  kind: NonNullable<CodexModelRequestEvent["failureCause"]>["kind"],
  error?: unknown,
  abortReason?: unknown,
): NonNullable<CodexModelRequestEvent["failureCause"]> {
  const field = (value: unknown, key: "name" | "code"): string | undefined => {
    try {
      if (!value || typeof value !== "object") return undefined;
      const text = (value as Record<string, unknown>)[key];
      return typeof text === "string" && text.length > 0 ? text.slice(0, 64) : undefined;
    } catch {
      // Diagnostics must not replace the original failure, even for throwing getters.
      return undefined;
    }
  };
  const errorName = field(error, "name");
  const errorCode = field(error, "code");
  const abortReasonName = kind === "caller_abort" ? field(abortReason, "name") : undefined;
  return {
    kind,
    ...(errorName ? { errorName } : {}),
    ...(errorCode ? { errorCode } : {}),
    ...(abortReasonName ? { abortReasonName } : {}),
  };
}

/** Carry the stalled socket's ping/pong record on its timeout. Record only. */
function recordSocketLiveness(error: CodexResponseTimeoutError, audit: RequestAudit): void {
  if (audit.transport?.kind !== "websocket" || !audit.transport.liveness) return;
  const snapshot = snapshotModelRequestTransport(audit.transport);
  if (snapshot.kind !== "websocket" || !snapshot.liveness) return;
  error.socketLiveness = snapshot.liveness;
  error.socketReused = snapshot.connection === "reused";
}

function requestEventFor(
  audit: RequestAudit,
  event: Omit<
    CodexModelRequestEvent,
    "requestId" | "transportAttempt" | "model" | "durationMs" | "timeoutPolicy"
  >,
): CodexModelRequestEvent {
  const { failureCause, ...details } = event;
  return {
    requestId: audit.requestId,
    transportAttempt: audit.transportAttempt,
    ...(audit.model ? { model: audit.model } : {}),
    durationMs: Math.max(0, performance.now() - audit.attemptStartedAtMonotonic),
    timeoutPolicy: audit.policy,
    ...details,
    // HTTP/provider refusals need no body-derived metadata. More specific
    // transport paths supply their cause at the point where it is known.
    ...(event.phase === "failed"
      ? { failureCause: failureCause ?? requestFailureCause("transport_error") }
      : {}),
    ...(audit.dispatchDelayMs === undefined ? {} : { dispatchDelayMs: audit.dispatchDelayMs }),
    // The transport fills timing as provider events arrive. Snapshot per receipt
    // so later frames never mutate an already delivered diagnostic event.
    ...(audit.transport ? { transport: snapshotModelRequestTransport(audit.transport) } : {}),
  };
}

async function emitRequestEvent(
  audit: RequestAudit,
  event: Omit<
    CodexModelRequestEvent,
    "requestId" | "transportAttempt" | "model" | "durationMs" | "timeoutPolicy"
  >,
): Promise<boolean> {
  const terminalOutcome = terminalOutcomeForPhase(event.phase);
  if (terminalOutcome !== null) {
    if (audit.terminalOutcome !== null) {
      // Another terminal path may own a still-pending custody write. Its
      // audit is deduplicated, but every consumer must join that same write.
      await audit.settlement;
      return false;
    }
    // Fence before invoking either observer. The durable observer may reject,
    // but a later transport callback must never turn that one terminal into a
    // contradictory second terminal.
    audit.terminalOutcome = terminalOutcome;
    await settleProviderRequest(
      audit,
      definiteErrorStatus(event.status)
        ? "refused"
        : event.phase === "completed"
          ? "response_received"
          : "unknown",
    );
  }
  const observed = requestEventFor(audit, event);
  try {
    audit.ctx.onModelRequestDiagnostic?.(observed);
  } catch {
    // Diagnostic observers are strictly non-blocking and cannot affect transport.
  }
  await audit.ctx.onModelRequestEvent?.(observed);
  return true;
}

/**
 * An HTTP error status the provider actually returned is a definite answer:
 * no model response was produced. That covers 4xx and the 5xx answers of the
 * provider's edge (for example a 503 after an upstream reset), which the OpenAI
 * SDK retries as a new request. Timeouts (408, 504) and conflicts (409) stay
 * ambiguous because the provider may still be processing the request; an
 * absent response is ambiguous too.
 */
function definiteErrorStatus(status: number | undefined): boolean {
  return (
    status !== undefined &&
    status >= 400 &&
    status < 600 &&
    status !== 408 &&
    status !== 409 &&
    status !== 504
  );
}

function providerRequestId(headers: Headers): string | undefined {
  return headers.get("x-request-id") ?? headers.get("request-id") ?? undefined;
}

async function fetchBeforeHeaders(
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

async function observedResponse(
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

function timeoutErrorResponse(info: {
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
      try {
        res = await fetchBeforeHeaders(base, rewritten, nextInit, audit);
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

/** The codex backend's hard-cap error type (ChatGPT/Codex usage limit reached). */
export const CODEX_USAGE_LIMIT_ERROR_TYPE = "usage_limit_reached";

export type CodexUsageLimitInfo = {
  /** Seconds until the usage cap resets, when the backend reported it. */
  resetsInSeconds: number | null;
};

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
      const resets =
        (typeof body?.resets_in_seconds === "number" ? body.resets_in_seconds : undefined) ??
        (typeof e.resets_in_seconds === "number" ? (e.resets_in_seconds as number) : undefined) ??
        null;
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

/**
 * Buffer a non-OK codex Response and re-emit it as a clean `application/json`
 * Response so the SDK can reconstruct `error.error` from the body. A 429 usage
 * cap (`error.type === "usage_limit_reached"`) is a HARD limit, not transient
 * backpressure, so we pin `x-should-retry: false` to stop the SDK retrying it.
 * Reading the body here also drains the socket of a discarded 401 (no leak).
 */
async function bufferCodexErrorResponse(res: Response): Promise<Response> {
  const { text: bodyText, truncated } = await readBoundedResponseText(
    res,
    MAX_CODEX_ERROR_BODY_BYTES,
  );
  const headers = new Headers(res.headers);
  headers.set("content-type", "application/json");
  headers.set(CODEX_TRANSPORT_ERROR_HEADER, "1");
  headers.delete("content-length"); // body re-serialized
  headers.delete("content-encoding"); // text() already decoded any gzip
  let errorType: string | undefined;
  let responseBody = bodyText;
  try {
    const parsed = JSON.parse(bodyText) as { error?: { type?: unknown }; detail?: unknown };
    errorType = typeof parsed.error?.type === "string" ? parsed.error.type : undefined;
    // Codex also returns FastAPI's { detail: string } envelope. The OpenAI SDK
    // reads only error.message, otherwise replacing this useful explanation
    // with "status code (no body)". Retain the original fields and exact text.
    if (parsed.error === undefined && typeof parsed.detail === "string") {
      responseBody = JSON.stringify({ ...parsed, error: { message: parsed.detail } });
    }
  } catch {
    /* non-JSON error body — leave as-is, no retry-header override */
  }
  if (truncated) {
    responseBody = JSON.stringify({
      error: {
        type: "provider_error_body_too_large",
        code: "provider_error_body_too_large",
        message: `The provider returned an error body larger than ${MAX_CODEX_ERROR_BODY_BYTES} bytes`,
      },
    });
    headers.set("x-opengeni-provider-error-truncated", "1");
  }
  if (errorType === CODEX_USAGE_LIMIT_ERROR_TYPE) {
    headers.set("x-should-retry", "false");
  }
  return new Response(responseBody, {
    status: res.status,
    statusText: res.statusText,
    headers,
  });
}

async function readBoundedResponseText(
  response: Response,
  maxBytes: number,
): Promise<{ text: string; truncated: boolean }> {
  if (!response.body) return { text: "", truncated: false };
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const parts: string[] = [];
  let bytes = 0;
  let truncated = false;
  try {
    while (bytes < maxBytes) {
      const next = await reader.read();
      if (next.done) {
        parts.push(decoder.decode());
        return { text: parts.join(""), truncated };
      }
      const remaining = maxBytes - bytes;
      const accepted =
        next.value.byteLength > remaining ? next.value.subarray(0, remaining) : next.value;
      bytes += accepted.byteLength;
      parts.push(decoder.decode(accepted, { stream: true }));
      if (accepted.byteLength !== next.value.byteLength) {
        truncated = true;
        break;
      }
      if (bytes >= maxBytes) {
        // Reaching the hard cap is sufficient to classify the body as
        // oversized. Probing for one more chunk can wait forever when an
        // upstream producer stops emitting without closing its stream.
        truncated = true;
        break;
      }
    }
  } catch {
    truncated = true;
  } finally {
    // Cancellation is advisory cleanup. Some Fetch/Streams implementations do
    // not settle cancel() until the producer exits; never let an oversized
    // provider error hold the request open behind that implementation detail.
    if (truncated) void reader.cancel().catch(() => undefined);
  }
  return { text: parts.join(""), truncated };
}

/**
 * Collapse a Responses SSE stream into the single JSON Response object a
 * non-streaming `responses.create` caller expects: the terminal response.*
 * event carries the full `response` payload.
 */
async function sseToJsonResponse(
  res: Response,
  audit: RequestAudit,
  semanticTerminal: SemanticTerminalState,
): Promise<Response> {
  const upstreamRequestId = providerRequestId(res.headers);
  const text = await res.text();
  let final: Record<string, unknown> | null = null;
  let terminalError: Response | null = null;
  const items: unknown[] = []; // assembled from output_item.done (the codex backend
  // leaves response.completed.response.output empty and emits the items separately).
  for (const data of sseDataPayloads(text)) {
    if (!data || data === "[DONE]") {
      continue;
    }
    try {
      const ev = JSON.parse(data) as CodexSseEvent;
      if (ev.type === "response.output_item.done" && ev.item !== undefined) {
        items.push(ev.item);
      } else {
        const terminal = classifyCodexSseTerminal(ev);
        if (terminal?.phase === "failed") {
          terminalError = codexSseFailureResponse(
            res,
            terminal.rawError,
            terminal.fallbackCode,
            terminal.fallbackMessage,
            {
              eventType: ev.type,
              responseId: ev.response?.id,
              responseStatus: ev.response?.status,
            },
          );
        } else if (terminal?.phase === "completed") {
          final = ev.response ?? null;
        }
      }
    } catch {
      /* ignore non-JSON keepalive lines */
    }
  }
  if (terminalError) {
    markSemanticTerminal(semanticTerminal, "failed");
    // The provider itself terminated this response with a failure event
    // (response.failed, error, response.incomplete). Before any completed
    // output that is a definite answer, exactly like an HTTP 5xx status: no
    // model response was produced, so the request is safe to run again. A
    // failure after completed output stays unknown.
    if (!hasMeaningfulCodexOutput(items)) {
      await settleProviderRequest(audit, "refused");
    }
    await emitRequestEvent(audit, {
      phase: "failed",
      responseObserved: true,
      status: res.status,
      ...(upstreamRequestId ? { providerRequestId: upstreamRequestId } : {}),
    });
    return terminalError;
  }
  if (!final) {
    markSemanticTerminal(semanticTerminal, "failed");
    await emitRequestEvent(audit, {
      phase: "failed",
      failureCause: requestFailureCause("stream_reset"),
      responseObserved: true,
      status: res.status,
      ...(upstreamRequestId ? { providerRequestId: upstreamRequestId } : {}),
    });
    return codexSseFailureResponse(
      res,
      null,
      "invalid_sse_terminal",
      "The Codex response stream ended without a terminal response",
    );
  }
  if (final && items.length > 0) {
    final = { ...final, output: items }; // prefer the assembled items over an empty output array
  }
  if (process.env.CODEX_DEBUG) {
    console.error(
      `[codex-debug] sse->json items=${items.length} outputLen=${Array.isArray(final?.output) ? (final.output as unknown[]).length : "?"}`,
    );
  }
  markSemanticTerminal(semanticTerminal, "completed");
  await emitRequestEvent(audit, {
    phase: "completed",
    meaningfulOutput: hasMeaningfulCodexOutput(final?.output),
    responseObserved: true,
    status: res.status,
    ...(upstreamRequestId ? { providerRequestId: upstreamRequestId } : {}),
  });
  const headers = new Headers(res.headers);
  headers.set("content-type", "application/json");
  headers.delete("content-length");
  return new Response(JSON.stringify(final), { status: 200, headers });
}

const NON_RETRYABLE_SSE_ERROR_CODES = new Set([
  "bio_policy",
  "context_length_exceeded",
  "cyber_policy",
  "insufficient_quota",
  "invalid_prompt",
  "usage_limit_reached",
]);

/**
 * Project the data payloads from a complete SSE body. EventSource accepts LF,
 * CRLF, and bare CR line endings; splitting only on `\n\n` can therefore merge
 * a standards-valid terminal failure into the preceding event and silently
 * turn it into `{}`. Preserve the SSE rule that multiple data lines are joined
 * with `\n`, and tolerate a final event without a trailing blank line as the
 * previous transport parser did.
 */
function sseDataPayloads(text: string): string[] {
  const payloads: string[] = [];
  let dataLines: string[] = [];
  const dispatch = () => {
    if (dataLines.length > 0) payloads.push(dataLines.join("\n"));
    dataLines = [];
  };

  for (const line of text.split(/\r\n|\r|\n/)) {
    if (line === "") {
      dispatch();
      continue;
    }
    if (line === "data") {
      dataLines.push("");
      continue;
    }
    if (!line.startsWith("data:")) continue;
    const value = line.slice(5);
    dataLines.push(value.startsWith(" ") ? value.slice(1) : value);
  }
  dispatch();
  return payloads;
}

const CODEX_TERMINAL_ERROR_FIELD_MAX_BYTES = 256;
const CODEX_TERMINAL_ERROR_MESSAGE_MAX_BYTES = 4 * 1024;
const CODEX_TERMINAL_ERROR_TRUNCATION_MARKER = "… [truncated]";

function boundedTerminalErrorField(
  value: unknown,
  maxBytes: number,
): { value?: string; truncated: boolean } {
  if (typeof value !== "string") return { truncated: false };
  const encoder = new TextEncoder();
  const encoded = encoder.encode(value);
  if (encoded.byteLength <= maxBytes) return { value, truncated: false };

  const markerBytes = encoder.encode(CODEX_TERMINAL_ERROR_TRUNCATION_MARKER).byteLength;
  let prefixEnd = Math.max(0, maxBytes - markerBytes);
  while (prefixEnd > 0 && (encoded[prefixEnd]! & 0xc0) === 0x80) {
    prefixEnd -= 1;
  }
  return {
    value: `${new TextDecoder().decode(encoded.subarray(0, prefixEnd))}${CODEX_TERMINAL_ERROR_TRUNCATION_MARKER}`,
    truncated: true,
  };
}

/**
 * Convert a terminal error carried inside an HTTP-200 SSE stream into the
 * ordinary non-2xx JSON error contract expected by the OpenAI SDK. Codex CLI
 * treats the same events as provider failures; returning a successful `{}`
 * loses the actual cause and makes compaction look semantically empty.
 */
function codexSseFailureResponse(
  source: Response,
  rawError: unknown,
  fallbackCode: string,
  fallbackMessage: string,
  metadata: {
    eventType?: unknown;
    responseId?: unknown;
    responseStatus?: unknown;
  } = {},
): Response {
  const projection = codexSseFailureProjection(
    source,
    rawError,
    fallbackCode,
    fallbackMessage,
    metadata,
  );
  return new Response(JSON.stringify({ error: projection.error }), {
    status: projection.status,
    headers: projection.headers,
  });
}

export type CodexSseFailureProjection = {
  status: number;
  error: {
    type: string;
    code: string;
    message: string;
    param?: string;
    event_type?: string;
    response_id?: string;
    response_status?: string;
    diagnostic_truncated?: true;
  };
  headers: Headers;
};

function codexSseFailureProjection(
  source: Response,
  rawError: unknown,
  fallbackCode: string,
  fallbackMessage: string,
  metadata: {
    eventType?: unknown;
    responseId?: unknown;
    responseStatus?: unknown;
  } = {},
): CodexSseFailureProjection {
  const record =
    rawError && typeof rawError === "object" && !Array.isArray(rawError)
      ? (rawError as Record<string, unknown>)
      : {};
  const typeField = boundedTerminalErrorField(record.type, CODEX_TERMINAL_ERROR_FIELD_MAX_BYTES);
  const codeField = boundedTerminalErrorField(record.code, CODEX_TERMINAL_ERROR_FIELD_MAX_BYTES);
  const messageField = boundedTerminalErrorField(
    record.message ?? (typeof rawError === "string" ? rawError : undefined),
    CODEX_TERMINAL_ERROR_MESSAGE_MAX_BYTES,
  );
  const paramField = boundedTerminalErrorField(record.param, CODEX_TERMINAL_ERROR_FIELD_MAX_BYTES);
  const eventTypeField = boundedTerminalErrorField(
    metadata.eventType,
    CODEX_TERMINAL_ERROR_FIELD_MAX_BYTES,
  );
  const responseIdField = boundedTerminalErrorField(
    metadata.responseId,
    CODEX_TERMINAL_ERROR_FIELD_MAX_BYTES,
  );
  const responseStatusField = boundedTerminalErrorField(
    metadata.responseStatus,
    CODEX_TERMINAL_ERROR_FIELD_MAX_BYTES,
  );
  const providerType =
    typeField.value === "error" ||
    typeField.value === "response.error" ||
    typeField.value === "response.failed"
      ? undefined
      : typeField.value;
  const code =
    (codeField.value?.length ? codeField.value : undefined) ??
    (providerType?.length ? providerType : undefined) ??
    fallbackCode;
  const diagnosticTruncated =
    typeField.truncated ||
    codeField.truncated ||
    messageField.truncated ||
    paramField.truncated ||
    eventTypeField.truncated ||
    responseIdField.truncated ||
    responseStatusField.truncated ||
    Object.keys(record).some((key) => !["type", "code", "message", "param"].includes(key)) ||
    (rawError !== null &&
      rawError !== undefined &&
      typeof rawError !== "string" &&
      (typeof rawError !== "object" || Array.isArray(rawError)));
  const error: CodexSseFailureProjection["error"] = {
    type: providerType?.length ? providerType : code,
    code,
    message: messageField.value?.length ? messageField.value : fallbackMessage,
    ...(paramField.value?.length ? { param: paramField.value } : {}),
    ...(eventTypeField.value?.length ? { event_type: eventTypeField.value } : {}),
    ...(responseIdField.value?.length ? { response_id: responseIdField.value } : {}),
    ...(responseStatusField.value?.length ? { response_status: responseStatusField.value } : {}),
    ...(diagnosticTruncated ? { diagnostic_truncated: true } : {}),
  };
  const status =
    code === "rate_limit_exceeded" ||
    code === "usage_limit_reached" ||
    code === "insufficient_quota"
      ? 429
      : NON_RETRYABLE_SSE_ERROR_CODES.has(code)
        ? 400
        : 502;
  const headers = new Headers(source.headers);
  headers.set("content-type", "application/json");
  headers.set(CODEX_TRANSPORT_ERROR_HEADER, "1");
  // A terminal event means the provider already accepted and completed this
  // request. Never let the OpenAI SDK replay it merely because we synthesized
  // a non-2xx response to preserve the terminal failure.
  headers.set("x-should-retry", "false");
  headers.delete("content-length");
  headers.delete("content-encoding");
  return { status, error, headers };
}

/**
 * A provider terminal carried inside an accepted HTTP-200 stream. The OpenAI
 * SDK cannot turn that late terminal into a non-2xx APIError because headers
 * have already been accepted, so the body transform throws this equivalent
 * bounded shape. Provider-supplied message/param text remains exact within the
 * explicit terminal-field byte contract; retry classification is additive and
 * never substitutes for the source diagnostic.
 */
export class CodexStreamingTerminalError extends Error {
  readonly status: number;
  readonly code: string;
  readonly type: string;
  readonly eventType?: string;
  readonly responseId?: string;
  readonly responseStatus?: string;
  readonly headers: Headers;
  readonly error: Record<string, unknown>;

  constructor(projection: CodexSseFailureProjection) {
    super(projection.error.message);
    this.name = "CodexStreamingTerminalError";
    this.status = projection.status;
    this.code = projection.error.code;
    this.type = projection.error.type;
    if (projection.error.event_type !== undefined) {
      this.eventType = projection.error.event_type;
    }
    if (projection.error.response_id !== undefined) {
      this.responseId = projection.error.response_id;
    }
    if (projection.error.response_status !== undefined) {
      this.responseStatus = projection.error.response_status;
    }
    this.headers = projection.headers;
    this.error = {
      type: projection.error.type,
      code: projection.error.code,
      message: projection.error.message,
      ...(projection.error.param ? { param: projection.error.param } : {}),
      ...(projection.error.event_type ? { event_type: projection.error.event_type } : {}),
      ...(projection.error.response_id ? { response_id: projection.error.response_id } : {}),
      ...(projection.error.response_status
        ? { response_status: projection.error.response_status }
        : {}),
      ...(projection.error.diagnostic_truncated ? { diagnostic_truncated: true } : {}),
    };
  }
}

function codexSseFailureError(
  source: Response,
  rawError: unknown,
  fallbackCode: string,
  publicMessage: string,
  metadata: {
    eventType?: unknown;
    responseId?: unknown;
    responseStatus?: unknown;
  } = {},
): CodexStreamingTerminalError {
  return new CodexStreamingTerminalError(
    codexSseFailureProjection(source, rawError, fallbackCode, publicMessage, metadata),
  );
}

/**
 * A response body whose connection broke before any terminal event. The
 * original transport error stays the cause; the typed failure is the same
 * one an SSE body that ends without a terminal event produces.
 */
function interruptedCodexStreamError(
  source: Response,
  cause: unknown,
): CodexStreamingTerminalError {
  const error = codexSseFailureError(
    source,
    null,
    "invalid_sse_terminal",
    "The Codex response stream ended without a terminal response",
  );
  error.cause = cause;
  return error;
}

/**
 * Preserve a live Responses SSE stream byte-for-byte while translating only
 * provider-specific terminal failures into typed transport errors. Successful
 * output reconstruction belongs to the model reducer, so this layer retains no
 * duplicate output-item graph.
 */
function validateCodexStream(
  res: Response,
  onSemanticTerminal?: (
    phase: "completed" | "failed",
    meaningfulOutput?: boolean,
    refused?: boolean,
  ) => void,
  onParsedEof?: (error?: unknown) => Promise<void>,
): Response {
  if (!res.body) {
    onSemanticTerminal?.("failed");
    const error = codexSseFailureError(
      res,
      null,
      "invalid_sse_terminal",
      "The Codex response stream ended without a terminal response",
    );
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.error(error);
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
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let buffer = "";
  let successfulTerminalSeen = false;
  let meaningfulOutput = false;
  const observeOutput = (output: unknown) => {
    meaningfulOutput ||= hasMeaningfulCodexOutput(output);
  };
  // `providerTerminal` is true only for a failure the provider declared in the
  // stream (response.failed, error, response.incomplete). Before completed
  // output that is a definite answer, like an HTTP 5xx status; a stream that
  // ends without any terminal event stays unknown.
  const observeTerminal = (phase: "completed" | "failed", providerTerminal = false) =>
    onSemanticTerminal?.(
      phase,
      phase === "completed" && meaningfulOutput,
      phase === "failed" && !meaningfulOutput && providerTerminal,
    );
  const emitCompleteBlocks = (
    controller: TransformStreamDefaultController<Uint8Array>,
    final: boolean,
  ) => {
    let boundary = findSseBlockBoundary(buffer, final);
    while (boundary) {
      const block = buffer.slice(0, boundary.start);
      const separator = buffer.slice(boundary.start, boundary.end);
      buffer = buffer.slice(boundary.end);
      successfulTerminalSeen ||= inspectCodexSseBlock(block, res, observeTerminal, observeOutput);
      controller.enqueue(encoder.encode(`${block}${separator}`));
      boundary = findSseBlockBoundary(buffer, final);
    }
  };
  const transform = new TransformStream<Uint8Array, Uint8Array>({
    async transform(chunk, controller) {
      try {
        buffer += decoder.decode(chunk, { stream: true });
        emitCompleteBlocks(controller, false);
      } catch (error) {
        // Parsing a provider failure throws before pipeThrough cancels its
        // source. Join request custody here: the worker must not classify
        // recovery while the refusal/unknown receipt is still being written.
        // Audit or settlement failure must preserve the provider diagnostic;
        // an unsuccessful custody write keeps the request's replay fence.
        await onParsedEof?.(error).catch(() => undefined);
        throw error;
      }
    },
    async flush(controller) {
      try {
        buffer += decoder.decode();
        emitCompleteBlocks(controller, true);
        if (buffer.length > 0) {
          successfulTerminalSeen ||= inspectCodexSseBlock(
            buffer,
            res,
            observeTerminal,
            observeOutput,
          );
          controller.enqueue(encoder.encode(buffer));
          buffer = "";
        }
        if (!successfulTerminalSeen) {
          observeTerminal("failed");
          throw codexSseFailureError(
            res,
            null,
            "invalid_sse_terminal",
            "The Codex response stream ended without a terminal response",
          );
        }
      } catch (error) {
        // A final buffered failure has the same diagnostic and custody rules
        // as a failure parsed from a complete chunk. Finalization must not
        // replace that failure with an audit or settlement rejection.
        await onParsedEof?.(error).catch(() => undefined);
        throw error;
      }
      // Raw transport EOF can precede parsing a final block without a blank
      // separator. Settle only after that parse; successful parsing still
      // propagates a failed custody/audit write to the caller.
      await onParsedEof?.();
    },
  });
  const headers = new Headers(res.headers);
  headers.delete("content-length");
  return new Response(res.body.pipeThrough(transform), {
    status: res.status,
    headers,
  });
}

type SseBlockBoundary = { start: number; end: number };

/**
 * Find two consecutive SSE line endings without misreading one CRLF as a bare
 * CR followed by a bare LF. A trailing CR is intentionally held until the next
 * chunk (or final flush), because only then can it be distinguished from the
 * first byte of CRLF.
 */
function findSseBlockBoundary(value: string, final: boolean): SseBlockBoundary | null {
  for (let index = 0; index < value.length; index += 1) {
    const firstEnd = sseLineEndingEnd(value, index, final);
    if (firstEnd === null) continue;
    const secondEnd = sseLineEndingEnd(value, firstEnd, final);
    if (secondEnd !== null) {
      return { start: index, end: secondEnd };
    }
    index = firstEnd - 1;
  }
  return null;
}

function sseLineEndingEnd(value: string, index: number, final: boolean): number | null {
  const current = value[index];
  if (current === "\n") return index + 1;
  if (current !== "\r") return null;
  if (index + 1 < value.length) {
    return value[index + 1] === "\n" ? index + 2 : index + 1;
  }
  return final ? index + 1 : null;
}

const CODEX_TERMINAL_TYPE_HINTS = [
  '"response.completed"',
  '"response.done"',
  '"response.failed"',
  '"response.incomplete"',
  '"response.error"',
  '"error"',
] as const;

/**
 * Parse terminal blocks and completed output items (retaining only a progress
 * boolean). Ordinary deltas pass without object allocation; failure terminals throw before the
 * model can mistake them for an ordinary response_done event.
 */
function inspectCodexSseBlock(
  block: string,
  source: Response,
  onSemanticTerminal?: (phase: "completed" | "failed", providerTerminal?: boolean) => void,
  onOutput?: (output: unknown) => void,
): boolean {
  const lines = block.split(/\r\n|\r|\n/);
  const dataStr = lines
    .filter((l) => l.startsWith("data:"))
    .map((l) => l.slice(5).trim())
    .join("\n");
  if (!dataStr || dataStr === "[DONE]") {
    return false;
  }
  if (
    !dataStr.includes('"response.output_item.done"') &&
    !CODEX_TERMINAL_TYPE_HINTS.some((terminalType) => dataStr.includes(terminalType))
  ) {
    return false;
  }
  let ev: CodexSseEvent;
  try {
    ev = JSON.parse(dataStr);
  } catch {
    return false;
  }
  const terminal = classifyCodexSseTerminal(ev);
  if (ev.type === "response.output_item.done") onOutput?.([ev.item]);
  if (terminal?.phase === "failed") {
    onSemanticTerminal?.("failed", true);
    throw codexSseFailureError(
      source,
      terminal.rawError,
      terminal.fallbackCode,
      terminal.fallbackMessage,
      {
        eventType: ev.type,
        responseId: ev.response?.id,
        responseStatus: ev.response?.status,
      },
    );
  }
  if (terminal?.phase === "completed") {
    onOutput?.(ev.response?.output);
    onSemanticTerminal?.("completed");
    return true;
  }
  return false;
}
