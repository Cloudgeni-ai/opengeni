import type { OpenGeniReadRetryOptions } from "../read-retry";

/**
 * Web-standard fetch response accepted by the SDK.
 *
 * The project global `Response` type includes Bun's non-standard `textStream()`
 * method and the newer `bytes()` method. Fetch implementations such as Expo do
 * not necessarily provide either member, and the SDK does not use them, so
 * they must not be part of the adapter boundary.
 */
export type FetchResponse = Omit<Response, "bytes" | "clone" | "textStream"> & {
  clone(): FetchResponse;
};

export type FetchLike = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<FetchResponse>;

export type OpenGeniClientOptions = {
  /** Explicit compatibility for an API predating targeted tool calls. No automatic downgrade. */
  toolGatewayMode?: "target" | "catalog";
  /** Base URL of the Opengeni API, e.g. `https://api.example.com`. */
  baseUrl: string;
  /** Opengeni API key, sent as `Authorization: Bearer <apiKey>`. */
  apiKey?: string;
  /** Extra headers (static or computed per request) merged into every call. */
  headers?: Record<string, string> | (() => Record<string, string>);
  /** Custom fetch implementation. Defaults to the global `fetch`. */
  fetch?: FetchLike;
  /**
   * Optional causal clock for shared session projection GETs. The selected
   * request generation is retained for observers that join after launch.
   */
  beginSharedRead?: (() => number) | undefined;
  /** Positive deadline for interactive session commands. Defaults to 15 seconds. */
  sessionCommandTimeoutMs?: number;
  /**
   * Whether a person's messages carry this device's IANA time zone when the
   * caller does not set `timeZone` itself, so the agent sees their local time.
   * `"auto"` (the default) does this only in a browser or React Native app,
   * where the device clock belongs to the person typing; servers never
   * attach their own zone. `false` never fills it in. An explicit, valid
   * `timeZone` on a message is always sent.
   */
  messageTimeZone?: "auto" | false | undefined;
  /**
   * How this client treats an API that advertises a different
   * `x-opengeni-api-contract` revision.
   *
   * - `"strict"`: fail with `OpenGeniApiContractMismatchError` so a browser
   *   page served alongside the API can reload onto the matching bundle.
   * - `"compatible"`: keep working. Within a major release train the API is
   *   additive (see the compatibility policy), and the API admits bearer
   *   (API key / delegated token) mutations from older SDK revisions, so a
   *   backend pinned to an older SDK is not broken by every deployment.
   *
   * Defaults to `"strict"` in a browser client without an `apiKey`, and to
   * `"compatible"` everywhere else.
   */
  apiContract?: "strict" | "compatible" | undefined;
  /**
   * Bounded quiet retry for safe JSON reads (`GET`/`HEAD`) that fail
   * transiently: a transport error or a 502, 503 or 504 (honoring
   * `Retry-After`). This rides out API rolling deploys and short network
   * blips. Mutations are never retried. On by default (4 attempts within
   * 5 seconds); pass `false` to turn it off or options to tune it.
   */
  readRetry?: OpenGeniReadRetryOptions | false | undefined;
};

export function defaultApiContractMode(options: OpenGeniClientOptions): "strict" | "compatible" {
  if (options.apiContract) return options.apiContract;
  const browser = typeof window !== "undefined" && typeof document !== "undefined";
  return browser && !options.apiKey ? "strict" : "compatible";
}

/** A browser page or React Native app, where the device clock is the person's own. */
export function runsOnPersonsDevice(): boolean {
  if (typeof window !== "undefined" && typeof document !== "undefined") return true;
  const nav = (globalThis as { navigator?: { product?: unknown } }).navigator;
  return nav?.product === "ReactNative";
}

/** Per-request cancellation for operations whose caller owns an AbortSignal. */
export type OpenGeniRequestOptions = {
  signal?: AbortSignal | undefined;
  timeoutMs?: number | undefined;
  /** Opt-in void response handling for focused helpers using the shared transport. */
  responseType?: "json" | "void";
  /**
   * Let the request finish after the page that sent it is closed or reloaded
   * (`fetch`'s `keepalive`). Browsers allow this only for small requests, so a
   * larger one is sent as an ordinary request.
   */
  keepalive?: boolean | undefined;
};

export type SharedSessionReadOptions = {
  /**
   * Observe the selected shared network GET's actual start. A caller joining
   * an already-started request receives its retained generation when the
   * client has a `beginSharedRead` clock.
   */
  onRequestStart?: ((readGeneration?: number) => void) | undefined;
  /**
   * Stop this caller's interest in the shared read. The native request is
   * aborted only after every caller that joined the same generation has
   * stopped waiting for it.
   */
  signal?: AbortSignal | undefined;
};

export type GetSessionOptions = SharedSessionReadOptions & {
  /**
   * Require a network read generation that starts no earlier than this call.
   * Concurrent callers targeting the same successor generation still share it.
   */
  fresh?: boolean;
};

export type GetSessionLineageOptions = SharedSessionReadOptions;
