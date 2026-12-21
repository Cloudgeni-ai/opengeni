// The HTTP client for the control service of Opengeni compute (compute-control;
// compute/ in this repository, its contract compute/docs/agent-link.md section
// 1). Compute owns placement, sleep and persistence; Opengeni creates a
// sandbox, wakes one no host serves, reads it, finds the sandbox a create
// request made, deletes it, and reads the keys the control service signs
// agent-link tokens with. Every request carries the team API key. Errors are `{code, message}` bodies.
//
// `create` is idempotent by `request_id`: the same id with the same body
// answers the same sandbox, so an uncertain create is retried with the SAME id
// and body, never a new one.

export type ComputeControlErrorKind =
  | "not_found"
  | "invalid"
  | "unauthorized"
  | "busy"
  | "exists"
  | "request_mismatch"
  | "request_gone"
  | "host"
  | "init_failed"
  | "no_capacity"
  | "unavailable"
  | "unknown_outcome"
  | "internal"
  /** The answer was larger than COMPUTE_CONTROL_RESPONSE_MAX_BYTES. Not
   * retried: the same request would answer the same size again. */
  | "response_too_large"
  | "transport";

const RETRYABLE_KINDS: ReadonlySet<ComputeControlErrorKind> = new Set([
  "busy",
  "host",
  "init_failed",
  "no_capacity",
  "unavailable",
  "unknown_outcome",
  "internal",
  "transport",
]);

/** The most bytes one compute control answer may carry. The largest answer,
 * the sandbox list, is about 1 KB per sandbox (about 4.6 MB for 5,400). A
 * larger answer fails with a clear error instead of being read whole into
 * the worker's memory. */
export const COMPUTE_CONTROL_RESPONSE_MAX_BYTES = 64 * 1024 * 1024;

/** The most bytes read from a failed answer: only its code and the first 500
 * characters of its message are kept. */
const COMPUTE_CONTROL_ERROR_BODY_MAX_BYTES = 64 * 1024;

/** The body as text, reading at most `maxBytes`; a longer body is cancelled
 * as soon as it passes the bound. */
async function readBoundedText(
  response: Response,
  maxBytes: number,
  tooLarge: () => Error,
): Promise<string> {
  const declared = Number(response.headers.get("content-length") ?? Number.NaN);
  if (Number.isFinite(declared) && declared > maxBytes) {
    await response.body?.cancel().catch(() => {});
    throw tooLarge();
  }
  if (!response.body) return await response.text();
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let bytes = 0;
  let text = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    bytes += value.byteLength;
    if (bytes > maxBytes) {
      await reader.cancel().catch(() => {});
      throw tooLarge();
    }
    text += decoder.decode(value, { stream: true });
  }
  return text + decoder.decode();
}

export class ComputeControlError extends Error {
  readonly name = "ComputeControlError";
  readonly kind: ComputeControlErrorKind;
  readonly status: number | null;
  /** Safe to repeat the same request (the same request_id for a create). */
  readonly retryable: boolean;
  /** Set on a `no_capacity` refusal of a box created at the large size (a
   *  wake or restart of it): a turn it parks waits in the large line. A
   *  create that fell back to the standard size, or any standard box, is
   *  unset: its refusal means the standard fleet is full. */
  refusedSize?: "large";

  constructor(input: {
    kind: ComputeControlErrorKind;
    status: number | null;
    message: string;
    cause?: unknown;
  }) {
    super(input.message, input.cause === undefined ? undefined : { cause: input.cause });
    this.kind = input.kind;
    this.status = input.status;
    this.retryable = RETRYABLE_KINDS.has(input.kind);
  }
}

export function isComputeSandboxNotFound(error: unknown): boolean {
  return error instanceof ComputeControlError && error.kind === "not_found";
}

/** Mark a `no_capacity` refusal with the size of the box it refused (see
 *  `ComputeControlError.refusedSize`); returns the error for a rethrow. */
export function markComputeRefusedSize(error: unknown, size: "standard" | "large"): unknown {
  if (size === "large" && error instanceof ComputeControlError && error.kind === "no_capacity") {
    error.refusedSize = "large";
  }
  return error;
}

/** The sandbox is gone for good: never existed, deleted, or its request's
 * sandbox was deleted. */
export function isComputeSandboxGone(error: unknown): boolean {
  return (
    error instanceof ComputeControlError &&
    (error.kind === "not_found" || error.kind === "request_gone")
  );
}

