import { version as sdkVersion } from "../../package.json";
import { domException } from "../dom-compat";
import { OpenGeniApiError } from "../errors";
import {
  type ReadRetryPolicy,
  abortableReadRetryDelay,
  isSafeReadMethod,
  isTransientGatewayStatus,
  isTransientRequestError,
  markTransportFailure,
  parseRetryAfterMs,
  readRetryDelayMs,
  resolveReadRetryPolicy,
} from "../read-retry";
import { SESSION_SEQUENCE_HEADER, recordObservedSessionSequence } from "../session-sequence";
import {
  OPENGENI_API_CONTRACT_HEADER,
  OPENGENI_API_CONTRACT_REVISION,
  OPENGENI_CORRELATION_HEADER,
  OPENGENI_SDK_VERSION_HEADER,
  OPENGENI_SESSION_CHAT_ACCEPT,
  type SessionResponseMode,
} from "../types";
import {
  type FetchLike,
  type FetchResponse,
  type GetSessionOptions,
  type OpenGeniClientOptions,
  type OpenGeniRequestOptions,
  defaultApiContractMode,
} from "./options";
import {
  apiErrorFromResponse,
  assertApiContractResponse,
  assertJsonResponse,
  awaitWithAbort,
  cancelResponseBody,
  fitsKeepalive,
  isMutationMethod,
  mutationTransportError,
  requestAbortSignal,
} from "./responses";

/** What one safe-read attempt observed, for the retry decision. */
type ReadAttemptOutcome = {
  /** `fetch` or the response body rejected (reset connection, HTTP/2 error, ...). */
  transportFailure: boolean;
  /** A real 502, 503 or 504 response. */
  gatewayFailure: boolean;
  retryAfterMs: number | null;
};

type SingleFlightReadEntry = {
  controller: AbortController;
  consumers: number;
  generation: number;
  promise: Promise<unknown>;
  resolve: (value: unknown) => void;
  reject: (reason?: unknown) => void;
  started: boolean;
  stamp?: number | undefined;
  listeners: Set<(readGeneration?: number) => void>;
};

function createSingleFlightReadEntry(
  generation: number,
  onRequestStart?: (readGeneration?: number) => void,
): SingleFlightReadEntry {
  let resolve!: (value: unknown) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<unknown>((entryResolve, entryReject) => {
    resolve = entryResolve;
    reject = entryReject;
  });
  return {
    controller: new AbortController(),
    consumers: 0,
    generation,
    promise,
    resolve,
    reject,
    started: false,
    listeners: new Set(onRequestStart ? [onRequestStart] : []),
  };
}

/** Sends requests for every API area: base URL, headers, retries, shared reads and errors. @internal */
export class ApiTransport {
  protected sessionResponse: SessionResponseMode = "full";
  protected externalActorHeader?: string;
  protected serviceInitiatorHeader?: string | undefined;
  protected serviceContextHeader?: string | undefined;
  protected readonly baseUrl: string;
  protected readonly options: OpenGeniClientOptions;
  protected readonly fetchImpl: FetchLike;
  protected readonly sessionCommandTimeoutMs: number;
  protected readonly apiContractStrict: boolean;
  protected readonly readRetryPolicy: ReadRetryPolicy | null;
  private readonly active = new Map<string, SingleFlightReadEntry>();
  private readonly generations = new Map<string, number>();
  private readonly queued = new Map<string, SingleFlightReadEntry>();
  protected warnedMissingResponseHeaders = false;

  constructor(options: OpenGeniClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.options = options;
    // Bind lazily so environments that polyfill fetch after module load work.
    this.fetchImpl = options.fetch ?? ((input, init) => fetch(input, init));
    const sessionCommandTimeoutMs = options.sessionCommandTimeoutMs ?? 15_000;
    if (!Number.isFinite(sessionCommandTimeoutMs) || sessionCommandTimeoutMs <= 0) {
      throw new RangeError("sessionCommandTimeoutMs must be a finite positive number");
    }
    this.sessionCommandTimeoutMs = sessionCommandTimeoutMs;
    this.apiContractStrict = defaultApiContractMode(options) === "strict";
    this.readRetryPolicy = resolveReadRetryPolicy(options.readRetry);
  }

