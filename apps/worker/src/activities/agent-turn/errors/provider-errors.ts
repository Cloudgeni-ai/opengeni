import {
  AntigravitySubscriptionReloginRequired,
  antigravityQuotaResetAt,
  isAntigravitySubscriptionTransportError,
} from "@opengeni/antigravity-subscription";
import { CodexStreamingTerminalError, isCodexTransportError } from "@opengeni/codex";
import { errorMessage } from "@opengeni/contracts/values";
import { AntigravityReloginRequired, CursorReloginRequired } from "@opengeni/db";
import type { ProviderAccountRefusal } from "@opengeni/observability";
import {
  AnthropicProviderRejection,
  AnthropicRequestError,
  cursorAccountRefusal,
  type ProviderQuotaExhaustion,
  ToolCallError,
  classifyMcpTransportTimeout,
  classifyModelProviderFailure,
  classifyProviderAccountRefusalError,
  classifyProviderQuotaError,
  isFirstPartyMcpSetupUnavailableError,
  isMcpServiceUnavailableError,
  isTransientModelProviderFailure,
  modelProviderHttpStatus,
} from "@opengeni/runtime";
import type { ProviderErrorOutcome } from "@opengeni/subscriptions";
import {
  XaiSubscriptionReloginRequired,
  classifyXaiSubscriptionClientOutdatedError,
  isXaiSubscriptionRateLimitDiagnostic,
  isXaiSubscriptionTransportError,
} from "@opengeni/xai-subscription";
import { APIConnectionTimeoutError } from "openai";
import type { ProviderCondition } from "../provider-recovery-copy";
import {
  FIRST_PARTY_MCP_SETUP_UNAVAILABLE_CODE,
  MCP_SERVICE_UNAVAILABLE_RECOVERY_CODE,
  PROVIDER_OVERLOAD_RECOVERY_CODE,
  PROVIDER_UNREACHABLE_RECOVERY_CODE,
} from "../provider-recovery-policy";
import { causeChain, findInCauseChain, structuredRecoveryCauseGraph } from "./causes";

export function isProviderCondition(value: unknown): value is ProviderCondition {
  return (
    value === "overloaded" ||
    value === "unavailable" ||
    value === "unresponsive" ||
    value === "rate_limited" ||
    value === "blocked"
  );
}

/**
 * OpenAI ended a Codex answer it had already begun with a bare "Request
 * blocked." and no reason. The same request often passes when sent again, so
 * it stays a retryable failure; only the text people see differs.
 */
export function isCodexAnswerBlockedError(error: unknown): boolean {
  const terminal = findInCauseChain(error, CodexStreamingTerminalError);
  return (
    terminal !== null &&
    terminal.type === "invalid_request_error" &&
    terminal.message.trim() === "Request blocked."
  );
}

export function headerValue(headers: unknown, name: string): string | null {
  if (!headers || typeof headers !== "object") return null;
  const getter = (headers as { get?: unknown }).get;
  if (typeof getter === "function") {
    const value = getter.call(headers, name);
    return typeof value === "string" ? value : null;
  }
  const target = name.toLowerCase();
  const entry = Object.entries(headers as Record<string, unknown>).find(
    ([key, value]) => key.toLowerCase() === target && typeof value === "string",
  );
  return typeof entry?.[1] === "string" ? entry[1] : null;
}