export type ComputeSandboxView = {
  id: string;
  image: string;
  config: Record<string, unknown>;
  metadata: Record<string, string>;
  /** The Opengeni agent the sandbox runs, as its create named it. */
  agent?: { workspace: string; agent: string };
  host: string | null;
  owner_epoch: number;
  created_ms: number;
};

export type ComputeWokenView = {
  waited_us: number;
  generation: number;
  host: string | null;
};

/** The agent a create names: its enrollment's ids. It holds no secret; the
 * agent is reached through its host's link to Opengeni's agent gateway. */
export type ComputeAgentInit = {
  workspace_id: string;
  agent_id: string;
  workspace_root: string;
  /** Start the agent with its own virtual desktop. */
  desktop: boolean;
};

export type ComputeCreateRequest = {
  request_id: string;
  /** The image to boot. A create names an image or a template, never both. */
  image?: string;
  /** A team template (by id or name) to boot afresh from instead of an image:
   * the disk a sandbox had when it was captured (ADR 22). */
  template?: string;
  vcpus: number;
  memory_mib: number;
  memory_request_mib?: number;
  cpu_request_millis?: number;
  /** How long its disk is in MiB, where longer than its image's. */
  disk_mib?: number;
  metadata: Record<string, string>;
  init: {
    env_vars: Record<string, string>;
    default_user?: string;
    default_workdir?: string;
    agent: ComputeAgentInit;
  };
};

/** One public key the control service signs agent-link tokens with (a JWK). */
export type ComputeLinkKey = { kty: string; crv: string; kid: string; x: string };

/** `GET /v1/link/keys`: Opengeni's own team and the control service's link keys. */
export type ComputeLinkKeys = { team: string; keys: ComputeLinkKey[] };

/** What `GET /v1/requests/{request_id}` found for a create request. */
export type ComputeRequestLookup =
  | { state: "live"; sandbox: ComputeSandboxView }
  | { state: "none" }
  | { state: "gone" };

/** A team template: a sandbox's disk captured as a stored image that creates
 * naming the template start from (ADR 22). */
export type ComputeTemplateView = {
  id: string;
  name?: string;
  /** The stored image (its content digest) sandboxes from it boot. */
  image: string;
  /** The sandbox it was captured from. */
  source: string;
  vcpus: number;
  memory_mib: number;
  disk_mib: number;
  created_ms: number;
};

/** A create that named a template the team no longer has. */
export function isComputeTemplateGone(error: unknown): boolean {
  return (
    error instanceof ComputeControlError &&
    (error.kind === "invalid" || error.kind === "not_found") &&
    /no such template/u.test(error.message)
  );
}

export type ComputeControlClientOptions = {
  baseUrl: string;
  apiKey: string;
  /** Injected for tests; defaults to the global fetch. */
  fetch?: typeof fetch;
  /** Per-attempt request deadline. Create and wake can take a while: the
   * control service answers a create once the guest kept its init, and a wake once the
   * sandbox runs. A remote disk fetch can outlast several attempts. */
  requestTimeoutMs?: number;
  /** Create and wake may wait for a VM to boot. Other operations keep their usual deadline. */
  placementTimeoutMs?: number;
  /** Bounded attempts for retryable failures (same body, same request_id). */
  maxAttempts?: number;
  sleep?: (ms: number) => Promise<void>;
  /** Clock for telling a quick `no_capacity` from one the service waited on (tests). */
  now?: () => number;
  /** Ends every request of this client: an aborted signal fails the request
   * in flight at once and stops further attempts. */
  signal?: AbortSignal;
  /** The most bytes one answer may carry (default
   * COMPUTE_CONTROL_RESPONSE_MAX_BYTES). */
  responseMaxBytes?: number;
};

const DEFAULT_REQUEST_TIMEOUT_MS = 120_000;
const DEFAULT_MAX_ATTEMPTS = 4;
/**
 * A `no_capacity` answered sooner than this did not wait for elastic
 * capacity (a fleet without an elastic wait answers at once): it is asked
 * once more, to ride out a placement race. One the service waited on is not.
 */
const NO_CAPACITY_QUICK_ANSWER_MS = 10_000;

const KNOWN_CODES: ReadonlySet<string> = new Set([
  "not_found",
  "invalid",
  "busy",
  "exists",
  "request_mismatch",
  "request_gone",
  "host",
  "init_failed",
  "no_capacity",
  "unavailable",
  "unknown_outcome",
  "internal",
]);

