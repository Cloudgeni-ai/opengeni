// The explicit entrypoint avoids Bun's native `undici` compatibility shim,
// which exposes an Agent-shaped object without Dispatcher methods.
import {
  Agent,
  buildConnector,
  fetch as undiciFetchImpl,
  request as undiciRequestImpl,
} from "undici/index.js";
import { AsyncResource } from "node:async_hooks";
import { lookup as nodeLookup } from "node:dns/promises";
import { existsSync } from "node:fs";
import { isIP } from "node:net";
import { trackConnectingSockets } from "./connecting-sockets";

export * from "./json-base64";
export * from "./mcp-oauth-discovery";
export * from "./provider-connections";
export * from "./text-body";

export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export type DnsAddress = {
  address: string;
  family: 4 | 6;
};

export type DnsLookup = (hostname: string) => Promise<readonly DnsAddress[]>;

export type OutboundNetworkSettings = {
  environment: string;
  integrationsAllowPrivateNetworkTargets: boolean;
  /** Operator-approved exact hostnames, optionally restricted to one port. */
  integrationsPrivateNetworkAllowedHosts?: readonly string[];
  /**
   * Lets OpenAI-compatible model endpoints, and only them, use http and
   * private, LAN and localhost addresses (see
   * {@link modelEndpointPrivateNetworkAllowed}). The local deployment profiles
   * turn it on; hosted deployments leave it off.
   */
  modelEndpointsAllowPrivateNetworkTargets?: boolean;
  /**
   * Where a model endpoint at localhost is reached when Opengeni runs in a
   * container: the address of the computer the container runs on (see
   * {@link modelEndpointLocalhostReroute}).
   */
  modelEndpointsLocalhostAddress?: string | undefined;
  /**
   * This deployment's own listening ports: a localhost model URL on one of
   * them means the computer, not Opengeni itself ({@link LocalhostReroute}).
   */
  apiPort?: number | undefined;
  apiMetricsPort?: number | undefined;
  workerHttpPort?: number | undefined;
};

export type PinnedDestination = {
  url: URL;
  hostname: string;
  /** For a loopback URL with a {@link LocalhostReroute}, the loopback addresses tried first. */
  addresses: readonly DnsAddress[];
  /**
   * Where a loopback URL is dialed when nothing answers on loopback itself
   * ({@link LocalhostReroute}); looked up only then.
   */
  localhostReroute?: LocalhostReroute;
};

export type DispatcherLifecycle = {
  /** The raw dispatcher handed to fetch; omitted for test-only lifecycle fakes. */
  dispatcher?: unknown;
  close: () => Promise<void> | void;
  destroy: (error?: unknown) => Promise<void> | void;
};

export type PinnedFetchOptions = {
  fetchImpl?: FetchLike;
  dnsLookup?: DnsLookup;
  agentFactory?: (addresses: readonly DnsAddress[]) => DispatcherLifecycle;
  label?: string;
  requireHttpsOutsideLocalTest?: boolean;
  /**
   * Require https unless the deployment allows private network targets
   * everywhere ({@link allowsPrivateNetworkTargets}: local/test, or the
   * operator's global setting on a self-hosted deployment), so plain http to
   * a local server works only there. An operator-approved private host alone
   * still needs https.
   */
  requireHttpsUnlessPrivateNetworkAllowed?: boolean;
  /** See {@link ResolvePinnedDestinationOptions.localhostReroute}. */
  localhostReroute?: LocalhostReroute;
  /** See {@link ResolvePinnedDestinationOptions.refuseLinkLocal}. */
  refuseLinkLocal?: boolean;
  /** See {@link ResolvePinnedDestinationOptions.dnsRetryDelaysMs}. */
  dnsRetryDelaysMs?: readonly number[];
  /** See {@link ResolvePinnedDestinationOptions.signal}. */
  signal?: AbortSignal | null;
  /**
   * Keep the connection open for the next request instead of closing it, for
   * a caller that reads from one server again and again. Only GET and HEAD
   * requests use it: they may be sent again when the server closed a kept
   * connection meanwhile. Every request still resolves and checks its
   * destination, and reuses only a connection to those same addresses.
   */
  reuseConnections?: boolean;
};

/**
 * Another host for a loopback URL (localhost, 127.0.0.0/8, ::1, 0.0.0.0): the
 * computer a container runs on. Loopback is tried first, so a server inside
 * the container (or sharing its network) still wins; when nothing answers
 * there the request is dialed at this host, keeping its URL and Host header.
 * With `optional`, a host that doesn't resolve leaves the URL on loopback.
 */
export type LocalhostReroute = {
  host: string;
  optional: boolean;
  /**
   * Ports Opengeni itself listens on: loopback is skipped for them, so a model
   * server on the computer at the same port (vLLM's 8000) isn't shadowed.
   */
  skipLoopbackPorts?: readonly number[];
};

const DISPATCHER_CLOSE_TIMEOUT_MS = 100;
/** How long a connection kept for reuse stays open unused. */
export const REUSED_CONNECTION_IDLE_MS = 30_000;
/** Connections kept open and unused per server; more are closed as usual. */
const REUSED_CONNECTIONS_PER_SERVER = 16;

export const OAUTH_MAX_RESPONSE_BYTES = 1024 * 1024;

export type HttpUrlValidationOptions = {
  allowLoopbackHttp?: boolean;
  label?: string;
};

/** Validate a protocol endpoint before it is persisted, returned, or opened. */
export function validateHttpUrl(rawUrl: string, options: HttpUrlValidationOptions = {}): string {
  const label = options.label ?? "HTTP endpoint";
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new DestinationPolicyError("invalid_url", `${label} URL is invalid`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new DestinationPolicyError(
      "unsupported_protocol",
      `${label} only supports http and https URLs`,
    );
  }
  if (url.username || url.password) {
    throw new DestinationPolicyError("invalid_url", `${label} URL may not contain credentials`);
  }
  if (url.hash) {
    throw new DestinationPolicyError("invalid_url", `${label} URL may not contain a fragment`);
  }
  if (
    url.protocol === "http:" &&
    !(options.allowLoopbackHttp && isLoopbackHostname(url.hostname))
  ) {
    throw new DestinationPolicyError("https_required", `${label} must use https`);
  }
  return url.toString();
}

/**
 * Raised when a response cannot be safely consumed within its caller's byte
 * budget. The error intentionally contains no response bytes or provider
 * message: these readers are used on credential-bearing paths.
 */
export class ResponseBodyLimitError extends Error {
  constructor(
    readonly label: string,
    readonly actualBytes: number,
    readonly maxBytes: number,
    readonly reason: "declared_length" | "stream_overflow" | "invalid_content_length",
  ) {
    super(`${label} exceeded its ${maxBytes}-byte response limit`);
    this.name = "ResponseBodyLimitError";
  }
}

/** Raised when a caller-supplied absolute request deadline expires. */
export class RequestDeadlineError extends Error {
  constructor(readonly label: string) {
    super(`${label} timed out`);
    this.name = "RequestDeadlineError";
  }
}

export type BoundedResponseReadOptions = {
  signal?: AbortSignal;
};

/**
 * Read a response through its stream with a hard byte ceiling.
 *
 * A declared Content-Length above the ceiling is rejected before reading. A
 * body exactly at the ceiling is accepted; the first byte beyond it cancels
 * the stream and rejects. Cancellation is important because pinnedFetch owns a
 * per-response dispatcher which must be closed on every exit path.
 */