/** Read a provider Retry-After hint without retaining response headers/body. */
export function providerRetryAfterMs(error: unknown, nowMs = Date.now()): number | null {
  let current: unknown = error;
  for (let depth = 0; depth < 6 && current && typeof current === "object"; depth += 1) {
    const value = current as Record<string, unknown>;
    const body =
      value.error && typeof value.error === "object"
        ? (value.error as Record<string, unknown>)
        : null;
    const milliseconds = Number(
      headerValue(value.headers, "retry-after-ms") ??
        headerValue(value.responseHeaders, "retry-after-ms") ??
        headerValue(body?.headers, "retry-after-ms") ??
        undefined,
    );
    if (Number.isFinite(milliseconds) && milliseconds > 0) return Math.ceil(milliseconds);
    const directSeconds = Number(
      value.retry_after_seconds ?? body?.retry_after_seconds ?? value.retryAfterSeconds,
    );
    const header =
      headerValue(value.headers, "retry-after") ??
      headerValue(value.responseHeaders, "retry-after") ??
      headerValue(body?.headers, "retry-after");
    const headerSeconds = header === null ? Number.NaN : Number(header);
    const headerDate =
      header !== null && !Number.isFinite(headerSeconds) ? Date.parse(header) : Number.NaN;
    const seconds = Number.isFinite(directSeconds)
      ? directSeconds
      : Number.isFinite(headerSeconds)
        ? headerSeconds
        : Number.isFinite(headerDate)
          ? Math.max(0, (headerDate - nowMs) / 1_000)
          : Number.NaN;
    if (Number.isFinite(seconds) && seconds > 0) return Math.ceil(seconds * 1_000);
    current = value.cause;
  }
  return null;
}

/**
 * The chat model provider's own account refused the request (see
 * `classifyProviderAccountRefusal`). A function tool's provider and the
 * subscription transports, which own their account semantics, never count.
 * Operational attribution only: it changes no retry, copy or recovery.
 */
export function chatModelProviderAccountRefusal(error: unknown): ProviderAccountRefusal | null {
  if (
    isCodexTransportError(error) ||
    isAntigravitySubscriptionTransportError(error) ||
    cursorAccountRefusal(error) !== null ||
    isXaiSubscriptionTransportError(error) ||
    isClaudeSubscriptionTransportError(error) ||
    isFunctionToolProviderFailure(error)
  ) {
    return null;
  }
  return classifyProviderAccountRefusalError(error);
}

export function classifyContextWindowOverflowError(
  error: unknown,
): { message: string; code?: string; detail?: string } | null {
  // A tool's own provider says nothing about the size of the chat's request.
  if (isFunctionToolProviderFailure(error)) return null;
  const failure = classifyModelProviderFailure(error);
  if (failure?.failureClass !== "context_overflow") return null;
  const message = errorMessage(error);
  return {
    message,
    ...(failure.code ? { code: failure.code } : {}),
    ...(failure.detail && failure.detail !== message ? { detail: failure.detail } : {}),
  };
}

/**
 * Recognize an MCP transport/request timeout that escaped the SDK's per-tool
 * `mcpConfig.errorFunction` boundary. A thrown tool invocation is normally
 * converted to an `{isError:true}` tool output; however, connect/tools-list or
 * next-loop transport work can reject the stream iterator after a prior tool
 * output was already published. That is transient external backpressure, not a
 * terminal session error. The MCP boundary decides what is an MCP timeout.
 */
export function classifyMcpTransportTimeoutError(
  error: unknown,
): { message: string; detail?: string } | null {
  const timeout = classifyMcpTransportTimeout(error);
  if (!timeout) return null;
  const message = errorMessage(error);
  return {
    message,
    ...(timeout.evidence && timeout.evidence !== message ? { detail: timeout.evidence } : {}),
  };
}

export function providerSafetyRefusalDiagnostic(error: unknown): string | undefined {
  const failure = classifyModelProviderFailure(error);
  return failure?.failureClass === "safety_refusal" ? failure.detail : undefined;
}

export function isProviderSafetyRefusal(error: unknown): boolean {
  return providerSafetyRefusalDiagnostic(error) !== undefined;
}

export const providerHttpStatus = modelProviderHttpStatus;