/** The body's `code` names the failure; the status is the fallback. */
function kindFor(status: number, code: string | undefined): ComputeControlErrorKind {
  if (status === 401 || status === 403) return "unauthorized";
  if (code && KNOWN_CODES.has(code)) return code as ComputeControlErrorKind;
  if (status === 404) return "not_found";
  if (status === 400 || status === 422) return "invalid";
  if (status === 409) return "busy";
  if (status === 410) return "request_gone";
  if (status === 502) return "host";
  if (status === 503) return "unavailable";
  if (status === 504) return "unknown_outcome";
  return "internal";
}

/** The `code` and a bounded, secret-free message of an error body. */
async function errorBody(
  response: Response,
  readText: (response: Response) => Promise<string>,
): Promise<{ code?: string; message: string }> {
  let text = "";
  try {
    text = await readText(response);
  } catch {
    return { message: `HTTP ${response.status}` };
  }
  try {
    const body = JSON.parse(text) as { code?: unknown; message?: unknown };
    const code = typeof body.code === "string" ? body.code : undefined;
    if (typeof body.message === "string" && body.message) {
      return { ...(code ? { code } : {}), message: body.message.slice(0, 500) };
    }
    return { ...(code ? { code } : {}), message: `HTTP ${response.status}` };
  } catch {
    return { message: (text || `HTTP ${response.status}`).slice(0, 500) };
  }
}

export class ComputeControlClient {
  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly fetchImpl: typeof fetch;
  private readonly requestTimeoutMs: number;
  private readonly placementTimeoutMs: number;
  private readonly maxAttempts: number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => number;
  private readonly signal: AbortSignal | undefined;
  private readonly responseMaxBytes: number;