export async function readResponseBodyBounded(
  response: Response,
  maxBytes: number,
  label: string,
  options: BoundedResponseReadOptions = {},
): Promise<Uint8Array> {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) {
    throw new RangeError("response body limit must be a non-negative safe integer");
  }
  const declared = response.headers.get("content-length");
  if (declared !== null) {
    const normalized = declared.trim();
    if (!/^\d+$/.test(normalized)) {
      await cancelResponse(response);
      throw new ResponseBodyLimitError(label, 0, maxBytes, "invalid_content_length");
    }
    const declaredBytes = Number(normalized);
    if (!Number.isSafeInteger(declaredBytes) || declaredBytes > maxBytes) {
      await cancelResponse(response);
      throw new ResponseBodyLimitError(label, declaredBytes, maxBytes, "declared_length");
    }
  }
  if (!response.body) {
    return new Uint8Array();
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let receivedBytes = 0;
  try {
    for (;;) {
      const result = await readStreamChunk(reader, options.signal, label);
      if (result.done) {
        break;
      }
      receivedBytes += result.value.byteLength;
      if (receivedBytes > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new ResponseBodyLimitError(label, receivedBytes, maxBytes, "stream_overflow");
      }
      chunks.push(result.value);
    }
  } catch (error) {
    void reader.cancel(error).catch(() => undefined);
    throw error;
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // An aborted read may still own the lock until the underlying transport
      // observes cancellation. The response is already being cancelled above.
    }
  }

  const body = new Uint8Array(receivedBytes);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body;
}

export async function readResponseTextBounded(
  response: Response,
  maxBytes: number,
  label: string,
  options: BoundedResponseReadOptions = {},
): Promise<string> {
  return new TextDecoder().decode(
    await readResponseBodyBounded(response, maxBytes, label, options),
  );
}

export async function readResponseJsonBounded<T = unknown>(
  response: Response,
  maxBytes: number,
  label: string,
  options: BoundedResponseReadOptions = {},
): Promise<T> {
  return JSON.parse(await readResponseTextBounded(response, maxBytes, label, options)) as T;
}

type ResponseStreamReadResult = Awaited<
  ReturnType<ReadableStreamDefaultReader<Uint8Array>["read"]>
>;

async function readStreamChunk(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  signal: AbortSignal | undefined,
  label: string,
): Promise<ResponseStreamReadResult> {
  if (!signal) return await reader.read();
  if (signal.aborted) throw new RequestDeadlineError(label);
  return await new Promise<ResponseStreamReadResult>((resolve, reject) => {
    let settled = false;
    const finish = (callback: () => void) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", onAbort);
      callback();
    };
    const onAbort = () => {
      const error = new RequestDeadlineError(label);
      void reader.cancel(error).catch(() => undefined);
      finish(() => reject(error));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    void reader.read().then(
      (result) => finish(() => resolve(result)),
      (error) => finish(() => reject(error)),
    );
  });
}

export type ResolvePinnedDestinationOptions = {
  dnsLookup?: DnsLookup;
  label?: string;
  requireHttpsOutsideLocalTest?: boolean;
  /** See {@link PinnedFetchOptions.requireHttpsUnlessPrivateNetworkAllowed}. */
  requireHttpsUnlessPrivateNetworkAllowed?: boolean;
  /**
   * Where a loopback URL is dialed when nothing answers on loopback, when
   * private targets are allowed for it (never otherwise: a loopback URL is
   * refused first).
   */
  localhostReroute?: LocalhostReroute;
  /**
   * Refuse link-local and cloud metadata addresses (169.254.0.0/16,
   * fe80::/10, fd00:ec2::254, 100.100.100.200) even where private targets are
   * allowed: set where only model endpoints may reach private addresses, since
   * no model server lives there.
   */
  refuseLinkLocal?: boolean;
  /**
   * Look a hostname up again after each of these delays when the lookup
   * fails or returns no address, before refusing it as today. For a
   * destination that is known to exist, such as Opengeni's own internal
   * service names: one dropped or failed answer (a cluster DNS restart, a
   * SERVFAIL, a record briefly missing while a service rolls) is transient
   * there, and must not fail the work that needed it. A persistent failure
   * still refuses after the last delay. An invalid answer is never retried.
   * Omitted: one lookup, as for every other destination.
   */
  dnsRetryDelaysMs?: readonly number[];
  /** Abandons a pending retry delay; the request's own signal. */
  signal?: AbortSignal | null;
};

/**
 * Backoff for {@link ResolvePinnedDestinationOptions.dnsRetryDelaysMs} on
 * internal destinations: four lookups over about three seconds, well inside
 * an MCP connect's timeout.
 */
export const INTERNAL_DESTINATION_DNS_RETRY_DELAYS_MS: readonly number[] = [250, 1_000, 2_000];

export type DestinationPolicyReason =
  | "invalid_url"
  | "unsupported_protocol"
  | "https_required"
  | "dns_not_found"
  | "dns_failed"
  | "dns_empty"
  | "invalid_dns_answer"
  | "private_or_special_use";

export class DestinationPolicyError extends Error {
  constructor(
    readonly reason: DestinationPolicyReason,
    message: string,
  ) {
    super(message);
    this.name = "DestinationPolicyError";
  }
}

const defaultDnsLookup: DnsLookup = async (hostname) => {
  const answers = await nodeLookup(hostname, { all: true });
  return answers.map((entry) => normalizeDnsAnswer(entry));
};

