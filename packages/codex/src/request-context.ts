// Per-request Codex context, carried via AsyncLocalStorage.
//
// The runtime caches one OpenAI client per provider id (process-wide), so the
// per-workspace token must NOT be baked into the client. Instead the worker sets
// this context around the model run, and codexSubscriptionFetch reads it at call
// time — one cached client, correct per-workspace token, no cross-tenant leak.

import { AsyncLocalStorage } from "node:async_hooks";
import type { StreamTimeoutEvidence } from "@opengeni/network/stream-progress";
import type { CodexRequestTransport } from "./responses-websocket";

export type CodexTokenSnapshot = {
  accessToken: string;
  chatgptAccountId: string | null;
  isFedramp: boolean;
};

/**
 * Multi-account P4 (Part A): a full usage snapshot scraped FOR FREE from the
 * `x-codex-primary-*` / `x-codex-secondary-*` response headers when BOTH slots
 * identify their durations. Untyped headers are ignored rather than mislabeled;
 * /wham/usage remains authoritative. parseCodexUsageHeaders returns this only
 * when both windows parse, so a write is always a full 5-column snapshot.
 * Shape mirrors db's CodexAccountUsageSnapshot: a partial read is filtered to
 * null upstream, never half-written; missing reset timestamps remain unknown.
 */
export type CodexUsageHeaderSnapshot = {
  primaryUsedPercent: number;
  primaryResetAt: Date | null;
  secondaryUsedPercent: number;
  secondaryResetAt: Date | null;
  checkedAt: Date;
};

/**
 * Every usage window a Codex response reported, whether or not its duration
 * identifies it as the 5-hour or weekly window. Credit admission needs only
 * whether one is used up, so this also covers responses that cannot become a
 * `CodexUsageHeaderSnapshot`, such as a weekly-only account's (one identified
 * window). It is never cached as labeled windows.
 */
export type CodexReportedUsage = {
  windows: Array<{ usedPercent: number; resetAt: Date | null }>;
  checkedAt: Date;
};

export type CodexResponseTimeoutClass =
  | "connect"
  | "headers"
  | "idle_stream"
  | "progress_stream"
  | "whole_request";

export type CodexResponseTimeoutPolicy = {
  /** Maximum wait for response headers, including DNS/TCP/TLS establishment. */
  headersTimeoutMs: number;
  /** Maximum silence between response-body chunks after headers arrive. */
  streamIdleTimeoutMs: number;
  /**
   * Maximum wait on a WebSocket response, after its first event, for the next
   * event carrying model output (a content delta, a finished output item or
   * the end of the response). Status, structural and unknown events reset
   * only the silence bound above, not this one. HTTP SSE responses carry their
   * keepalive in band and keep only the silence bound. Never shorter than
   * `streamIdleTimeoutMs`.
   */
  streamProgressTimeoutMs: number;
  /** Maximum wall time for one logical Responses request. */
  wholeRequestTimeoutMs: number;
  /**
   * Reserved compatibility field. It is currently normalized to zero because
   * an absent response does not prove that the provider never accepted a
   * request, so automatic replay is not safe without an operation receipt.
   */
  noByteRetries: number;
  retryBackoffMs: number;
};

export type CodexModelRequestEvent = {
  requestId: string;
  transportAttempt: number;
  phase: "started" | "headers" | "first_byte" | "completed" | "failed" | "timed_out";
  model?: string;
  durationMs: number;
  /** Request audit start to actual transport dispatch, excluding provider time. */
  dispatchDelayMs?: number;
  responseObserved: boolean;
  timeoutPolicy: CodexResponseTimeoutPolicy;
  timeoutClass?: CodexResponseTimeoutClass;
  /** On a stream timeout: what the stream sent before it stalled. */
  streamEvidence?: StreamTimeoutEvidence;
  providerRequestId?: string;
  status?: number;
  willRetry?: boolean;
  /** Content-free failure metadata; each optional string is at most 64 characters. */
  failureCause?: {
    kind: "caller_abort" | "transport_error" | "stream_reset" | "consumer_cancel";
    errorName?: string;
    errorCode?: string;
    abortReasonName?: string;
    /** What the provider's failure event inside the stream said. */
    provider?: CodexTerminalDiagnostics;
  };
  /** Only true for a successful response with substantive assistant/tool output. */
  meaningfulOutput?: boolean;
  /** How the request was carried; reported once its response headers arrive. */
  transport?: CodexRequestTransport;
};

/** One of the provider's content filters that stopped a response. Names only. */
export type CodexModerationBlock = {
  /** The part it stopped, for example `prompt` or `tool_call`. */
  part: string;
  filter: string;
  categories?: string[];
};

/** Content-free facts of a failure event; its message is never copied here. */
export type CodexTerminalDiagnostics = {
  eventType?: string;
  errorType?: string;
  /** Present only when the provider sent a code of its own. */
  errorCode?: string;
  errorParam?: string;
  responseId?: string;
  /** Absent when the stream carried no filter results; empty when none blocked. */
  moderationBlocks?: CodexModerationBlock[];
};

export type CodexRequestOpaqueArtifacts = {
  requestId: string;
  fingerprints: readonly string[];
};

/**
 * Durable execution fence invoked immediately before a provider request is
 * dispatched. Errors are intentionally not classified here: the owning worker
 * must receive typed lease-loss failures unchanged.
 */
export type CodexProviderRequestIdentity = { requestId: string; transportAttempt: number };