/**
 * A fetch-layer timeout: the runtime's DOMException `TimeoutError` (message
 * "The operation timed out."), possibly wrapped by SDK/runner `cause` chains.
 * The OpenAI SDK replaces that fetch timeout with its own statusless
 * `APIConnectionTimeoutError` ("Request timed out.") and drops the original as
 * `cause`, so the SDK class is matched too (by class, never by its bare text,
 * which has no provider provenance). Confirmed Codex turns opt out of that
 * match: their SDK timeouts keep the Codex fail-closed policy however wrapped.
 * Explicit cancellation (`AbortError`) is deliberately not matched.
 */
export function isTransportTimeoutError(
  error: unknown,
  options: { matchSdkRequestTimeout?: boolean } = {},
): boolean {
  const matchSdkRequestTimeout = options.matchSdkRequestTimeout !== false;
  let current: unknown = error;
  const seen = new Set<unknown>();
  for (let depth = 0; depth < 8 && current && typeof current === "object"; depth += 1) {
    if (seen.has(current)) break;
    seen.add(current);
    const value = current as { name?: unknown; message?: unknown; cause?: unknown };
    if (value.name === "TimeoutError" || value.message === "The operation timed out.") {
      return true;
    }
    if (
      matchSdkRequestTimeout &&
      (current instanceof APIConnectionTimeoutError || value.name === "APIConnectionTimeoutError")
    ) {
      return true;
    }
    current = value.cause;
  }
  return false;
}

/**
 * Whether a later request can clear this failure by itself: a provider fault,
 * a request the provider timed out before answering, or a connection that
 * could not open or dropped. The provider boundary decides the class; a real
 * HTTP status is authoritative there.
 */
export function isTransientProviderError(error: unknown): boolean {
  return isTransientModelProviderFailure(classifyModelProviderFailure(error));
}

/**
 * Recognize an exhausted API-key provider quota (a daily or monthly allowance,
 * a free-tier day cap, or an account out of credits) as distinct from an
 * ordinary per-minute rate limit. Retrying within the bounded same-turn budget
 * cannot succeed, so the turn fails promptly instead. Subscription transports
 * own their quota semantics through credential rotation and durable capacity
 * waits, so a subscription transport error never classifies here.
 */
export function classifyProviderQuotaExhaustionError(
  error: unknown,
): ProviderQuotaExhaustion | null {
  if (
    isCodexTransportError(error) ||
    isAntigravitySubscriptionTransportError(error) ||
    cursorAccountRefusal(error) !== null ||
    isXaiSubscriptionTransportError(error) ||
    isClaudeSubscriptionTransportError(error) ||
    isFunctionToolProviderFailure(error)
  )
    return null;
  // The same reader the OpenAI SDK retry veto uses, so the two never disagree.
  return classifyProviderQuotaError(error);
}

/**
 * An error a function tool threw out of its own provider call (an image
 * gateway, a speech API) is evidence about that tool's provider, never about
 * the chat model's account: its 402 or 429 must not read as the chat model
 * being out of credits or rate limited. Subscription transports keep their
 * own semantics, since a subscription tool shares the chat model's account.
 */
export function isFunctionToolProviderFailure(error: unknown): boolean {
  if (
    isCodexTransportError(error) ||
    isXaiSubscriptionTransportError(error) ||
    isClaudeSubscriptionTransportError(error)
  ) {
    return false;
  }
  const graph = structuredRecoveryCauseGraph(error);
  return graph !== null && [...graph.keys()].some((node) => node instanceof ToolCallError);
}

/** A refusal raised by a Claude subscription (OAuth) transport, at any wrapper depth. */
export function isClaudeSubscriptionTransportError(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 6 && current instanceof Error; depth++) {
    if (
      (current instanceof AnthropicRequestError && current.subscription) ||
      (current instanceof AnthropicProviderRejection && current.subscriptionHttpPermissionRefusal)
    )
      return true;
    current = current.cause;
  }
  return false;
}

/** Only a credential refresh or our own marked transport may affect the
 * account. A tool, MCP server or other provider can return the same status. */