function dnsRetryDelay(ms: number, signal: AbortSignal | null | undefined): Promise<void> {
  signal?.throwIfAborted();
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal!.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * One hostname lookup, looked up again after each retry delay while it fails
 * or answers no address. The last outcome (its error, or its empty answer)
 * is what the caller classifies, exactly as for a single lookup.
 */
async function lookupWithRetry(
  hostname: string,
  lookup: DnsLookup,
  delaysMs: readonly number[],
  signal: AbortSignal | null | undefined,
): Promise<readonly DnsAddress[]> {
  for (let attempt = 0; ; attempt += 1) {
    const retryAfter = delaysMs[attempt];
    let answer: readonly DnsAddress[];
    try {
      answer = await lookup(hostname);
    } catch (error) {
      const invalidAnswer =
        error instanceof DestinationPolicyError && error.reason === "invalid_dns_answer";
      if (invalidAnswer || retryAfter === undefined) throw error;
      await dnsRetryDelay(retryAfter, signal);
      continue;
    }
    if (answer.length > 0 || retryAfter === undefined) return answer;
    await dnsRetryDelay(retryAfter, signal);
  }
}

// Dispatch from the module's bootstrap context, not the caller's. Undici pools
// keep-alive sockets and their timers beyond the request, and on Bun those
// capture the async context active when they are created, which would keep
// the caller's whole execution context alive until the socket retires. The
// caller still awaits the returned promise in its own context.
const outsideCallerContext = AsyncResource.bind(<T>(operation: () => T): T => operation());

const defaultFetch: FetchLike = (input, init) =>
  outsideCallerContext(() => (undiciFetchImpl as unknown as FetchLike)(input, init));

const pinnedRequestFetch: FetchLike = async (input, init) => {
  const source = input instanceof Request ? input : null;
  const url = source?.url ?? input.toString();
  const method = init?.method ?? source?.method ?? "GET";
  const headers = new Headers(source?.headers);
  if (init?.headers) {
    new Headers(init.headers).forEach((value, name) => headers.set(name, value));
  }
  // The low-level request adapter supplies no Fetch default user agent. Some
  // providers reject otherwise valid requests without a client identity.
  if (!headers.has("user-agent")) headers.set("user-agent", "Opengeni");
  // Undici request() deliberately does not auto-decompress. Asking providers
  // for identity encoding keeps the returned web Response body truthful.
  if (!headers.has("accept-encoding")) headers.set("accept-encoding", "identity");
  const rawBody = init?.body ?? (method !== "GET" && method !== "HEAD" ? source?.body : undefined);
  const body = await normalizeUndiciRequestBody(rawBody, headers);
  const dispatcher = (init as (RequestInit & { dispatcher?: unknown }) | undefined)?.dispatcher;
  const result = await outsideCallerContext(() =>
    undiciRequestImpl(url, {
      method: method as never,
      headers,
      ...(body !== undefined && body !== null ? { body: body as never } : {}),
      ...(init?.signal ? { signal: init.signal } : source?.signal ? { signal: source.signal } : {}),
      ...(dispatcher ? { dispatcher: dispatcher as never } : {}),
      maxRedirections: 0,
    }),
  );
  const iterator = result.body[Symbol.asyncIterator]();
  const responseBody = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const chunk = await iterator.next();
        if (chunk.done) {
          controller.close();
          return;
        }
        controller.enqueue(
          chunk.value instanceof Uint8Array ? chunk.value : new Uint8Array(chunk.value),
        );
      } catch (error) {
        controller.error(error);
      }
    },
    async cancel(reason) {
      result.body.destroy(reason instanceof Error ? reason : undefined);
      await iterator.return?.();
    },
  });
  const responseHeaders = new Headers();
  for (const [name, value] of Object.entries(result.headers)) {
    if (Array.isArray(value)) {
      for (const entry of value) appendWebCompatibleResponseHeader(responseHeaders, name, entry);
    } else if (value !== undefined) {
      appendWebCompatibleResponseHeader(responseHeaders, name, value, true);
    }
  }
  const response = new Response(responseBody, {
    status: result.statusCode,
    headers: responseHeaders,
  });
  Object.defineProperty(response, "url", { value: url });
  return response;
};

/**
 * Undici's low-level request API preserves response-header values that the
 * Fetch `Headers` implementation may reject (for example, UTF-8 object-store
 * lifecycle metadata). Such an unrelated extension header must not discard a
 * valid response body. Omit only the unrepresentable field; security and
 * framing headers remain subject to the same strict Fetch validation.
 */
function appendWebCompatibleResponseHeader(
  headers: Headers,
  name: string,
  value: string,
  replace = false,
): void {
  try {
    if (replace) headers.set(name, value);
    else headers.append(name, value);
  } catch (error) {
    if (!(error instanceof TypeError)) throw error;
  }
}

/**
 * Preserve Fetch BodyInit semantics for values that Undici request() does not
 * normalize itself. URLSearchParams is otherwise mistaken for an iterable of
 * body chunks and each [name, value] tuple reaches the socket as an Array.
 */
async function normalizeUndiciRequestBody(
  body: BodyInit | null | undefined,
  headers: Headers,
): Promise<BodyInit | Uint8Array | null | undefined> {
  if (body instanceof URLSearchParams) {
    if (!headers.has("content-type")) {
      headers.set("content-type", "application/x-www-form-urlencoded;charset=UTF-8");
    }
    return body.toString();
  }
  if (body instanceof Blob) {
    if (body.type && !headers.has("content-type")) headers.set("content-type", body.type);
    return new Uint8Array(await body.arrayBuffer());
  }
  if (body instanceof ArrayBuffer) return new Uint8Array(body);
  if (ArrayBuffer.isView(body)) {
    return new Uint8Array(body.buffer, body.byteOffset, body.byteLength);
  }
  return body;
}

/** Undici fetch used by the pinned transport; Bun callers should prefer this over native fetch. */
export const undiciFetch: FetchLike = defaultFetch;

/**
 * Resolve and policy-check one destination. The returned address set is the
 * complete DNS answer that the caller is allowed to use; the transport never
 * performs a second resolver call.
 */
export async function resolvePinnedDestination(
  rawUrl: string | URL,
  settings: OutboundNetworkSettings,
  options: ResolvePinnedDestinationOptions = {},
): Promise<PinnedDestination> {
  const label = options.label ?? "Outbound request";
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new DestinationPolicyError("invalid_url", `${label} URL is invalid`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new DestinationPolicyError(
      "unsupported_protocol",
      `${label} only supports http and https URLs`,
    );
  }
  const localTestEscape = isLocalTestEnvironment(settings.environment);
  if (options.requireHttpsOutsideLocalTest && !localTestEscape && url.protocol !== "https:") {
    throw new DestinationPolicyError(
      "https_required",
      `${label} must use https outside local/test`,
    );
  }
  if (
    options.requireHttpsUnlessPrivateNetworkAllowed &&
    !allowsPrivateNetworkTargets(settings) &&
    url.protocol !== "https:"
  ) {
    throw new DestinationPolicyError("https_required", `${label} must use https`);
  }
  const privateEscape = privateNetworkTargetAllowed(url, settings);

  const hostname = normalizeHostname(url.hostname);
  if (!hostname) {
    throw new DestinationPolicyError("invalid_url", `${label} URL has no hostname`);
  }

  const literalFamily = isIP(hostname);
  // A loopback URL that may reach the container's host computer: loopback
  // first (no DNS, so `*.localhost` works in any container), then the host.
  if (privateEscape && options.localhostReroute && isModelLoopbackHostname(hostname)) {
    const loopback: DnsAddress[] = literalFamily
      ? [{ address: hostname, family: literalFamily === 6 ? 6 : 4 }]
      : [
          { address: "127.0.0.1", family: 4 },
          { address: "::1", family: 6 },
        ];
    return { url, hostname, addresses: loopback, localhostReroute: options.localhostReroute };
  }
  let addresses: readonly DnsAddress[];
  try {
    addresses = literalFamily
      ? [{ address: hostname, family: literalFamily === 6 ? 6 : 4 }]
      : await lookupWithRetry(
          hostname,
          options.dnsLookup ?? defaultDnsLookup,
          options.dnsRetryDelaysMs ?? [],
          options.signal,
        );
  } catch (error) {
    // A request abandoned during a retry delay keeps its own abort reason.
    if (options.signal?.aborted && error === options.signal.reason) throw error;
    if (error instanceof DestinationPolicyError && error.reason === "invalid_dns_answer") {
      throw error;
    }
    if (error instanceof Error && "code" in error && error.code === "ENOTFOUND") {
      throw new DestinationPolicyError("dns_not_found", `${label} hostname was not found`);
    }
    throw new DestinationPolicyError("dns_failed", `${label} hostname could not be resolved`);
  }

  const normalizedAddresses = dedupeAddresses(addresses);
  if (normalizedAddresses.length === 0) {
    throw new DestinationPolicyError("dns_empty", `${label} hostname has no addresses`);
  }
  if (normalizedAddresses.some((entry) => isInvalidAddress(entry.address))) {
    throw new DestinationPolicyError(
      "invalid_dns_answer",
      `${label} hostname returned an invalid address`,
    );
  }

  if (
    !privateEscape &&
    (isLocalHostname(hostname) ||
      normalizedAddresses.some((entry) => isNonPublicAddress(entry.address)))
  ) {
    throw new DestinationPolicyError(
      "private_or_special_use",
      `${label} may not target a private or special-use network address`,
    );
  }
  if (
    options.refuseLinkLocal &&
    normalizedAddresses.some((entry) => isLinkLocalOrMetadataAddress(entry.address))
  ) {
    throw new DestinationPolicyError(
      "private_or_special_use",
      `${label} may not target a link-local or cloud metadata address`,
    );
  }
  return { url, hostname, addresses: preferIpv4Addresses(normalizedAddresses) };
}