  protected sharedRead<T>(
    key: string,
    read: (signal: AbortSignal) => Promise<T>,
    options: GetSessionOptions = {},
  ): Promise<T> {
    if (options.signal?.aborted) {
      return Promise.reject(options.signal.reason ?? domException("Request aborted", "AbortError"));
    }
    const existing = this.active.get(key);
    if (existing) {
      if (!options.fresh) {
        this.observeRead(existing, options.onRequestStart);
        return this.consumeSharedRead(key, existing, options.signal);
      }
      const requiredGeneration = existing.generation + 1;
      const queued = this.queued.get(key);
      if (queued && queued.generation >= requiredGeneration) {
        this.observeRead(queued, options.onRequestStart);
        return this.consumeSharedRead(key, queued, options.signal);
      }
      const predecessor = queued?.promise ?? existing.promise;
      return this.queueRead(key, predecessor, requiredGeneration, read, options);
    }
    // The active entry clears in its finally before reactions on its public
    // promise run. During that settlement gap a successor may already be
    // queued but not yet launched; every caller must join that exact successor
    // instead of bypassing it with a competing GET for the same generation.
    const queued = this.queued.get(key);
    if (queued && (!options.fresh || !queued.started)) {
      this.observeRead(queued, options.onRequestStart);
      return this.consumeSharedRead(key, queued, options.signal);
    }
    if (queued) {
      return this.queueRead(key, queued.promise, queued.generation + 1, read, options);
    }
    const generation = (this.generations.get(key) ?? 0) + 1;
    const entry = createSingleFlightReadEntry(generation, options.onRequestStart);
    const consumed = this.consumeSharedRead<T>(key, entry, options.signal);
    this.launchRead(key, entry, read);
    return consumed;
  }

  private queueRead<T>(
    key: string,
    predecessor: Promise<unknown>,
    generation: number,
    read: (signal: AbortSignal) => Promise<T>,
    options: GetSessionOptions,
  ): Promise<T> {
    const entry = createSingleFlightReadEntry(generation, options.onRequestStart);
    const consumed = this.consumeSharedRead<T>(key, entry, options.signal);
    this.queued.set(key, entry);
    const launch = () => this.launchRead(key, entry, read);
    void predecessor.then(launch, launch);
    const clear = () => {
      if (this.queued.get(key) !== entry) return;
      this.queued.delete(key);
      if (!this.active.has(key)) this.generations.delete(key);
    };
    void entry.promise.then(clear, clear);
    return consumed;
  }

  private launchRead<T>(
    key: string,
    entry: SingleFlightReadEntry,
    read: (signal: AbortSignal) => Promise<T>,
  ): void {
    if (entry.controller.signal.aborted) return;
    entry.started = true;
    this.generations.set(key, entry.generation);
    this.active.set(key, entry);
    try {
      entry.stamp = this.options.beginSharedRead?.();
    } catch {
      // Causal metadata cannot cancel or replace the selected network GET.
    }
    for (const listener of entry.listeners) {
      try {
        listener(entry.stamp);
      } catch {
        // Read metadata observers cannot cancel or replace the selected GET.
      }
    }
    entry.listeners.clear();
    const settle = () => {
      if (this.active.get(key) !== entry) return;
      this.active.delete(key);
      if (!this.queued.has(key)) this.generations.delete(key);
    };
    let request: Promise<T>;
    try {
      request = read(entry.controller.signal);
    } catch (error) {
      settle();
      entry.reject(error);
      return;
    }
    void request.then(
      (value) => {
        settle();
        entry.resolve(value);
      },
      (error: unknown) => {
        settle();
        entry.reject(error);
      },
    );
  }