export type CodexProviderRequestSettlement = CodexProviderRequestIdentity & {
  /** Transport evidence only; response_received is NOT a durable history checkpoint. */
  outcome: "response_received" | "refused" | "unknown";
};

// The optional argument preserves credit-admission consumers (notably images)
// which do not dispatch through the Responses transport and own their own fence.
export type CodexBeforeProviderDispatch = (
  request?: CodexProviderRequestIdentity,
) => Promise<void> | void;

export type CodexRequestPreparationPhase =
  | "transport_entry"
  | "credential_ready"
  | "wire_request_ready";

export type CodexRequestContext = {
  clientVersion: string;
  /** Actual session identity; also the legacy affinity fallback. */
  sessionId?: string;
  /**
   * Stable cache-sharing cohort, sent as the Codex Responses `session_id`
   * header, including WebSocket warm-up. Independent of session identity,
   * body prompt_cache_key and conversation-scoped socket/continuation state.
   * A familiar prefix can then be reused by a new session in the same cohort.
   * This is an affinity hint, not a guarantee against eviction or overflow.
   */
  cacheAffinityKey?: string;
  /** Worker-supplied: proactive refresh + single-flight + db persist. */
  getToken: () => Promise<CodexTokenSnapshot>;
  /** Forced refresh used for the 401 retry. */
  refresh: () => Promise<CodexTokenSnapshot>;
  /** Model-slug resolver (longest-prefix against the live catalog). */
  resolveModel: (slug: string) => string;
  /**
   * Multi-account P4 (Part A): fire-and-forget usage-header sink. Called by
   * codexSubscriptionFetch on EVERY response (sync, non-throwing, never awaited)
   * with a duration-identified full-window snapshot. The worker records the latest into the
   * P2 usage cache once per turn in its `finally` — packages/codex stays db-free.
   */
  onUsageHeaders?: (snapshot: CodexUsageHeaderSnapshot) => void;
  /** Awaited best-effort sink for every actual reading, independently of latest-only caches. */
  persistUsageHeaders?: (snapshot: CodexUsageHeaderSnapshot) => Promise<void>;
  /**
   * Sync, non-throwing sink for every response that reports any usage window,
   * identified or not. Request-boundary credit admission observes this.
   */
  onReportedUsage?: (usage: CodexReportedUsage) => void;
  /** Optional per-run override, primarily for deterministic transport tests. */
  responseTimeoutPolicy?: Partial<CodexResponseTimeoutPolicy>;
  /**
   * Synchronous, best-effort diagnostics for the request lifecycle. This hook
   * runs before the durable audit sink and MUST remain non-blocking: a throw is
   * swallowed by the transport and it must never receive request bodies/auth.
   */
  onModelRequestDiagnostic?: (event: CodexModelRequestEvent) => void;
  /** Bounded synchronous checkpoints for pre-network request preparation. */
  onRequestPreparationDiagnostic?: (phase: CodexRequestPreparationPhase) => void;
  /** Worker-owned durable audit sink; payloads never contain request bodies or auth. */
  onModelRequestEvent?: (event: CodexModelRequestEvent) => Promise<void> | void;
  /** Exact opaque artifacts on the normalized wire request, never their ciphertext. */
  onRequestOpaqueArtifacts?: (artifacts: CodexRequestOpaqueArtifacts) => void;
  /**
   * Durable execution fence. Runs after request preparation and audit, and
   * immediately before each actual provider dispatch, including auth retries.
   */
  beforeProviderDispatch?: CodexBeforeProviderDispatch;
  /** Independent of audit delivery. Unknown never proves physical quiescence. */
  onProviderRequestSettled?: (request: CodexProviderRequestSettlement) => Promise<void> | void;
  /** Stable request identity supplied by the owning durable execution. */
  nextRequestId?: () => string;
  /**
   * Optional Codex beta feature flags advertised as `x-codex-beta-features`
   * (comma-separated). Used for remote compaction v2 (`remote_compaction_v2`).
   */
  betaFeatures?: readonly string[];
  /**
   * Optional turn analytics / routing metadata sent as `x-codex-turn-metadata`
   * (JSON). Body `metadata` is stripped by normalize — never put request_kind there.
   */
  turnMetadata?: Record<string, unknown>;
  /**
   * The turn's sticky-routing token. Give each turn its own (see
   * {@link createCodexTurnState}); requests outside the turn, such as session
   * titles, leave it out.
   */
  turnState?: CodexTurnState;
};

/**
 * The backend's sticky-routing token for one turn. The turn's first response
 * returns it in `x-codex-turn-state` (a response header over HTTP, the
 * `codex.response.metadata` event over the WebSocket), and every later request
 * of the turn sends it back. That keeps a request that leaves the turn's
 * WebSocket, such as remote compaction or an HTTP fallback, on the backend that
 * holds the turn's prompt cache. It belongs to the account that issued it and
 * never crosses turns.
 */
export type CodexTurnState = {
  current: { token: string; accountId: string | null } | null;
};

export const CODEX_TURN_STATE_HEADER = "x-codex-turn-state";

export function createCodexTurnState(): CodexTurnState {
  return { current: null };
}

export const codexRequestStorage = new AsyncLocalStorage<CodexRequestContext>();

/** Nest a Codex ALS scope with header overrides (e.g. remote compaction v2). */
export function withCodexRequestOverrides<T>(
  overrides: Pick<CodexRequestContext, "betaFeatures" | "turnMetadata">,
  fn: () => T,
): T {
  const current = codexRequestStorage.getStore();
  if (!current) return fn();
  return codexRequestStorage.run({ ...current, ...overrides }, fn);
}