/**
 * The addresses of a localhost reroute's host, or null when an optional one
 * doesn't resolve (the URL then stays on loopback).
 */
async function resolveLocalhostReroute(
  reroute: LocalhostReroute,
  dnsLookup: DnsLookup | undefined,
): Promise<readonly DnsAddress[] | null> {
  const host = normalizeHostname(reroute.host);
  const family = isIP(host);
  if (family) return [{ address: host, family: family === 6 ? 6 : 4 }];
  let addresses: readonly DnsAddress[];
  try {
    addresses = dedupeAddresses(await (dnsLookup ?? defaultDnsLookup)(host));
  } catch {
    if (reroute.optional) return null;
    throw new DestinationPolicyError(
      "dns_failed",
      `The address for localhost (${reroute.host}) could not be resolved`,
    );
  }
  if (addresses.length === 0 || addresses.some((entry) => isInvalidAddress(entry.address))) {
    if (reroute.optional) return null;
    throw new DestinationPolicyError(
      "invalid_dns_answer",
      `The address for localhost (${reroute.host}) did not resolve to an address`,
    );
  }
  // Docker's and Podman's host names are private; a public answer (a search
  // domain's wildcard record) is not the computer the container runs on.
  // Rootless Podman can map host.containers.internal to a public address.
  if (
    reroute.optional &&
    host === "host.docker.internal" &&
    addresses.some((entry) => !isNonPublicAddress(entry.address))
  ) {
    return null;
  }
  return addresses;
}

/**
 * Raised when nothing answered a loopback URL, neither on loopback nor at the
 * container's host computer ({@link LocalhostReroute}): the model server
 * isn't running, or listens only on that computer's own localhost.
 */
export class LocalhostRerouteUnreachableError extends Error {
  readonly code: "ECONNREFUSED" | "ENOTFOUND";
  /** False when the container has no way to its computer (`host` doesn't resolve). */
  readonly hostFound: boolean;
  constructor(
    readonly host: string,
    readonly port: string,
    options?: { cause?: unknown; loopbackTried?: boolean; hostFound?: boolean },
  ) {
    super(
      options?.hostFound === false
        ? `Nothing answered on localhost:${port} in this container, and ${host}, where it would reach the computer it runs on, doesn't resolve`
        : `Nothing answered ${options?.loopbackTried === false ? "" : "on localhost or "}at ${host}:${port}, where this container reaches the computer it runs on`,
      options,
    );
    this.hostFound = options?.hostFound !== false;
    // The person's endpoint is unreachable, as for any refused connection.
    this.code = this.hostFound ? "ECONNREFUSED" : "ENOTFOUND";
    this.name = "LocalhostRerouteUnreachableError";
  }
}

const CONNECT_FAILURE_CODES = new Set([
  "ECONNREFUSED",
  "EADDRNOTAVAIL",
  "EAFNOSUPPORT",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ETIMEDOUT",
  "UND_ERR_CONNECT_TIMEOUT",
]);

/** Whether an error (or one it wraps) is a failure to connect at all. */
function isConnectFailure(error: unknown, depth = 0): boolean {
  if (!error || typeof error !== "object" || depth > 5) return false;
  const code = (error as { code?: unknown }).code;
  if (typeof code === "string" && CONNECT_FAILURE_CODES.has(code)) return true;
  // Happy Eyeballs reports every address's failure in an AggregateError.
  const errors = (error as { errors?: unknown }).errors;
  if (Array.isArray(errors) && errors.some((entry) => isConnectFailure(entry, depth + 1)))
    return true;
  return isConnectFailure((error as { cause?: unknown }).cause, depth + 1);
}

/**
 * Whether OpenAI-compatible model endpoints may use http and private, LAN and
 * localhost addresses: wherever every integration may
 * ({@link allowsPrivateNetworkTargets}), or where the deployment allows it
 * for model endpoints only (the local deployment profiles do).
 */
export function modelEndpointPrivateNetworkAllowed(settings: OutboundNetworkSettings): boolean {
  return (
    allowsPrivateNetworkTargets(settings) ||
    settings.modelEndpointsAllowPrivateNetworkTargets === true
  );
}

/** The outbound policy for model endpoint requests ({@link modelEndpointPrivateNetworkAllowed}). */
export function modelEndpointNetworkSettings(
  settings: OutboundNetworkSettings,
): OutboundNetworkSettings {
  return modelEndpointPrivateNetworkAllowed(settings)
    ? { ...settings, integrationsAllowPrivateNetworkTargets: true }
    : settings;
}

let containerRuntime: boolean | undefined;

/** Whether this process runs in a Docker or Podman container. */
export function runsInContainer(): boolean {
  containerRuntime ??= existsSync("/.dockerenv") || existsSync("/run/.containerenv");
  return containerRuntime;
}

/** The name a container reaches its host computer by: Podman's own, else Docker's. */
function containerHostName(): string {
  return existsSync("/run/.containerenv") && !existsSync("/.dockerenv")
    ? "host.containers.internal"
    : "host.docker.internal";
}

/**
 * Where a model endpoint at localhost is dialed: inside a container
 * localhost is the container, not the computer the person runs the model on.
 * The configured address wins (the Kubernetes local profiles set the node's
 * IP); otherwise, in a Docker or Podman container, `host.docker.internal`
 * when it resolves (Docker Desktop, or `host-gateway` on Linux). Elsewhere a
 * localhost URL stays on loopback.
 */
export function modelEndpointLocalhostReroute(
  settings: OutboundNetworkSettings,
  inContainer: boolean = runsInContainer(),
): LocalhostReroute | undefined {
  const skipLoopbackPorts = [
    settings.apiPort,
    settings.apiMetricsPort,
    settings.workerHttpPort,
  ].filter((port): port is number => typeof port === "number");
  const configured = settings.modelEndpointsLocalhostAddress?.trim();
  if (configured) return { host: configured, optional: false, skipLoopbackPorts };
  return inContainer ? { host: containerHostName(), optional: true, skipLoopbackPorts } : undefined;
}

/**
 * The transport for a customer-chosen OpenAI-compatible model endpoint: each
 * request resolves the host once, refuses private and special-use addresses
 * and plain http (unless {@link modelEndpointPrivateNetworkAllowed}), pins
 * the connection to the vetted addresses, never follows a redirect, and
 * reaches a localhost endpoint on the container's host computer
 * ({@link modelEndpointLocalhostReroute}).
 */