  constructor(options: ComputeControlClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/u, "");
    this.apiKey = options.apiKey;
    this.fetchImpl = options.fetch ?? fetch;
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.placementTimeoutMs = Math.max(this.requestTimeoutMs, options.placementTimeoutMs ?? 0);
    this.maxAttempts = Math.max(1, options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS);
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.now = options.now ?? Date.now;
    this.signal = options.signal;
    this.responseMaxBytes = Math.max(
      1,
      options.responseMaxBytes ?? COMPUTE_CONTROL_RESPONSE_MAX_BYTES,
    );
  }

  /** Create (or, for a repeated request_id and body, return and wake) one
   * sandbox. Answers once the guest kept its init; its agent may not have
   * connected yet. */
  async create(body: ComputeCreateRequest): Promise<ComputeSandboxView> {
    return await this.request<ComputeSandboxView>(
      "POST",
      "/v1/sandboxes",
      body,
      this.placementTimeoutMs,
    );
  }

  /** Make the sandbox run, placing and adopting it when no host owns it (a
   * no-op when it already runs). `options` bound this one call: its
   * per-attempt deadline and how many attempts it makes. */
  async wake(
    sandboxId: string,
    options: { timeoutMs?: number; maxAttempts?: number } = {},
  ): Promise<ComputeWokenView> {
    return await this.request<ComputeWokenView>(
      "POST",
      `/v1/sandboxes/${encodeURIComponent(sandboxId)}/wake`,
      {},
      options.timeoutMs ?? this.placementTimeoutMs,
      options.maxAttempts,
    );
  }

  async get(sandboxId: string): Promise<ComputeSandboxView> {
    return await this.request<ComputeSandboxView>(
      "GET",
      `/v1/sandboxes/${encodeURIComponent(sandboxId)}`,
    );
  }

  /** A single, read-only observation of the owner's current step. Being
   * remote alone does not mean the host has admitted a fetch. */
  async fetchingDisk(sandboxId: string, timeoutMs: number): Promise<boolean> {
    const state = await this.request<{ level: string; step: string | null }>(
      "GET",
      `/v1/sandboxes/${encodeURIComponent(sandboxId)}/state`,
      undefined,
      Math.min(timeoutMs, this.requestTimeoutMs),
      1,
    );
    return state?.level === "remote" && state.step === "fetch";
  }

  /** Boot the sandbox afresh from its disk, keeping its files and shape. Its
   * running programs end; the next request wakes it on a new agent
   * connection. Never retried: after an unclear failure the box may already
   * have restarted, and a second restart would end the agent it came back
   * with and anything started on it. */
  async restart(sandboxId: string): Promise<ComputeSandboxView> {
    return await this.request<ComputeSandboxView>(
      "POST",
      `/v1/sandboxes/${encodeURIComponent(sandboxId)}/restart`,
      {},
      undefined,
      1,
    );
  }

  /** Make the sandbox's disk at least `diskMib` MiB long where it is, keeping
   * everything in it running: its guest grows its file system as it runs
   * (compute ADR 49). A disk already that long is left as it is. Asked once:
   * `busy`, `no_capacity` and `unavailable` mean its host cannot now, and
   * nothing was moved; ask again later. */
  async growDisk(
    sandboxId: string,
    diskMib: number,
    options: { timeoutMs?: number } = {},
  ): Promise<ComputeSandboxView> {
    return await this.request<ComputeSandboxView>(
      "POST",
      `/v1/sandboxes/${encodeURIComponent(sandboxId)}/grow-disk`,
      { disk_mib: diskMib },
      options.timeoutMs,
      1,
    );
  }

  /** The team's sandboxes whose metadata holds every given pair. */
  async list(metadata: Record<string, string> = {}): Promise<ComputeSandboxView[]> {
    const query = new URLSearchParams(metadata).toString();
    return await this.request<ComputeSandboxView[]>(
      "GET",
      `/v1/sandboxes${query ? `?${query}` : ""}`,
    );
  }

  /** The sandbox a create request made, so a caller that lost a create's
   * answer can find it without creating one. */
  async lookupRequest(requestId: string): Promise<ComputeRequestLookup> {
    try {
      const sandbox = await this.request<ComputeSandboxView>(
        "GET",
        `/v1/requests/${encodeURIComponent(requestId)}`,
      );
      return { state: "live", sandbox };
    } catch (error) {
      if (error instanceof ComputeControlError && error.kind === "not_found") {
        return { state: "none" };
      }
      if (error instanceof ComputeControlError && error.kind === "request_gone") {
        return { state: "gone" };
      }
      throw error;
    }
  }

  /** Delete one sandbox. An already-gone sandbox is success. */
  async delete(sandboxId: string): Promise<void> {
    try {
      await this.request<unknown>("DELETE", `/v1/sandboxes/${encodeURIComponent(sandboxId)}`);
    } catch (error) {
      if (isComputeSandboxGone(error)) return;
      throw error;
    }
  }

  /** Opengeni's team and the keys the control service signs host tokens and sandbox
   * tickets with, the current one first. */
  async linkKeys(): Promise<ComputeLinkKeys> {
    return await this.request<ComputeLinkKeys>("GET", "/v1/link/keys");
  }

  /** Capture a sandbox's disk as a new team template named `name`. The
   * control service saves the sandbox, copies its disk and stores it before
   * answering, so this can take as long as the upload; `timeoutMs` bounds it.
   * A name the team already has answers `exists`. Asked once: a repeated
   * request would start another capture, so a lost answer is for the caller
   * to look up by name. */
  async captureTemplate(
    sandboxId: string,
    name: string,
    options: { timeoutMs?: number } = {},
  ): Promise<ComputeTemplateView> {
    return await this.request<ComputeTemplateView>(
      "POST",
      `/v1/sandboxes/${encodeURIComponent(sandboxId)}/templates`,
      { name },
      options.timeoutMs,
      1,
    );
  }

  /** The team's template with this id or name, or null when it has none. */
  async getTemplate(key: string): Promise<ComputeTemplateView | null> {
    try {
      return await this.request<ComputeTemplateView>(
        "GET",
        `/v1/templates/${encodeURIComponent(key)}`,
      );
    } catch (error) {
      if (error instanceof ComputeControlError && error.kind === "not_found") return null;
      throw error;
    }
  }

  /** Delete a team template by id or name. An already-gone one is success.
   * Sandboxes already created from it keep running. */
  async deleteTemplate(key: string): Promise<void> {
    try {
      await this.request<unknown>("DELETE", `/v1/templates/${encodeURIComponent(key)}`);
    } catch (error) {
      if (error instanceof ComputeControlError && error.kind === "not_found") return;
      throw error;
    }
  }

  private async request<T>(
    method: string,
    path: string,
    body?: unknown,
    timeoutMs?: number,
    maxAttempts: number = this.maxAttempts,
  ): Promise<T> {
    let lastError: ComputeControlError | undefined;
    let askedAgainForRoom = false;
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      if (attempt > 0) await this.backoff(Math.min(8_000, 250 * 2 ** attempt));
      if (this.signal?.aborted) break;
      const startedAt = this.now();
      try {
        return await this.attempt<T>(method, path, body, timeoutMs);
      } catch (error) {
        if (!(error instanceof ComputeControlError) || !error.retryable) throw error;
        // Every host was asked and refused. Asking again within seconds
        // repeats that fan-out across the whole fleet, so the caller decides
        // when to come back (a turn parks in the sandbox capacity wait), and
        // the error stays retryable for it. A quick answer (the service did
        // not wait for elastic capacity) is asked once more to ride out a
        // placement race; one the service waited on is not asked again.
        if (error.kind === "no_capacity") {
          if (askedAgainForRoom || this.now() - startedAt >= NO_CAPACITY_QUICK_ANSWER_MS) {
            throw error;
          }
          askedAgainForRoom = true;
        }
        lastError = error;
      }
    }
    throw (
      lastError ??
      new ComputeControlError({
        kind: "transport",
        status: null,
        message: `compute control service ${method} ${path.split("?")[0]} was abandoned`,
      })
    );
  }

  /** Wait before a retry, ending early once the client's signal aborts. */
  private async backoff(ms: number): Promise<void> {
    const signal = this.signal;
    if (!signal) return await this.sleep(ms);
    if (signal.aborted) return;
    let onAbort: (() => void) | undefined;
    const aborted = new Promise<void>((resolve) => {
      onAbort = () => resolve();
      signal.addEventListener("abort", onAbort, { once: true });
    });
    try {
      await Promise.race([this.sleep(ms), aborted]);
    } finally {
      if (onAbort) signal.removeEventListener("abort", onAbort);
    }
  }

  private async attempt<T>(
    method: string,
    path: string,
    body?: unknown,
    timeoutMs: number = this.requestTimeoutMs,
  ): Promise<T> {
    const route = path.split("?")[0];
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const abandon = (): void => controller.abort();
    this.signal?.addEventListener("abort", abandon, { once: true });
    if (this.signal?.aborted) controller.abort();
    // The timeout and the caller's signal bound the whole exchange, body
    // included: a peer that sends headers and then stalls must not outlive
    // either deadline.
    const unanswered = (cause?: unknown): ComputeControlError =>
      new ComputeControlError({
        kind: "transport",
        status: null,
        message: `compute control service ${method} ${route} did not answer`,
        ...(cause === undefined ? {} : { cause }),
      });
    const ended = new Promise<never>((_, reject) => {
      const fail = (): void => reject(unanswered());
      if (controller.signal.aborted) fail();
      else controller.signal.addEventListener("abort", fail, { once: true });
    });
    ended.catch(() => {});
    const readText = (
      response: Response,
      maxBytes: number = this.responseMaxBytes,
    ): Promise<string> =>
      Promise.race([
        readBoundedText(
          response,
          maxBytes,
          () =>
            new ComputeControlError({
              kind: "response_too_large",
              status: response.status,
              message: `compute control service ${method} ${route} answered more than ${maxBytes} bytes`,
            }),
        ),
        ended,
      ]);
    try {
      let response: Response;
      try {
        response = await Promise.race([
          this.fetchImpl(`${this.baseUrl}${path}`, {
            method,
            headers: {
              "x-api-key": this.apiKey,
              accept: "application/json",
              ...(body === undefined ? {} : { "content-type": "application/json" }),
            },
            ...(body === undefined ? {} : { body: JSON.stringify(body) }),
            signal: controller.signal,
          }),
          ended,
        ]);
      } catch (error) {
        // No answer: the request may or may not have taken effect. Callers only
        // repeat idempotent requests (a create carries its request_id).
        throw error instanceof ComputeControlError ? error : unanswered(error);
      }
      if (!response.ok) {
        const { code, message } = await errorBody(response, (failed) =>
          readText(failed, Math.min(this.responseMaxBytes, COMPUTE_CONTROL_ERROR_BODY_MAX_BYTES)),
        );
        throw new ComputeControlError({
          kind: kindFor(response.status, code),
          status: response.status,
          message: `compute control service ${method} ${route}: ${message}`,
        });
      }
      let text: string;
      try {
        text = await readText(response);
      } catch (error) {
        throw error instanceof ComputeControlError ? error : unanswered(error);
      }
      if (!text) return undefined as T;
      try {
        return JSON.parse(text) as T;
      } catch (error) {
        throw new ComputeControlError({
          kind: "internal",
          status: response.status,
          message: `compute control service ${method} ${route} returned a non-JSON body`,
          cause: error,
        });
      }
    } finally {
      clearTimeout(timer);
      this.signal?.removeEventListener("abort", abandon);
    }
  }
}