export function classifyAntigravityProviderError(error: unknown): ProviderErrorOutcome | null {
  for (const cause of causeChain(error)) {
    // No function tool runs on the Antigravity subscription.
    if (cause instanceof ToolCallError) return null;
    if (
      cause instanceof AntigravitySubscriptionReloginRequired ||
      cause instanceof AntigravityReloginRequired
    )
      return { kind: "unauthorized" };
  }
  if (!isAntigravitySubscriptionTransportError(error) || isProviderSafetyRefusal(error))
    return null;
  switch (providerHttpStatus(error)) {
    case 401:
      return { kind: "unauthorized" };
    case 403:
      return { kind: "forbidden" };
    case 429: {
      const retryAfterMs = providerRetryAfterMs(error);
      // Without a retry time, the reset of the spent Gemini bucket in the
      // turn's own quota summary ends the hold, not the fallback hour.
      return classifyProviderQuotaError(error)
        ? {
            kind: "exhausted",
            resetAt:
              retryAfterMs === null ? antigravityQuotaResetAt(error) : Date.now() + retryAfterMs,
          }
        : { kind: "rate_limited", retryAfterMs };
    }
    default:
      return null;
  }
}

/** Only the account's own refusal counts: a tool can return the same status,
 * and so can the service that runs Cursor. A plan has one allowance for
 * Cursor's own models and one for other makers', so a spent one rests only the
 * model that was refused. */
export function classifyCursorProviderError(
  error: unknown,
  modelId?: string,
): ProviderErrorOutcome | null {
  for (const cause of causeChain(error)) {
    if (cause instanceof ToolCallError) return null;
    if (cause instanceof CursorReloginRequired) return { kind: "unauthorized" };
  }
  const retryAfterMs = providerRetryAfterMs(error);
  switch (cursorAccountRefusal(error)) {
    case "sign_in":
      return { kind: "unauthorized" };
    case "limit":
      return {
        kind: "exhausted",
        resetAt: retryAfterMs === null ? null : Date.now() + retryAfterMs,
        ...(modelId ? { modelId } : {}),
      };
    case "busy":
      // Cursor also answers this when only other makers' models are spent, so
      // it must not hold back the account's other models.
      return { kind: "rate_limited", retryAfterMs, ...(modelId ? { modelId } : {}) };
    default:
      return null;
  }
}

/**
 * SuperGrok's classification of a failed model request as a shared provider
 * outcome (the adapter's `classifyError`, SuperGrok track X1b): a refresh
 * relogin or a marked 401 is `unauthorized`, a marked 403 `forbidden`, and a
 * marked 429 or HTTP 200 SSE capacity terminal `rate_limited` with the
 * provider's retry time (null when it gave none: the adapter's fallback
 * applies). Anything else, a provider safety refusal included, is null: not
 * a refusal of the account.
 */
export function classifyXaiProviderError(error: unknown): ProviderErrorOutcome | null {
  if (isProviderSafetyRefusal(error)) return null;
  // An outdated Opengeni client is a platform release fault, not the
  // account's: it must never mark the account unauthorized or forbidden.
  if (classifyXaiSubscriptionClientOutdatedError(error)) return null;
  let relogin: unknown = error;
  for (let depth = 0; depth < 6 && relogin && typeof relogin === "object"; depth += 1) {
    if (relogin instanceof XaiSubscriptionReloginRequired) {
      return { kind: "unauthorized" };
    }
    relogin = (relogin as Record<string, unknown>).cause;
  }
  if (!isXaiSubscriptionTransportError(error)) return null;
  let current: unknown = error;
  for (let depth = 0; depth < 6 && current && typeof current === "object"; depth += 1) {
    const value = current as Record<string, unknown>;
    const body =
      value.error && typeof value.error === "object"
        ? (value.error as Record<string, unknown>)
        : null;
    const status = Number(value.status ?? value.statusCode ?? body?.status ?? body?.statusCode);
    const code = String(value.code ?? body?.code ?? "").toLowerCase();
    if (status === 401 || code === "unauthorized" || code === "invalid_token") {
      return { kind: "unauthorized" };
    }
    if (status === 403) {
      return { kind: "forbidden" };
    }
    const message = String(value.message ?? body?.message ?? "");
    if (
      isXaiSubscriptionRateLimitDiagnostic({
        code,
        message,
        status: Number.isInteger(status) ? status : null,
      })
    ) {
      return { kind: "rate_limited", retryAfterMs: providerRetryAfterMs(error) };
    }
    current = value.cause;
  }
  return null;
}