export function modelEndpointFetch(
  settings: OutboundNetworkSettings,
  options: Pick<PinnedFetchOptions, "dnsLookup" | "fetchImpl" | "agentFactory"> & {
    inContainer?: boolean;
  } = {},
): typeof globalThis.fetch {
  const { inContainer, ...pinned } = options;
  const policy = modelEndpointNetworkSettings(settings);
  const localhostReroute = modelEndpointPrivateNetworkAllowed(settings)
    ? modelEndpointLocalhostReroute(settings, inContainer)
    : undefined;
  // Only model endpoints may reach private addresses here: keep link-local
  // and cloud metadata addresses out of reach.
  const refuseLinkLocal =
    settings.modelEndpointsAllowPrivateNetworkTargets === true &&
    !allowsPrivateNetworkTargets(settings);
  return ((input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) =>
    pinnedFetch(input as string | URL | Request, init, policy, {
      ...pinned,
      label: "Model endpoint",
      requireHttpsUnlessPrivateNetworkAllowed: true,
      refuseLinkLocal,
      ...(localhostReroute ? { localhostReroute } : {}),
    })) as typeof globalThis.fetch;
}

/**
 * Whether the deployment lets every outbound integration request reach
 * private, loopback and other special-use addresses: in local/test, or when
 * the operator allows private integration targets (self-host).
 */
export function allowsPrivateNetworkTargets(settings: OutboundNetworkSettings): boolean {
  return (
    isLocalTestEnvironment(settings.environment) ||
    settings.integrationsAllowPrivateNetworkTargets === true
  );
}

/**
 * Whether this deployment lets a request to `url` reach private, loopback and
 * other special-use addresses: everywhere ({@link allowsPrivateNetworkTargets})
 * or for an operator-approved host.
 */
export function privateNetworkTargetAllowed(url: URL, settings: OutboundNetworkSettings): boolean {
  return (
    allowsPrivateNetworkTargets(settings) ||
    privateNetworkHostAllowed(url, settings.integrationsPrivateNetworkAllowedHosts)
  );
}

function privateNetworkHostAllowed(url: URL, entries: readonly string[] = []): boolean {
  const hostname = normalizeHostname(url.hostname);
  const port = Number(url.port || (url.protocol === "https:" ? 443 : 80));
  return entries.some((entry) => {
    const [allowedHost, allowedPort, extra] = entry.trim().toLowerCase().split(":");
    return (
      extra === undefined &&
      normalizeHostname(allowedHost ?? "") === hostname &&
      (allowedPort === undefined || Number(allowedPort) === port)
    );
  });
}

/**
 * Keep every vetted resolver answer pinned, but prefer IPv4 when both public
 * families are available. Docker hosts commonly advertise public IPv6 DNS
 * without an IPv6 egress route; selecting that answer first turns a healthy
 * dual-stack destination into a deterministic connection failure.
 */
function preferIpv4Addresses(addresses: readonly DnsAddress[]): DnsAddress[] {
  return [
    ...addresses.filter((entry) => entry.family === 4),
    ...addresses.filter((entry) => entry.family === 6),
  ];
}

/**
 * Fetch through a dispatcher whose lookup is pinned to the result of exactly
 * one policy resolution. The response body owns the one-shot agent until
 * completion, cancellation, or stream failure.
 */
export async function pinnedFetch(
  input: string | URL | Request,
  init: RequestInit | undefined,
  settings: OutboundNetworkSettings,
  options: PinnedFetchOptions = {},
): Promise<Response> {
  const rawUrl = input instanceof Request ? input.url : input;
  const signal = options.signal ?? init?.signal ?? (input instanceof Request ? input.signal : null);
  const destination = await resolvePinnedDestination(rawUrl, settings, {
    ...options,
    signal,
  });
  const fetchImpl = options.fetchImpl ?? pinnedRequestFetch;
  const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
  const reuseKey =
    options.reuseConnections &&
    !options.agentFactory &&
    !destination.localhostReroute &&
    (method === "GET" || method === "HEAD")
      ? reusedConnectionKey(destination)
      : null;
  const send = async (
    request: string | URL | Request,
    addresses: readonly DnsAddress[],
    dialPinnedAddress: boolean,
    body?: BodyInit,
  ): Promise<[Response, DispatcherLifecycle]> => {
    signal?.throwIfAborted();
    if (reuseKey === null) {
      return dispatch(
        options.agentFactory?.(addresses) ?? createPinnedAgent(addresses, dialPinnedAddress),
        request,
        body,
      );
    }
    const kept = takeIdleDispatcher(reuseKey);
    if (kept) {
      try {
        return await dispatch(kept, request, body);
      } catch (error) {
        if (signal?.aborted || !isClosedConnectionFailure(error)) throw error;
        // The server closed the kept connection: read again over a new one.
      }
    }
    return dispatch(reusedDispatcher(reuseKey, addresses), request, body);
  };
  const dispatch = async (
    dispatcher: DispatcherLifecycle,
    request: string | URL | Request,
    body?: BodyInit,
  ): Promise<[Response, DispatcherLifecycle]> => {
    // Undici's request() acts on an abort only once its socket has connected,
    // so a connect that hangs (an unreachable host) would outlive the abort
    // until undici's own connect timeout. This one-shot dispatcher is ours:
    // destroying it ends the connect, and the request fails with the reason.
    let abandoned: Promise<void> | undefined;
    const abandon = () => {
      abandoned = destroyDispatcher(dispatcher, signal?.reason);
    };
    signal?.addEventListener("abort", abandon, { once: true });
    try {
      const response = await fetchImpl(request, {
        ...init,
        ...(body === undefined ? {} : { body }),
        redirect: "manual" as const,
        dispatcher: dispatcher.dispatcher ?? dispatcher,
      } as RequestInit & { dispatcher: DispatcherLifecycle });
      return [response, dispatcher];
    } catch (error) {
      if (abandoned) {
        await abandoned;
        // The destroy surfaces as undici's own error; reject with the abort
        // reason, as fetch does, whatever its type.
        throw signal!.reason;
      }
      await destroyDispatcher(dispatcher, error);
      throw error;
    } finally {
      // Once headers arrived the response body owns the dispatcher, and an
      // abort reaches it through the request as before.
      signal?.removeEventListener("abort", abandon);
    }
  };
  const [response, dispatcher] = await sendPinned(
    input,
    init,
    destination,
    send,
    options.dnsLookup,
  );
  if (!response.body) {
    await closeDispatcher(dispatcher, DISPATCHER_CLOSE_TIMEOUT_MS);
    return response;
  }
  return responseWithDispatcherLifecycle(response, dispatcher, DISPATCHER_CLOSE_TIMEOUT_MS);
}

/**
 * The fetch-init hook a model client sets when it can rebuild a streamed body
 * for another attempt (see `@opengeni/runtime` replayable JSON bodies).
 */
const REPLAYABLE_REQUEST_BODY_FACTORY = Symbol.for("opengeni.replayable-request-body-factory");
type ReplayableBodyInit = RequestInit & {
  [REPLAYABLE_REQUEST_BODY_FACTORY]?: () => BodyInit;
};

/** A body that can be read only once (a stream or async iterable). */
function isStreamedBody(body: unknown): boolean {
  return (
    body instanceof ReadableStream ||
    (typeof body === "object" && body !== null && Symbol.asyncIterator in body)
  );
}

/**
 * Send a pinned request. A loopback URL in a container goes to loopback first
 * (a server in the container or sharing its network), then, when nothing
 * answers there, to the computer the container runs on. Loopback is skipped
 * on Opengeni's own ports and for a streamed body that can't be sent twice.
 */