  private consumeSharedRead<T>(
    key: string,
    entry: SingleFlightReadEntry,
    signal: AbortSignal | undefined,
  ): Promise<T> {
    entry.consumers += 1;
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      entry.consumers -= 1;
      if (!signal?.aborted || entry.consumers > 0) return;
      const reason = signal.reason;
      entry.controller.abort(reason);
      if (this.active.get(key) === entry) this.active.delete(key);
      if (this.queued.get(key) === entry) this.queued.delete(key);
      if (!this.active.has(key) && !this.queued.has(key)) this.generations.delete(key);
      entry.reject(reason);
    };
    signal?.addEventListener("abort", release, { once: true });
    const consumed = awaitWithAbort(entry.promise as Promise<T>, signal);
    return consumed.finally(() => {
      signal?.removeEventListener("abort", release);
      release();
    });
  }

  private observeRead(
    entry: SingleFlightReadEntry,
    listener: ((readGeneration?: number) => void) | undefined,
  ): void {
    if (!listener) return;
    if (!entry.started) {
      entry.listeners.add(listener);
      return;
    }
    // Without a client-wide clock there is no launch-time identity to replay;
    // invoking the observer now would fabricate a causally later generation.
    if (entry.stamp === undefined) return;
    try {
      listener(entry.stamp);
    } catch {
      // Read metadata observers cannot cancel or replace the selected GET.
    }
  }

  /** The URL of an API path on this client's base (relative when the base is relative). */
  apiUrl(path: string): string {
    if (!path.startsWith("/")) throw new TypeError("API path must start with /");
    return `${this.baseUrl}${path}`;
  }

  /**
   * A client of the same class that adds `headers` to every request, keeping
   * this client's base URL, fetch, credentials, and actor attribution. Used to
   * scope a surface (for example an artifact viewer) to one host context.
   */
  withHeaders(headers: Readonly<Record<string, string>>): this {
    const extra = { ...headers };
    const base = this.options.headers;
    const Client = this.constructor as new (options: OpenGeniClientOptions) => this;
    const client = new Client({
      ...this.options,
      headers: () => ({
        ...(typeof base === "function" ? base() : base),
        ...extra,
      }),
    });
    if (this.externalActorHeader !== undefined) {
      client.externalActorHeader = this.externalActorHeader;
    }
    client.serviceInitiatorHeader = this.serviceInitiatorHeader;
    client.serviceContextHeader = this.serviceContextHeader;
    client.sessionResponse = this.sessionResponse;
    return client;
  }

  /**
   * Fetch an absolute URL under this client's base URL through its fetch and
   * headers. For transports the SDK builds itself (the editable-artifact live
   * transport), so host authentication stays in one place. A URL outside the
   * base is refused: credentials never leave the configured API.
   */
  async fetchApi(input: string | URL, init: RequestInit = {}): Promise<Response> {
    const origin =
      typeof globalThis.location?.href === "string" ? globalThis.location.href : undefined;
    const base = new URL(this.baseUrl.endsWith("/") ? this.baseUrl : `${this.baseUrl}/`, origin);
    const target = new URL(input, base);
    if (target.origin !== base.origin || !`${target.pathname}/`.startsWith(base.pathname)) {
      throw new TypeError("fetchApi only reaches this client's API base URL");
    }
    const headers = new Headers(init.headers);
    for (const [name, value] of Object.entries(this.headers())) {
      if (!headers.has(name)) headers.set(name, value);
    }
    return (await this.fetchImpl(target.href, {
      ...init,
      headers,
    })) as Response;
  }

  protected headers(correlationId?: string): Record<string, string> {
    const extra =
      typeof this.options.headers === "function" ? this.options.headers() : this.options.headers;
    const headers: Record<string, string> = {
      ...(this.options.apiKey ? { Authorization: `Bearer ${this.options.apiKey}` } : {}),
      ...extra,
      ...(sdkVersion ? { [OPENGENI_SDK_VERSION_HEADER]: sdkVersion } : {}),
      [OPENGENI_API_CONTRACT_HEADER]: OPENGENI_API_CONTRACT_REVISION,
      ...(correlationId ? { [OPENGENI_CORRELATION_HEADER]: correlationId } : {}),
    };
    const headerNames = Object.keys(headers).map((key) => key.toLowerCase());
    const hasUser =
      this.externalActorHeader !== undefined || headerNames.includes("x-opengeni-external-actor");
    const hasService =
      this.serviceInitiatorHeader !== undefined ||
      headerNames.includes("x-opengeni-service-initiator") ||
      headerNames.includes("x-opengeni-service-context");
    if (hasUser && hasService)
      throw new Error("asUser and asService attribution headers are mutually exclusive");
    if (this.externalActorHeader) {
      for (const key of Object.keys(headers)) {
        if (key.toLowerCase() === "x-opengeni-external-actor") delete headers[key];
      }
      headers["x-opengeni-external-actor"] = this.externalActorHeader;
    }
    if (this.serviceInitiatorHeader !== undefined) {
      for (const key of Object.keys(headers)) {
        const name = key.toLowerCase();
        if (name === "x-opengeni-service-initiator" || name === "x-opengeni-service-context")
          delete headers[key];
      }
      headers["x-opengeni-service-initiator"] = this.serviceInitiatorHeader;
      if (this.serviceContextHeader !== undefined)
        headers["x-opengeni-service-context"] = this.serviceContextHeader;
    }
    return headers;
  }

  protected url(path: string, query: Record<string, string> = {}): string {
    const params = new URLSearchParams(query).toString();
    return `${this.baseUrl}${path}${params ? `?${params}` : ""}`;
  }

  /** Contract-checked JSON transport shared by opt-in typed SDK clients. */
  protected async requestSessionCommand<T>(
    method: string,
    path: string,
    body?: unknown,
    options: OpenGeniRequestOptions = {},
  ): Promise<T> {
    return await this.requestJson<T>(
      method,
      path,
      body,
      {},
      {
        signal: options.signal,
        timeoutMs: options.timeoutMs ?? this.sessionCommandTimeoutMs,
        keepalive: options.keepalive,
      },
    );
  }

  /** Contract-checked JSON transport shared by opt-in typed SDK clients. */
  async requestJson<T>(
    method: string,
    path: string,
    body?: unknown,
    query: Record<string, string> = {},
    options: OpenGeniRequestOptions = {},
  ): Promise<T> {
    const correlationId = crypto.randomUUID();
    const abort = requestAbortSignal(options);
    try {
      const retryPolicy = isSafeReadMethod(method) ? this.readRetryPolicy : null;
      if (!retryPolicy) {
        return await this.requestJsonAttempt<T>(
          method,
          path,
          body,
          query,
          options,
          abort.signal,
          correlationId,
          null,
        );
      }
      // Safe reads only: a transient failure is retried quietly with jittered
      // backoff (or the server's Retry-After) inside a small total budget.
      const startedAt = Date.now();
      for (let retry = 1; ; retry += 1) {
        const attempt: ReadAttemptOutcome = {
          transportFailure: false,
          gatewayFailure: false,
          retryAfterMs: null,
        };
        try {
          return await this.requestJsonAttempt<T>(
            method,
            path,
            body,
            query,
            options,
            abort.signal,
            correlationId,
            attempt,
          );
        } catch (error) {
          // Only the transport itself or a real 502/503/504 response is
          // transient; a malformed success response is not retried.
          const transient =
            attempt.transportFailure || (attempt.gatewayFailure && isTransientRequestError(error));
          if (abort.signal?.aborted || !transient) throw error;
          const delay = readRetryDelayMs(
            retryPolicy,
            retry,
            Date.now() - startedAt,
            attempt.retryAfterMs,
          );
          if (delay === null) throw error;
          await abortableReadRetryDelay(delay, abort.signal);
        }
      }
    } finally {
      abort.dispose();
    }
  }

  private async requestJsonAttempt<T>(
    method: string,
    path: string,
    body: unknown,
    query: Record<string, string>,
    options: OpenGeniRequestOptions,
    signal: AbortSignal | undefined,
    correlationId: string,
    attempt: ReadAttemptOutcome | null,
  ): Promise<T> {
    if (signal?.aborted) {
      throw signal.reason ?? domException("Request aborted", "AbortError");
    }
    const headers = this.headers(correlationId);
    const payload = body !== undefined ? JSON.stringify(body) : undefined;
    let response: FetchResponse;
    try {
      response = await awaitWithAbort(
        this.fetchImpl(this.url(path, query), {
          method,
          headers: {
            ...headers,
            Accept:
              this.sessionResponse === "chat" ? OPENGENI_SESSION_CHAT_ACCEPT : "application/json",
            ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
          },
          ...(payload !== undefined ? { body: payload } : {}),
          ...(options.keepalive && fitsKeepalive(payload) ? { keepalive: true } : {}),
          ...(signal ? { signal } : {}),
        }),
        signal,
      );
    } catch (error) {
      if (options.signal?.aborted) throw error;
      if (isMutationMethod(method)) {
        throw mutationTransportError(correlationId);
      }
      if (error instanceof TypeError && attempt) attempt.transportFailure = true;
      markTransportFailure(error);
      throw error;
    }
    assertApiContractResponse(response, this.apiContractStrict);
    try {
      if (!response.ok) {
        if (attempt && isTransientGatewayStatus(response.status)) {
          attempt.gatewayFailure = true;
          attempt.retryAfterMs = parseRetryAfterMs(response.headers.get("retry-after"));
        }
        throw await awaitWithAbort(
          apiErrorFromResponse(response, { method, correlationId }),
          signal,
        );
      }
      if (options.responseType === "void") {
        await awaitWithAbort(cancelResponseBody(response, "discarding void API response"), signal);
        return undefined as T;
      }
      await awaitWithAbort(assertJsonResponse(response, { method, correlationId }), signal);
      const value = await awaitWithAbort(response.json(), signal);
      recordObservedSessionSequence(value, response.headers.get(SESSION_SEQUENCE_HEADER));
      return value as T;
    } catch (error) {
      if (options.signal?.aborted) throw error;
      if (error instanceof OpenGeniApiError) throw error;
      if (isMutationMethod(method)) {
        throw mutationTransportError(correlationId);
      }
      if (error instanceof TypeError && attempt) attempt.transportFailure = true;
      markTransportFailure(error);
      throw error;
    }
  }

  /** Authenticated, contract-checked response for bounded streaming downloads. */
  protected async requestResponse(
    method: string,
    path: string,
    query: Record<string, string> = {},
    options: OpenGeniRequestOptions & { accept?: string } = {},
  ): Promise<FetchResponse> {
    const correlationId = crypto.randomUUID();
    const headers = this.headers(correlationId);
    let response: FetchResponse;
    try {
      response = await this.fetchImpl(this.url(path, query), {
        method,
        headers: {
          ...headers,
          Accept: options.accept ?? "application/octet-stream",
        },
        ...(options.signal ? { signal: options.signal } : {}),
      });
    } catch (error) {
      if (isMutationMethod(method)) throw mutationTransportError(correlationId);
      throw error;
    }
    assertApiContractResponse(response, this.apiContractStrict);
    if (!response.ok) {
      throw await apiErrorFromResponse(response, { method, correlationId });
    }
    return response;
  }

  /** Contract-checked transport shared by opt-in typed SDK clients for 204 responses. */
  async requestVoid(method: string, path: string, body?: unknown): Promise<void> {
    const correlationId = crypto.randomUUID();
    const headers = this.headers(correlationId);
    let response: FetchResponse;
    try {
      response = await this.fetchImpl(this.url(path), {
        method,
        headers: {
          ...headers,
          Accept: "application/json",
          ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
    } catch (error) {
      if (isMutationMethod(method)) {
        throw mutationTransportError(correlationId);
      }
      throw error;
    }
    assertApiContractResponse(response, this.apiContractStrict);
    if (!response.ok) {
      throw await apiErrorFromResponse(response, { method, correlationId });
    }
  }
}