export function anthropicRequestDiagnostic(error: unknown): AnthropicRequestError | undefined {
  if (error instanceof AnthropicRequestError) return error;
  return error instanceof Error && error.cause instanceof AnthropicRequestError
    ? error.cause
    : undefined;
}

/** A provider fault the provider boundary saw as an overload (HTTP 529, `overloaded_error`, its own wording). */
export function isProviderOverloadError(error: unknown): boolean {
  const failure = classifyModelProviderFailure(error);
  return failure?.failureClass === "unavailable" && failure.overloaded === true;
}

/**
 * A retryable model failure whose endpoint could not be reached at all. This
 * is the one failure where the worker's own connectivity, not the error,
 * decides the recovery: a machine that is offline waits for its connection,
 * while an online machine that cannot reach one endpoint has a provider or
 * configuration fault and keeps the short budget.
 */
export function isProviderUnreachableFailure(
  error: unknown,
  failure: { code?: string; retryable?: boolean; timeoutClass?: string },
): boolean {
  return (
    (failure.code === "provider_unavailable" ||
      failure.code === "upstream_connectivity_unavailable") &&
    failure.retryable === true &&
    !failure.timeoutClass &&
    !isFunctionToolProviderFailure(error) &&
    providerHttpStatus(error) === undefined &&
    // A wrapper (a checkpoint request, for example) keeps the class of its
    // own evidence; the unreachable request may be its cause.
    causeChain(error).some(
      (node) => classifyModelProviderFailure(node)?.failureClass === "unreachable",
    )
  );
}

/** Retry authority must not depend on the looser presentation-only overload label. */
export function providerRecoveryCode(
  error: unknown,
  failure: { code?: string; retryable?: boolean; timeoutClass?: string },
  /** The worker's own connectivity when the failure is an unreachable endpoint. */
  connectivity: { workerOffline?: boolean } = {},
): string | undefined {
  if (
    failure.code === "mcp_transport_unavailable" &&
    failure.retryable &&
    isFirstPartyMcpSetupUnavailableError(error)
  ) {
    return FIRST_PARTY_MCP_SETUP_UNAVAILABLE_CODE;
  }
  if (
    failure.code === "mcp_transport_unavailable" &&
    failure.retryable &&
    isMcpServiceUnavailableError(error)
  ) {
    return MCP_SERVICE_UNAVAILABLE_RECOVERY_CODE;
  }
  if (connectivity.workerOffline === true && isProviderUnreachableFailure(error, failure)) {
    return PROVIDER_UNREACHABLE_RECOVERY_CODE;
  }
  if (failure.code !== "provider_unavailable" || !failure.retryable) return failure.code;
  const status = providerHttpStatus(error);
  let current = error;
  const seen = new Set<unknown>();
  for (let depth = 0; depth < 6 && current && typeof current === "object"; depth += 1) {
    if (seen.has(current)) break;
    seen.add(current);
    if (
      current instanceof AnthropicRequestError &&
      status !== undefined &&
      status >= 500 &&
      status < 600 &&
      (status === 529 || current.errorType === "overloaded_error")
    ) {
      return PROVIDER_OVERLOAD_RECOVERY_CODE;
    }
    current = (current as { cause?: unknown }).cause;
  }
  return failure.code;
}