async function sendPinned(
  input: string | URL | Request,
  init: RequestInit | undefined,
  destination: PinnedDestination,
  send: (
    request: string | URL | Request,
    addresses: readonly DnsAddress[],
    dialPinnedAddress: boolean,
    body?: BodyInit,
  ) => Promise<[Response, DispatcherLifecycle]>,
  dnsLookup: DnsLookup | undefined,
): Promise<[Response, DispatcherLifecycle]> {
  const reroute = destination.localhostReroute;
  if (!reroute) return send(input, destination.addresses, false);
  const port = destination.url.port || (destination.url.protocol === "https:" ? "443" : "80");
  // A streamed body can be sent twice only when its client can rebuild it
  // (the model clients' replayable JSON bodies).
  const rebuildBody = (init as ReplayableBodyInit | undefined)?.[REPLAYABLE_REQUEST_BODY_FACTORY];
  const streamed = isStreamedBody(init?.body);
  const tryLoopback =
    !reroute.skipLoopbackPorts?.includes(Number(port)) &&
    (!streamed || typeof rebuildBody === "function");
  let loopbackFailure: unknown;
  if (tryLoopback) {
    try {
      return await send(
        input instanceof Request ? input.clone() : input,
        destination.addresses,
        false,
      );
    } catch (error) {
      if (init?.signal?.aborted || !isConnectFailure(error)) throw error;
      loopbackFailure = error;
    }
  }
  const hostAddresses = await resolveLocalhostReroute(reroute, dnsLookup);
  if (!hostAddresses) {
    // No way to the computer (Docker Engine without host-gateway).
    throw new LocalhostRerouteUnreachableError(reroute.host, port, {
      cause: loopbackFailure,
      loopbackTried: tryLoopback,
      hostFound: false,
    });
  }
  try {
    return await send(
      input,
      preferIpv4Addresses(hostAddresses),
      true,
      tryLoopback && streamed && typeof rebuildBody === "function" ? rebuildBody() : undefined,
    );
  } catch (error) {
    if (init?.signal?.aborted || !isConnectFailure(error)) throw error;
    // Nothing answered on loopback or on the computer: say where it looked.
    throw new LocalhostRerouteUnreachableError(reroute.host, port, {
      cause: error,
      loopbackTried: tryLoopback,
    });
  }
}

export function isLocalTestEnvironment(environment: string): boolean {
  return environment === "local" || environment === "test";
}

/** Return true for malformed, non-IPv4, and non-IPv6 address strings. */
export function isInvalidAddress(address: string): boolean {
  return isIP(stripAddressBrackets(address.trim())) === 0;
}

/**
 * Classify private, reserved, documentation, benchmark, multicast, and other
 * special-use answers. IPv4-mapped IPv6 addresses are classified through their
 * embedded IPv4 value.
 */
export function isNonPublicAddress(address: string): boolean {
  const normalized = stripAddressBrackets(address.trim().toLowerCase());
  const family = isIP(normalized);
  if (family === 0) {
    return true;
  }
  if (family === 4) {
    return isNonPublicIpv4(normalized);
  }
  const mappedText = ipv4FromMappedText(normalized);
  if (mappedText !== null) {
    return isNonPublicIpv4(mappedText);
  }
  const value = parseIpv6(normalized);
  if (value === null) {
    return true;
  }
  const mapped = ipv4FromMappedIpv6(value);
  if (mapped !== null) {
    return isNonPublicIpv4(mapped);
  }
  // Fail closed on unallocated/non-global IPv6 space. Current globally routed
  // unicast addresses live in 2000::/3; local, transition, multicast, and
  // future-use ranges must not become credential-bearing egress merely because
  // they were absent from a denylist.
  if (!hasIpv6Prefix(value, IPV6_GLOBAL_UNICAST_PREFIX, 3)) {
    return true;
  }
  return IPV6_SPECIAL_PREFIXES.some(([prefix, bits]) => hasIpv6Prefix(value, prefix, bits));
}

// Backwards-compatible name used by the database token-broker API.
export const isPrivateAddress = isNonPublicAddress;

/**
 * An agent that connects only to `addresses`. With `dialPinnedAddress` (a
 * rerouted localhost URL) the socket dials the first pinned address itself:
 * a URL with an IP literal, such as 127.0.0.1, is never looked up, so the
 * pinned lookup alone would leave it on loopback. TLS still names the URL's
 * host. Only the first address is dialed (IPv4 first): the reroute target is
 * one computer, so another family's address would reach the same server.
 */
function createPinnedAgent(
  addresses: readonly DnsAddress[],
  dialPinnedAddress = false,
  keepAliveMs?: number,
): DispatcherLifecycle {
  const lookup = pinnedLookup(addresses);
  // The same connector undici builds from `{ lookup }` by default, tracked so
  // that destroying this one-shot dispatcher also ends a connect in progress.
  const connector = trackConnectingSockets(buildConnector({ lookup } as never) as never);
  const agent = new Agent({
    // A kept agent serves one request at a time: the next one waits for the
    // socket to finish the last response instead of opening another.
    ...(keepAliveMs === undefined ? {} : { keepAliveTimeout: keepAliveMs, connections: 1 }),
    connect: ((options: Record<string, unknown>, callback: never) =>
      connector.connect(
        dialPinnedAddress ? { ...options, hostname: addresses[0]!.address } : options,
        callback,
      )) as never,
  });
  return {
    dispatcher: agent,
    close: async () => {
      await agent.close();
    },
    destroy: async (error) => {
      connector.abandon(
        error instanceof Error ? error : new Error("The pinned request was abandoned"),
      );
      await agent.destroy(error instanceof Error ? error : null);
    },
  };
}

/**
 * Open connections waiting for the next request, per server and vetted
 * addresses. A request takes one for itself, so an abort or a failure ends
 * its own connection only, and gives it back after a complete response.
 */
const idleDispatchers = new Map<
  string,
  { dispatcher: DispatcherLifecycle; expiry: ReturnType<typeof setTimeout> }[]
>();

function reusedConnectionKey(destination: PinnedDestination): string {
  const addresses = destination.addresses.map((entry) => entry.address).sort();
  return `${destination.url.origin} ${addresses.join(" ")}`;
}

function takeIdleDispatcher(key: string): DispatcherLifecycle | undefined {
  const idle = idleDispatchers.get(key);
  const entry = idle?.pop();
  if (idle?.length === 0) idleDispatchers.delete(key);
  if (entry) clearTimeout(entry.expiry);
  return entry?.dispatcher;
}

/** A pinned agent whose close, after a complete response, keeps it for the next request. */
function reusedDispatcher(key: string, addresses: readonly DnsAddress[]): DispatcherLifecycle {
  const agent = createPinnedAgent(addresses, false, REUSED_CONNECTION_IDLE_MS);
  const dispatcher: DispatcherLifecycle = {
    ...agent,
    close: async () => {
      const idle = idleDispatchers.get(key) ?? [];
      if (idle.length >= REUSED_CONNECTIONS_PER_SERVER) return agent.close();
      // The timer must not hold on to the caller's async context.
      const expiry = outsideCallerContext(() =>
        setTimeout(() => {
          const rest = (idleDispatchers.get(key) ?? []).filter((entry) => entry.expiry !== expiry);
          if (rest.length > 0) idleDispatchers.set(key, rest);
          else idleDispatchers.delete(key);
          void closeDispatcher(agent, DISPATCHER_CLOSE_TIMEOUT_MS);
        }, REUSED_CONNECTION_IDLE_MS),
      );
      expiry.unref?.();
      idleDispatchers.set(key, [...idle, { dispatcher, expiry }]);
    },
  };
  return dispatcher;
}

const CLOSED_CONNECTION_CODES = new Set(["UND_ERR_SOCKET", "ECONNRESET", "EPIPE"]);

/** Whether a kept connection turned out to be closed by the server. */
function isClosedConnectionFailure(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" && CLOSED_CONNECTION_CODES.has(code);
}

/** A DNS lookup that answers only with the pinned addresses. */
function pinnedLookup(addresses: readonly DnsAddress[]): never {
  return ((
    _hostname: string,
    options: { all?: boolean; family?: number },
    callback: (
      error: Error | null,
      address?: string | Array<{ address: string; family: number }>,
      family?: number,
    ) => void,
  ) => {
    const candidates =
      options.family === 4 || options.family === 6
        ? addresses.filter((entry) => entry.family === options.family)
        : addresses;
    if (candidates.length === 0) {
      callback(new Error("pinned DNS answer has no address for requested family"));
      return;
    }
    if (options.all) {
      callback(
        null,
        candidates.map((entry) => ({
          address: entry.address,
          family: entry.family,
        })),
      );
      return;
    }
    const first = candidates[0]!;
    callback(null, first.address, first.family);
  }) as never;
}

function responseWithDispatcherLifecycle(
  response: Response,
  dispatcher: DispatcherLifecycle,
  closeTimeoutMs: number,
): Response {
  const reader = response.body!.getReader();
  let readerReleased = false;
  const releaseReader = () => {
    if (readerReleased) return;
    readerReleased = true;
    reader.releaseLock();
  };
  let disposed: Promise<void> | null = null;
  let cancelled = false;
  const finish = (destroy: boolean, error?: unknown): Promise<void> => {
    if (!disposed) {
      disposed = destroy
        ? destroyDispatcher(dispatcher, error)
        : closeDispatcher(dispatcher, closeTimeoutMs);
    }
    return disposed;
  };
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const chunk = await reader.read();
        if (chunk.done) {
          // The dispatcher cannot finish gracefully while Opengeni still owns
          // the provider response's reader lock. Release it before teardown;
          // otherwise Undici can wait forever after the complete body arrived.
          releaseReader();
          await finish(cancelled);
          controller.close();
          return;
        }
        controller.enqueue(chunk.value);
      } catch (error) {
        releaseReader();
        await finish(true, error);
        controller.error(error);
      }
    },
    async cancel(reason) {
      cancelled = true;
      try {
        await reader.cancel(reason);
      } finally {
        releaseReader();
        await finish(true, reason);
      }
    },
  });
  const wrapped = new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
  Object.defineProperties(wrapped, {
    redirected: { value: response.redirected },
    type: { value: response.type },
    url: { value: response.url },
  });
  return wrapped;
}

async function closeDispatcher(dispatcher: DispatcherLifecycle, timeoutMs: number): Promise<void> {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  const outcome = await Promise.race([
    Promise.resolve()
      .then(() => dispatcher.close())
      .then(
        () => "closed" as const,
        () => "failed" as const,
      ),
    new Promise<"timed_out">((resolve) => {
      timeout = setTimeout(() => resolve("timed_out"), timeoutMs);
    }),
  ]);
  if (timeout) clearTimeout(timeout);
  if (outcome !== "closed") {
    // Destruction starts immediately. Do not await a provider/dispatcher
    // shutdown promise after the bounded graceful-close deadline has elapsed.
    void destroyDispatcher(dispatcher);
  }
}

async function destroyDispatcher(dispatcher: DispatcherLifecycle, error?: unknown): Promise<void> {
  try {
    await dispatcher.destroy(error);
  } catch {
    // Cleanup is best effort after the dispatcher has already failed.
  }
}

async function cancelResponse(response: Response): Promise<void> {
  await response.body?.cancel().catch(() => undefined);
}

function normalizeHostname(hostname: string): string {
  return stripAddressBrackets(hostname.trim().toLowerCase()).replace(/\.$/, "");
}

function stripAddressBrackets(address: string): string {
  return address.startsWith("[") && address.endsWith("]") ? address.slice(1, -1) : address;
}

function isLocalHostname(hostname: string): boolean {
  return hostname === "localhost" || hostname.endsWith(".localhost");
}

function isLoopbackHostname(hostname: string): boolean {
  const normalized = normalizeHostname(hostname);
  return (
    normalized === "localhost" ||
    normalized.endsWith(".localhost") ||
    normalized === "::1" ||
    isLoopbackIpv4(normalized)
  );
}

/** Loopback for a model URL: also 0.0.0.0 and IPv4-mapped 127.x (::ffff:127.0.0.1). */
function isModelLoopbackHostname(hostname: string): boolean {
  const normalized = normalizeHostname(hostname);
  const mapped = ipv4FromMappedText(normalized);
  return (
    isLoopbackHostname(normalized) ||
    normalized === "0.0.0.0" ||
    (mapped !== null && isLoopbackIpv4(mapped))
  );
}

function isLoopbackIpv4(hostname: string): boolean {
  if (isIP(hostname) !== 4) return false;
  return hostname.split(".")[0] === "127";
}

/** Link-local (169.254.0.0/16, fe80::/10) and cloud metadata addresses. */
function isLinkLocalOrMetadataAddress(address: string): boolean {
  const normalized = stripAddressBrackets(address.trim().toLowerCase());
  const ipv4 = isIP(normalized) === 4 ? normalized : ipv4FromMappedText(normalized);
  if (ipv4 !== null) return ipv4.startsWith("169.254.") || ipv4 === "100.100.100.200";
  const value = parseIpv6(normalized);
  if (value === null) return false;
  // IPv4-mapped (::ffff:a.b.c.d), NAT64 (64:ff9b::a.b.c.d) and 6to4
  // (2002:aabb:ccdd::) forms embed an IPv4 address.
  const asMapped = (bits: bigint) => ipv4FromMappedIpv6((bits & 0xffffffffn) | (0xffffn << 32n));
  const embedded =
    ipv4FromMappedIpv6(value) ??
    (hasIpv6Prefix(value, IPV6_NAT64_PREFIX, 96) ? asMapped(value) : null) ??
    (hasIpv6Prefix(value, IPV6_6TO4_PREFIX, 16) ? asMapped(value >> 80n) : null);
  if (embedded !== null) return embedded.startsWith("169.254.") || embedded === "100.100.100.200";
  return (
    hasIpv6Prefix(value, IPV6_LINK_LOCAL_PREFIX, 10) || IPV6_METADATA_ADDRESSES.includes(value)
  );
}

function dedupeAddresses(addresses: readonly DnsAddress[]): DnsAddress[] {
  const out: DnsAddress[] = [];
  const seen = new Set<string>();
  if (!Array.isArray(addresses)) {
    throw invalidDnsAnswer();
  }
  for (const entry of addresses) {
    const normalized = normalizeDnsAnswer(entry);
    const key = `${normalized.family}:${normalized.address}`;
    if (!seen.has(key)) {
      seen.add(key);
      out.push(normalized);
    }
  }
  return out;
}

/**
 * Validate resolver metadata before it can influence either policy checks or
 * the pinned dispatcher. Never infer a family from the address while retaining
 * a conflicting resolver claim: an invalid answer is an invalid answer.
 */
function normalizeDnsAnswer(entry: unknown): DnsAddress {
  if (!entry || typeof entry !== "object") {
    throw invalidDnsAnswer();
  }
  const candidate = entry as { address?: unknown; family?: unknown };
  if (typeof candidate.address !== "string") {
    throw invalidDnsAnswer();
  }
  const family = candidate.family;
  if (family !== 4 && family !== 6) {
    throw invalidDnsAnswer();
  }
  const address = stripAddressBrackets(candidate.address.trim().toLowerCase());
  const actualFamily = isIP(address);
  if (actualFamily !== family) {
    throw invalidDnsAnswer();
  }
  return { address, family };
}

function invalidDnsAnswer(): DestinationPolicyError {
  return new DestinationPolicyError(
    "invalid_dns_answer",
    "hostname returned an invalid DNS answer",
  );
}

function isNonPublicIpv4(address: string): boolean {
  const parts = address.split(".").map(Number);
  if (
    parts.length !== 4 ||
    parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)
  ) {
    return true;
  }
  const value = (parts[0]! << 24) | (parts[1]! << 16) | (parts[2]! << 8) | parts[3]!;
  const unsigned = value >>> 0;
  return (
    inIpv4Range(unsigned, 0x00000000, 0x00ffffff) ||
    inIpv4Range(unsigned, 0x0a000000, 0x0affffff) ||
    inIpv4Range(unsigned, 0x64400000, 0x647fffff) ||
    inIpv4Range(unsigned, 0x7f000000, 0x7fffffff) ||
    inIpv4Range(unsigned, 0xa9fe0000, 0xa9feffff) ||
    inIpv4Range(unsigned, 0xac100000, 0xac1fffff) ||
    inIpv4Range(unsigned, 0xc0000000, 0xc00000ff) ||
    inIpv4Range(unsigned, 0xc0000200, 0xc00002ff) ||
    inIpv4Range(unsigned, 0xc01fc400, 0xc01fc4ff) ||
    inIpv4Range(unsigned, 0xc034c100, 0xc034c1ff) ||
    inIpv4Range(unsigned, 0xc0586300, 0xc05863ff) ||
    inIpv4Range(unsigned, 0xc0a80000, 0xc0a8ffff) ||
    inIpv4Range(unsigned, 0xc0af3000, 0xc0af30ff) ||
    inIpv4Range(unsigned, 0xc6120000, 0xc613ffff) ||
    inIpv4Range(unsigned, 0xc6336400, 0xc63364ff) ||
    inIpv4Range(unsigned, 0xcb007100, 0xcb0071ff) ||
    inIpv4Range(unsigned, 0xe0000000, 0xffffffff)
  );
}

function inIpv4Range(value: number, start: number, end: number): boolean {
  return value >= start && value <= end;
}

const IPV6_GLOBAL_UNICAST_PREFIX = ipv6Constant("2000::");
const IPV6_LINK_LOCAL_PREFIX = ipv6Constant("fe80::");
// AWS, Google Cloud and Oracle Cloud instance metadata over IPv6.
const IPV6_METADATA_ADDRESSES = [
  ipv6Constant("fd00:ec2::254"),
  ipv6Constant("fd20:ce::254"),
  ipv6Constant("fd00:c1::a9fe:a9fe"),
];
const IPV6_NAT64_PREFIX = ipv6Constant("64:ff9b::");
const IPV6_6TO4_PREFIX = ipv6Constant("2002::");

const IPV6_SPECIAL_PREFIXES: readonly [bigint, number][] = [
  [ipv6Constant("::"), 96],
  [ipv6Constant("64:ff9b::"), 96],
  [ipv6Constant("64:ff9b:1::"), 48],
  [ipv6Constant("100::"), 64],
  // IETF protocol assignments contain globally reachable carve-outs, but they
  // are control-plane anycast/protocol addresses rather than integration
  // endpoints. Credential-bearing MCP/OAuth egress fails closed on the full
  // special-purpose block.
  [ipv6Constant("2001::"), 23],
  [ipv6Constant("2001:db8::"), 32],
  [ipv6Constant("2002::"), 16],
  [ipv6Constant("2620:4f:8000::"), 48],
  [ipv6Constant("3ffe::"), 16],
  [ipv6Constant("3fff::"), 20],
  [ipv6Constant("5f00::"), 16],
  [ipv6Constant("fc00::"), 7],
  [ipv6Constant("fe80::"), 10],
  [ipv6Constant("fec0::"), 10],
  [ipv6Constant("ff00::"), 8],
];

function hasIpv6Prefix(value: bigint, prefix: bigint, bits: number): boolean {
  const shift = 128n - BigInt(bits);
  return value >> shift === prefix >> shift;
}

function ipv4FromMappedIpv6(value: bigint): string | null {
  if (value >> 32n !== 0xffffn) {
    return null;
  }
  const embedded = Number(value & 0xffffffffn);
  return `${embedded >>> 24}.${(embedded >>> 16) & 0xff}.${(embedded >>> 8) & 0xff}.${embedded & 0xff}`;
}

function ipv4FromMappedText(address: string): string | null {
  if (!address.startsWith("::ffff:")) {
    return null;
  }
  const embedded = address.slice("::ffff:".length);
  if (isIP(embedded) === 4) {
    return embedded;
  }
  const parts = embedded.split(":");
  if (parts.length !== 2 || parts.some((part) => !/^[0-9a-f]{1,4}$/.test(part))) {
    return null;
  }
  const high = Number.parseInt(parts[0]!, 16);
  const low = Number.parseInt(parts[1]!, 16);
  return `${(high >> 8) & 0xff}.${high & 0xff}.${(low >> 8) & 0xff}.${low & 0xff}`;
}

function parseIpv6(address: string): bigint | null {
  const percent = address.indexOf("%");
  if (percent >= 0) {
    return null;
  }
  let value = address;
  if (value.includes(".")) {
    const lastColon = value.lastIndexOf(":");
    const dotted = value.slice(lastColon + 1);
    const parts = dotted.split(".").map(Number);
    if (
      parts.length !== 4 ||
      parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)
    ) {
      return null;
    }
    const hex =
      ((parts[0]! << 8) | parts[1]!).toString(16).padStart(4, "0") +
      ((parts[2]! << 8) | parts[3]!).toString(16).padStart(4, "0");
    value = `${value.slice(0, lastColon + 1)}${hex}`;
  }
  const halves = value.split("::");
  if (halves.length > 2) {
    return null;
  }
  const left = halves[0] ? halves[0].split(":") : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  if (left.concat(right).some((part) => !/^[0-9a-f]{1,4}$/i.test(part))) {
    return null;
  }
  const missing = halves.length === 2 ? 8 - left.length - right.length : 0;
  if (missing < 0 || (halves.length === 1 && missing !== 0)) {
    return null;
  }
  const groups = [...left, ...Array.from({ length: missing }, () => "0"), ...right];
  if (groups.length !== 8) {
    return null;
  }
  return groups.reduce((acc, group) => (acc << 16n) | BigInt(`0x${group}`), 0n);
}

function ipv6Constant(address: string): bigint {
  const value = parseIpv6(address);
  if (value === null) {
    throw new Error(`invalid IPv6 constant: ${address}`);
  }
  return value;
}
