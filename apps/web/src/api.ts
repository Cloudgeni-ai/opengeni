import { heedeoSignupToken } from "@/lib/heedeo";
import { teamsAuthReturnPath } from "@/lib/teams-connect";
import type { ChatClient } from "@opengeni/sdk";
// The console primarily uses `@opengeni/sdk`. Bootstrap, managed-session,
// and optional connector routes share this authenticated request helper so
// connector-only code does not increase the core session bundle.
import {
  OpenGeniBrowserClient,
  OPENGENI_API_CONTRACT_HEADER,
  OPENGENI_API_CONTRACT_REVISION,
  OPENGENI_CORRELATION_HEADER,
} from "@opengeni/sdk/browser";
import {
  isSignInLostRejection,
  OAUTH_SIGN_IN_TO_FINISH_PATH,
  type OrganizationUserSetupPreview,
} from "@opengeni/contracts";
import { desktopAppHeaders } from "@opengeni/react/app/lib/desktop";
import { userActivityHeaders } from "./lib/user-activity";

import type { AuthSession, ClientConfig } from "@opengeni/react/app/types";
import { beginAnalyticsRequest } from "@opengeni/react/app/lib/analytics-observer";
import { beginFeedbackRequest } from "@opengeni/react/app/lib/feedback-trail";
import {
  ApiError,
  apiErrorFromResponseBody,
  isApiErrorStatus,
} from "@opengeni/react/app/lib/app-api";
import {
  organizationSecurityReturnPath,
  securityReauthenticationPath,
} from "./lib/sign-in-feedback";
import { noteClientRequestFailure } from "@opengeni/react/app/lib/client-signals";
import { signupAttribution, signupReturnPath } from "./lib/signup-attribution";
import { askForPasskey, createPasskey, type PasskeyCeremony } from "./lib/passkeys";
import { PASSKEY_STEP_UP_HANDOFF_PATH } from "@opengeni/contracts/managed-sign-in-methods";
import {
  CONSOLE_SIGN_IN_API_PATH,
  CONSOLE_SIGN_IN_APP_PATH,
} from "@opengeni/contracts/console-sign-in";
import { withAdminStepUp } from "./lib/admin-step-up";
import { browserAccountBridgeBlockersSnapshot } from "@opengeni/react/app/lib/browser-account-bridge";
import { decideDeploymentUpdate, type DeploymentUpdate } from "./lib/deployment-update";
import {
  decideVoiceDeployment,
  voiceRelaunchUrl,
  withVoiceDeploymentGuard,
  type VoiceDeploymentDecision,
} from "./lib/voice-deployment-guard";

export function resolveApiBaseUrl(value: string | undefined): string {
  return (value ?? "").replace(/\/+$/, "");
}

export const apiBaseUrl = resolveApiBaseUrl(import.meta.env.VITE_API_BASE_URL);
export const bundleDeploymentRevision = String(
  import.meta.env.VITE_OPENGENI_DEPLOYMENT_REVISION ?? "",
);
const accessKeyStorageKey = "opengeni.accessKey";
const deploymentReloadStoragePrefix = "opengeni.reloadForRevision:";
const contractReloadStoragePrefix = "opengeni.reloadForApiContract:";
let apiContractReloadTimer: number | null = null;
let apiUpdateNoticeContainer: HTMLElement | null = null;
const boundedHttp1SseTransport = "http1-bounded";
const boundedHttp1SseBatchContentType = "application/vnd.opengeni.sse-batch";
const HTTP1_BROWSER_SSE_RECONNECT_GRACE_MS = 4_000;
// A bounded HTTP/1 batch that carried events usually has more right behind it
// (a streaming answer, a Steer taking effect). Reconnect after this short
// pause instead of the idle grace, so a live answer is not shown seconds
// late; the pause still lets requests already queued for the freed
// connection go first. Empty batches keep the idle grace.
const HTTP1_BROWSER_SSE_ACTIVE_RECONNECT_GRACE_MS = 250;
const HTTP1_BROWSER_SSE_BATCH_MAX_BYTES = 512 * 1024;
// New APIs answer bounded HTTP/1 event requests from an immediate durable
// snapshot. Keep a browser-owned backstop as well: it bounds a stalled network
// response and preserves rolling compatibility with older five-second APIs.
const HTTP1_BROWSER_SSE_NATIVE_LIFETIME_MS = 11_000;
let activeAuthConfig: ClientConfig["auth"] | null = null;
let managedActorEpoch: string | null = null;
let managedActorRevision = 0;
type ManagedActorRequest = {
  abortActor: (reason: DOMException) => void;
  mutation: boolean;
  outlivesPage: boolean;
};
const managedActorRequests = new Set<ManagedActorRequest>();
let managedActorForegroundRequestCount = 0;
let managedActorForegroundIdle: Promise<void> | null = null;
let resolveManagedActorForegroundIdle: (() => void) | null = null;
const managedActorMutationListeners = new Set<() => void>();
const managedActorInvalidationListeners = new Set<() => void>();
const signInLostListeners = new Set<(reason: "signed_out" | "forbidden") => void>();
let managedActorMutationCount = 0;
const MANAGED_ACTOR_EPOCH_HEADER = "x-opengeni-actor-epoch";
const MANAGED_ACTOR_STATE_HEADER = "x-opengeni-actor-state";
// How long an answered no-content response may hold its stream open.
const NO_CONTENT_BODY_GRACE_MS = 1_000;

function abortManagedActorRequests(
  reason: DOMException,
  aborts: (sent: ManagedActorRequest) => boolean = () => true,
): void {
  for (const managedRequest of [...managedActorRequests]) {
    if (aborts(managedRequest)) managedRequest.abortActor(reason);
  }
}

function beginManagedActorForegroundRequest(): () => void {
  if (managedActorForegroundRequestCount === 0) {
    managedActorForegroundIdle = new Promise<void>((resolve) => {
      resolveManagedActorForegroundIdle = resolve;
    });
  }
  managedActorForegroundRequestCount += 1;
  let ended = false;
  return () => {
    if (ended) return;
    ended = true;
    managedActorForegroundRequestCount = Math.max(0, managedActorForegroundRequestCount - 1);
    if (managedActorForegroundRequestCount !== 0) return;
    const resolve = resolveManagedActorForegroundIdle;
    resolveManagedActorForegroundIdle = null;
    managedActorForegroundIdle = null;
    resolve?.();
  };
}

async function waitForManagedActorForegroundIdle(signal: AbortSignal): Promise<void> {
  const pendingIdle = managedActorForegroundIdle;
  if (pendingIdle === null) return;
  if (signal.aborted) throw signal.reason;
  await new Promise<void>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    void pendingIdle.then(resolve, reject).finally(() => {
      signal.removeEventListener("abort", abort);
    });
  });
  await waitForManagedActorForegroundIdle(signal);
}

export function handleManagedActorPageHide(persisted: boolean): void {
  if (persisted) return;
  abortManagedActorRequests(
    new DOMException("The document was replaced", "AbortError"),
    // Sent to finish after its page is gone, such as saving what was just typed.
    (sent) => !sent.outlivesPage,
  );
}

if (typeof window !== "undefined") {
  window.addEventListener("pagehide", (event) => {
    // A persisted page can resume from the back/forward cache with its effects
    // intact. A document that is actually being replaced cannot run React
    // cleanup reliably after teardown begins, so synchronously release every
    // actor-owned native transport before the old realm disappears.
    handleManagedActorPageHide(event.persisted);
  });
}

export { ApiError, apiErrorFromResponseBody, isApiErrorStatus };

export class AuthApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string | null,
    public readonly field: string | null,
    message: string,
  ) {
    super(message);
    this.name = "AuthApiError";
  }
}

/**
 * The console's API client is the public `@opengeni/sdk` client pointed at
 * the same API the console is served from. Auth headers are computed per
 * request (the stored access key can change at runtime) and cookies ride
 * along for managed-session deployments.
 */
export function createOpenGeniClient(
  beginSharedRead?: () => number,
  extraHeaders?: Record<string, string>,
): ChatClient<OpenGeniBrowserClient> {
  const createdAtActorRevision = managedActorRevision;
  return new OpenGeniBrowserClient({
    baseUrl: apiBaseUrl,
    beginSharedRead,
    headers: () => ({
      ...authHeaders(),
      ...userActivityHeaders(),
      ...desktopAppHeaders(),
      ...extraHeaders,
    }),
    fetch: (input, init) =>
      withAdminStepUp(
        async () => {
          const actorBound =
            activeAuthConfig?.mode === "managedSession" || managedActorEpoch !== null;
          if (actorBound) {
            if (createdAtActorRevision !== managedActorRevision) {
              throw new DOMException("The browser account changed", "AbortError");
            }
          }
          const response = await managedActorFetch(input, {
            ...init,
            // API requests need managed-session cookies. The SDK explicitly marks
            // signed object-storage requests as credential-free; preserve that
            // narrower policy instead of overriding it at the console boundary.
            credentials: init?.credentials ?? "include",
            signal: init?.signal,
          });
          handleApiContractResponse(response);
          noteSignInLost(response);
          return response;
        },
        { input, init },
      ),
  }).withSessionResponse("chat");
}

/**
 * Hear when an API request is refused because this page's sign-in is gone
 * (the server's 401 says the sign-in was missing or expired), so the app can
 * stop its background reads and sign in again instead of polling on. A 403
 * reports `"forbidden"`: with one sign-in cookie per browser, another tab may
 * have signed in a different person, so the app checks who is signed in.
 */
export function subscribeSignInLost(
  listener: (reason: "signed_out" | "forbidden") => void,
): () => void {
  signInLostListeners.add(listener);
  return () => signInLostListeners.delete(listener);
}

function noteSignInLost(response: Response): void {
  if (signInLostListeners.size === 0) return;
  if (response.status === 403) {
    for (const listener of [...signInLostListeners]) listener("forbidden");
    return;
  }
  if (response.status !== 401) return;
  void response
    .clone()
    .json()
    .then((envelope: unknown) => {
      if (!isSignInLostRejection(envelope)) return;
      for (const listener of [...signInLostListeners]) listener("signed_out");
    })
    .catch(() => undefined);
}

/**
 * Rotate the browser's accepted actor epoch before exposing any new tenant
 * state. Every older finite request is aborted and its eventual response is
 * rejected even when the underlying transport cannot be cancelled.
 */
export function configureManagedActorEpoch(epoch: string | null): void {
  if (managedActorEpoch === epoch) return;
  managedActorEpoch = epoch;
  managedActorRevision += 1;
  abortManagedActorRequests(new DOMException("The browser account changed", "AbortError"));
}

export function currentManagedActorEpoch(): string | null {
  return managedActorEpoch;
}

export function managedActorMutationBusySnapshot(): boolean {
  return managedActorMutationCount > 0;
}

export function subscribeManagedActorMutationBusy(listener: () => void): () => void {
  managedActorMutationListeners.add(listener);
  return () => managedActorMutationListeners.delete(listener);
}

export function subscribeManagedActorInvalidation(listener: () => void): () => void {
  managedActorInvalidationListeners.add(listener);
  return () => managedActorInvalidationListeners.delete(listener);
}

function updateManagedActorMutationCount(delta: 1 | -1): void {
  const before = managedActorMutationCount > 0;
  managedActorMutationCount = Math.max(0, managedActorMutationCount + delta);
  if (before !== managedActorMutationCount > 0) {
    for (const listener of managedActorMutationListeners) listener();
  }
}

function notifyManagedActorInvalidation(): void {
  for (const listener of managedActorInvalidationListeners) listener();
}

function requestMethod(input: string | URL | Request, init: RequestInit): string {
  const inherited =
    typeof Request !== "undefined" && input instanceof Request ? input.method : null;
  return String(init.method ?? inherited ?? "GET").toUpperCase();
}

export async function managedActorFetch(
  input: string | URL | Request,
  init: RequestInit = {},
): Promise<Response> {
  let finishAnalytics: (status: number | null) => void = () => {};
  // The latest requests go with a feedback report, each with its server reference.
  let finishFeedback: ReturnType<typeof beginFeedbackRequest> = () => {};
  // Same-origin API path, for the content-free failed-request signal.
  let apiPathname: string | null = null;
  let responseReceived = false;
  let receivedStatus: number | null = null;
  let correlationId: string | null = null;
  const finishRequest = (status: number) => {
    finishAnalytics(status);
    finishFeedback(status, { correlationId });
  };
  try {
    const requestUrl = new URL(
      typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
      window.location.origin,
    );
    if (
      init.credentials !== "omit" &&
      requestUrl.origin === new URL(apiBaseUrl || "/", window.location.origin).origin
    ) {
      apiPathname = requestUrl.pathname;
      finishAnalytics = beginAnalyticsRequest(requestUrl.pathname, requestMethod(input, init));
      finishFeedback = beginFeedbackRequest(requestMethod(input, init), requestUrl.pathname);
    }
  } catch {
    /* Telemetry must never affect transport. */
  }
  const acceptedEpoch = managedActorEpoch;
  const acceptedRevision = managedActorRevision;
  const controller = new AbortController();
  const inputSignal =
    init.signal ??
    (typeof Request !== "undefined" && input instanceof Request ? input.signal : null);
  let abortTarget = (reason: unknown) => controller.abort(reason);
  const abortFromCaller = () => abortTarget(inputSignal?.reason);
  if (inputSignal?.aborted) abortFromCaller();
  else inputSignal?.addEventListener("abort", abortFromCaller, { once: true });
  const actorRequest: ManagedActorRequest = {
    abortActor: (reason) => abortTarget(reason),
    mutation: !new Set(["GET", "HEAD", "OPTIONS"]).has(requestMethod(input, init)),
    outlivesPage: init.keepalive === true,
  };
  managedActorRequests.add(actorRequest);
  const tracksMutation = acceptedEpoch !== null && actorRequest.mutation;
  if (tracksMutation) updateManagedActorMutationCount(1);
  let responseOwnsCleanup = false;
  let cleaned = false;
  let endForegroundRequest = () => {};
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    endForegroundRequest();
    managedActorRequests.delete(actorRequest);
    inputSignal?.removeEventListener("abort", abortFromCaller);
    if (tracksMutation) updateManagedActorMutationCount(-1);
  };
  const headers = new Headers(
    typeof Request !== "undefined" && input instanceof Request ? input.headers : undefined,
  );
  new Headers(init.headers).forEach((value, key) => headers.set(key, value));
  const [transportInput, cleanCloseDelayMs, nativeLifetimeMs] = browserSseTransportInput(
    input,
    init,
    headers,
  );
  const boundedHttp1Sse = cleanCloseDelayMs > 0;
  if (isForegroundApiRequest(input, init, headers, boundedHttp1Sse)) {
    endForegroundRequest = beginManagedActorForegroundRequest();
  }
  if (acceptedEpoch && init.credentials !== "omit" && !headers.has(MANAGED_ACTOR_EPOCH_HEADER)) {
    headers.set(MANAGED_ACTOR_EPOCH_HEADER, acceptedEpoch);
  }
  let boundedRequestTimer: ReturnType<typeof setTimeout> | null = null;
  try {
    if (boundedHttp1Sse) {
      boundedRequestTimer = setTimeout(() => {
        controller.abort(
          new DOMException(
            "The bounded HTTP/1 stream did not complete its native response in time",
            "AbortError",
          ),
        );
      }, nativeLifetimeMs);
      await waitForManagedActorForegroundIdle(controller.signal);
    }
    const response = await fetch(transportInput, {
      ...init,
      headers,
      signal: controller.signal,
    });
    responseReceived = true;
    receivedStatus = response.status;
    correlationId = response.headers.get(OPENGENI_CORRELATION_HEADER);
    if (
      acceptedEpoch !== null &&
      response.headers.get(MANAGED_ACTOR_STATE_HEADER)?.toLowerCase() === "changed"
    ) {
      notifyManagedActorInvalidation();
    }
    const responseEpoch = response.headers.get(MANAGED_ACTOR_EPOCH_HEADER);
    const responseIsStale = () =>
      acceptedRevision !== managedActorRevision ||
      acceptedEpoch !== managedActorEpoch ||
      (acceptedEpoch !== null && responseEpoch !== null && responseEpoch !== acceptedEpoch);
    if (responseIsStale()) {
      // Actor rotation may already have errored the native body. Own the
      // cleanup rejection while preserving the caller's stale-account error.
      void response.body?.cancel().catch(() => undefined);
      throw new DOMException("Ignored a response from the previous browser account", "AbortError");
    }
    // Native fetch can expose an empty stream even when HTTP forbids a body.
    // Wrapping it would construct an invalid Response for 204/205/304 statuses.
    // Read that stream to its end rather than cancelling it: Chromium reports
    // a no-content response whose body was cancelled, or never read, as
    // net::ERR_ABORTED even though the server answered it.
    // Over HTTP/2 a server may send the headers and never end the stream, so
    // bound the read: after a grace period, abort the native fetch (which
    // rejects the pending read) and keep the answered status.
    if (
      requestMethod(input, init) === "HEAD" ||
      response.status === 204 ||
      response.status === 205 ||
      response.status === 304
    ) {
      let emptyBodyTimer: ReturnType<typeof setTimeout> | null = null;
      try {
        await Promise.race([
          response.arrayBuffer().catch(() => undefined),
          new Promise<void>((resolve) => {
            emptyBodyTimer = setTimeout(() => {
              controller.abort(
                new DOMException(
                  "The no-content response did not end its stream in time",
                  "AbortError",
                ),
              );
              resolve();
            }, NO_CONTENT_BODY_GRACE_MS);
          }),
        ]);
      } finally {
        if (emptyBodyTimer !== null) clearTimeout(emptyBodyTimer);
      }
      if (responseIsStale()) {
        throw new DOMException(
          "Ignored a response from the previous browser account",
          "AbortError",
        );
      }
      finishRequest(response.status);
      return new Response(null, {
        status: response.status,
        statusText: response.statusText,
        headers: response.headers,
      });
    }
    if (!response.body) {
      finishRequest(response.status);
      return response;
    }
    // Finite JSON is consumed before it crosses the actor boundary. Returning
    // a manual bridge over a native compressed response can leave Chromium's
    // transport lifecycle unresolved even after the source reader reaches
    // EOF. Draining here also guarantees the native body already has a
    // rejection consumer before any post-header actor abort.
    let actorResponse = response;
    const finiteSseBatch = finiteSseBatchKind(response, boundedHttp1Sse);
    const detachedResponse = isFiniteJsonResponse(response) || finiteSseBatch !== null;
    if (detachedResponse) {
      // Let the native Body consumer own finite JSON through transport
      // completion. Manually releasing its reader at decoded EOF can make
      // Chromium report ERR_ABORTED even after every JSON byte was delivered.
      // Keep the existing explicit reader lifecycle for bounded SSE batches.
      const bytes = isFiniteJsonResponse(response)
        ? await response.arrayBuffer()
        : await readFiniteResponseBytes(response);
      if (responseIsStale()) {
        throw new DOMException(
          "Ignored a response from the previous browser account",
          "AbortError",
        );
      }
      actorResponse = new Response(bytes, {
        status: response.status,
        statusText: response.statusText,
        headers: response.headers,
      });
      if (finiteSseBatch === "legacy") {
        // An older API can expose EOF for its finite text/event-stream body
        // while Chromium still accounts the native request as a live SSE
        // transport. Retire only that rolling-deployment seam. The current
        // vendor-typed response is an ordinary completed HTTP response whose
        // connection must remain reusable.
        controller.abort(
          new DOMException("The finite HTTP/1 stream body was fully detached", "AbortError"),
        );
      }
      endForegroundRequest();
    }
    // Before headers—and through a finite response drain—actor rotation aborts the
    // native fetch. A detached finite body no longer owns a network resource,
    // so only its wrapper remains actor-bound. A live body must also abort its
    // native fetch after admission: cancelling only the source reader can leave
    // Chromium's HTTP/1 request open, eventually exhausting the per-origin
    // connection pool across account switches and tabs. Abort the native fetch
    // synchronously so a pagehide cannot destroy the document before the
    // transport is released. The native reader rejection is still delivered in
    // a later microtask, after the wrapper records its fail-closed AbortError.
    const actorBodyController = new AbortController();
    const abortNativeTransport = detachedResponse
      ? undefined
      : (reason: unknown) => controller.abort(reason);
    abortTarget = detachedResponse
      ? (reason) => actorBodyController.abort(reason)
      : (reason) => {
          // Abort the native fetch before publishing the wrapper abort. The
          // wrapper's abort handler queues reader cancellation, so Chromium
          // sees the fetch signal first and cannot detach an SSE reader while
          // leaving its HTTP/1 transport alive.
          abortNativeTransport?.(reason);
          actorBodyController.abort(reason);
        };
    responseOwnsCleanup = true;
    finishRequest(response.status);
    return managedActorTrackedResponse(
      actorResponse,
      actorBodyController.signal,
      cleanup,
      abortNativeTransport,
      finiteSseBatch !== null ? cleanCloseDelayMs : 0,
      detachedResponse ? 0 : nativeLifetimeMs,
    );
  } catch (error) {
    finishAnalytics(null);
    finishFeedback(receivedStatus, {
      correlationId,
      aborted: error instanceof Error && error.name === "AbortError",
    });
    if (!responseReceived) noteClientRequestFailure(apiPathname, requestMethod(input, init), error);
    throw error;
  } finally {
    if (boundedRequestTimer !== null) clearTimeout(boundedRequestTimer);
    if (!responseOwnsCleanup) cleanup();
  }
}

/** HTTP/1 browsers cap all same-origin SSE connections across every tab at six. */
export function shouldBoundBrowserSseForProtocol(protocol: string | null | undefined): boolean {
  const normalized = protocol?.trim().toLowerCase();
  // Cross-origin ResourceTiming hides the protocol without Timing-Allow-Origin;
  // startup can also precede the first completed timing entry. Reserve HTTP/1
  // capacity until a multiplexed transport is positively observed.
  return !(
    normalized === "h2" ||
    normalized === "h2c" ||
    normalized === "h3" ||
    normalized?.startsWith("h3-")
  );
}

function browserSseTransportInput(
  input: string | URL | Request,
  init: RequestInit,
  headers: Headers,
): readonly [input: string | URL | Request, cleanCloseDelayMs: number, nativeLifetimeMs: number] {
  if (
    typeof window === "undefined" ||
    requestMethod(input, init) !== "GET" ||
    !headers.get("accept")?.toLowerCase().includes("text/event-stream") ||
    (typeof Request !== "undefined" && input instanceof Request) ||
    !shouldBoundBrowserSseForProtocol(observedApiProtocol())
  ) {
    return [input, 0, 0];
  }
  const url = new URL(String(input), window.location.href);
  url.searchParams.set("transport", boundedHttp1SseTransport);
  // Make the bounded fallback an ordinary finite HTTP request end to end.
  // The SDK parses its SSE-framed bytes directly and does not depend on this
  // media type. Avoiding `text/event-stream` at the native browser boundary
  // prevents a replaced Chromium document from retaining an orphaned SSE
  // request in the connection pool shared by every tab on this origin.
  headers.set("accept", boundedHttp1SseBatchContentType);
  return [
    typeof input === "string" ? url.toString() : url,
    HTTP1_BROWSER_SSE_RECONNECT_GRACE_MS,
    HTTP1_BROWSER_SSE_NATIVE_LIFETIME_MS,
  ];
}

function isForegroundApiRequest(
  input: string | URL | Request,
  init: RequestInit,
  headers: Headers,
  boundedHttp1Sse: boolean,
): boolean {
  if (boundedHttp1Sse || headers.get("accept")?.toLowerCase().includes("text/event-stream")) {
    return false;
  }
  try {
    const raw = typeof Request !== "undefined" && input instanceof Request ? input.url : input;
    const base = typeof window === "undefined" ? "http://opengeni.local" : window.location.href;
    // Prioritize finite reads without pausing live events behind mutations.
    // A held attention acknowledgement must still receive a newer frontier.
    return (
      new URL(String(raw), base).pathname.startsWith("/v1/") && requestMethod(input, init) === "GET"
    );
  } catch {
    return false;
  }
}

function observedApiProtocol(): string | null {
  if (typeof window === "undefined" || typeof performance === "undefined") return null;
  const apiOrigin = new URL(apiBaseUrl || window.location.origin, window.location.href).origin;
  const resources = performance.getEntriesByType("resource") as PerformanceResourceTiming[];
  for (let index = resources.length - 1; index >= 0; index -= 1) {
    const entry = resources[index];
    if (!entry?.nextHopProtocol) continue;
    try {
      if (new URL(entry.name).origin === apiOrigin) return entry.nextHopProtocol;
    } catch {
      // Ignore browser-extension and other non-URL performance entries.
    }
  }
  if (apiOrigin !== window.location.origin) return null;
  const navigation = performance.getEntriesByType("navigation")[0] as
    | PerformanceNavigationTiming
    | undefined;
  return navigation?.nextHopProtocol || null;
}

function isFiniteJsonResponse(response: Response): boolean {
  const contentType = response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
  return contentType === "application/json" || contentType?.endsWith("+json") === true;
}

function finiteSseBatchKind(
  response: Response,
  boundedHttp1Sse: boolean,
): "current" | "legacy" | null {
  // The explicit request transform is the authority boundary. Accept the
  // legacy SSE media type only inside that boundary so a new web bundle can
  // safely overlap an older API during a rolling deployment without turning
  // unrelated finite SSE responses into browser-batch transports.
  if (!boundedHttp1Sse) return null;
  const contentType = response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
  const contentLength = response.headers.get("content-length");
  const parsedContentLength = contentLength === null ? Number.NaN : Number(contentLength);
  if (
    contentLength === null ||
    !/^\d+$/.test(contentLength) ||
    !Number.isSafeInteger(parsedContentLength) ||
    parsedContentLength > HTTP1_BROWSER_SSE_BATCH_MAX_BYTES
  ) {
    return null;
  }
  if (contentType === boundedHttp1SseBatchContentType) return "current";
  return contentType === "text/event-stream" ? "legacy" : null;
}

async function readFiniteResponseBytes(response: Response): Promise<ArrayBuffer> {
  const reader = response.body!.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      chunks.push(next.value);
      length += next.value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes.buffer;
}

class ManagedActorResponse extends Response {
  override async text(): Promise<string> {
    // Gecko's native Body consumer reports an errored synthetic stream to the
    // console even when its promise rejection is handled. Read this guarded
    // stream directly so cancellation stays owned by the awaiting caller.
    // Keep native Body's single-consumption/locked-stream contract.
    if (this.bodyUsed || this.body?.locked) {
      throw new TypeError("Response body is already used or locked");
    }
    return new TextDecoder().decode(await readFiniteResponseBytes(this));
  }

  override async json(): Promise<unknown> {
    return JSON.parse(await this.text());
  }
}

export function managedActorTrackedResponse(
  response: Response,
  signal: AbortSignal,
  cleanup: () => void,
  abortNativeTransport?: (reason: unknown) => void,
  cleanCloseDelayMs = 0,
  nativeLifetimeMs = 0,
): Response {
  const reader = response.body!.getReader();
  let settled = false;
  let readerReleased = false;
  let deliveredBytes = 0;
  let actorAbortReason: unknown | null = null;
  let cleanSeamGrace: Promise<void> | null = null;
  let lifetimeTimer: ReturnType<typeof setTimeout> | null = null;
  const releaseReader = () => {
    if (readerReleased) return;
    try {
      reader.releaseLock();
      readerReleased = true;
    } catch {
      // A pending read owns the lock until it settles; its completion path
      // retries this release before returning to the downstream consumer.
    }
  };
  const settle = () => {
    if (settled) return false;
    settled = true;
    if (lifetimeTimer !== null) {
      clearTimeout(lifetimeTimer);
      lifetimeTimer = null;
    }
    signal.removeEventListener("abort", abortBody);
    cleanup();
    return true;
  };
  const abortBody = () => {
    if (settled) return;
    const reason = signal.reason ?? new DOMException("The browser account changed", "AbortError");
    actorAbortReason = reason;
    settle();
    // The native fetch signal is aborted before this wrapper signal. Start
    // cancelling its locked reader in the same task as well: a pagehide can
    // destroy this realm before a queued microtask runs, leaving Chromium's
    // old HTTP/1 stream alive and starving the replacement document's finite
    // reads. The returned promise already owns any asynchronous rejection;
    // the wrapper still publishes its AbortError only from the consumer's
    // pull path below.
    void reader
      .cancel(reason)
      .catch(() => undefined)
      .finally(releaseReader);
  };
  const beginCleanSeam = () => {
    if (settled || cleanSeamGrace !== null) return;
    const reason = new DOMException(
      "The bounded HTTP/1 stream reached its native lifetime",
      "AbortError",
    );
    cleanSeamGrace = abortableDelay(cleanCloseDelayMs, signal);
    // The browser signal must be aborted before its locked reader is
    // cancelled. This owns the native request lifecycle even when the API's
    // clean terminal chunk never releases Chromium's connection accounting.
    abortNativeTransport?.(reason);
    void reader
      .cancel(reason)
      .catch(() => undefined)
      .finally(releaseReader);
  };
  const closeCleanSeam = async (controller: ReadableStreamDefaultController<Uint8Array>) => {
    await cleanSeamGrace;
    if (actorAbortReason !== null) {
      controller.error(actorAbortReason);
      return;
    }
    releaseReader();
    if (settle()) controller.close();
  };
  // Keep actor-abort rejection consumer-owned. WebKit can report a stream
  // error raised directly inside the abort event as an unhandled page error
  // before the SDK has attached its body reader. Zero buffering also prevents
  // the wrapper from pulling an old response merely to fill an internal queue.
  const body = new ReadableStream<Uint8Array>(
    {
      start() {
        signal.addEventListener("abort", abortBody, { once: true });
        if (signal.aborted) abortBody();
      },
      async pull(controller) {
        if (actorAbortReason !== null) {
          controller.error(actorAbortReason);
          return;
        }
        if (settled) return;
        if (cleanSeamGrace !== null) {
          await closeCleanSeam(controller);
          return;
        }
        try {
          const next = await reader.read();
          if (actorAbortReason !== null) {
            controller.error(actorAbortReason);
            return;
          }
          if (cleanSeamGrace !== null) {
            await closeCleanSeam(controller);
            return;
          }
          if (next.done) {
            // The native body has reached EOF and its HTTP/1 connection is now
            // free. Keep the wrapper logically live for a short grace period
            // so already-queued finite reads win the browser's newly available
            // slots before the SDK reconnects this durable stream. A batch
            // that carried events reconnects sooner: more are likely queued.
            if (cleanCloseDelayMs > 0) {
              await abortableDelay(
                deliveredBytes > 0
                  ? Math.min(cleanCloseDelayMs, HTTP1_BROWSER_SSE_ACTIVE_RECONNECT_GRACE_MS)
                  : cleanCloseDelayMs,
                signal,
              );
            }
            if (actorAbortReason !== null) {
              controller.error(actorAbortReason);
              return;
            }
            releaseReader();
            if (settle()) controller.close();
            return;
          }
          deliveredBytes += next.value.byteLength;
          controller.enqueue(next.value);
        } catch (error) {
          releaseReader();
          if (actorAbortReason !== null) {
            controller.error(actorAbortReason);
          } else if (cleanSeamGrace !== null) {
            await closeCleanSeam(controller);
          } else if (settle()) {
            controller.error(error);
          }
        }
      },
      async cancel(reason) {
        const ownsSettlement = settle();
        if (ownsSettlement) abortNativeTransport?.(reason);
        // Let the native fetch abort propagate before detaching its reader. In
        // Chromium the inverse order can leave the HTTP/1 request open even
        // though the JavaScript ReadableStream has been cancelled.
        if (ownsSettlement && abortNativeTransport) await Promise.resolve();
        try {
          await reader.cancel(reason);
        } finally {
          releaseReader();
        }
      },
    },
    { highWaterMark: 0 },
  );
  if (nativeLifetimeMs > 0 && abortNativeTransport) {
    lifetimeTimer = setTimeout(beginCleanSeam, nativeLifetimeMs);
  }
  return new ManagedActorResponse(body, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}

async function abortableDelay(delayMs: number, signal: AbortSignal): Promise<void> {
  if (delayMs <= 0 || signal.aborted) return;
  await new Promise<void>((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, delayMs);
    signal.addEventListener("abort", done, { once: true });
  });
}

export function getStoredAccessKey(): string | null {
  if (typeof localStorage === "undefined") {
    return null;
  }
  const value = localStorage.getItem(accessKeyStorageKey);
  return value && value.trim().length > 0 ? value : null;
}

export function setStoredAccessKey(value: string): void {
  if (typeof localStorage === "undefined") {
    return;
  }
  localStorage.setItem(accessKeyStorageKey, value);
}

export function clearStoredAccessKey(): void {
  if (typeof localStorage === "undefined") {
    return;
  }
  localStorage.removeItem(accessKeyStorageKey);
}

const managedSignInKey = "opengeni.managedSignIn";

/** Whether this deployment used managed sign-in the last time this browser loaded it. */
export function managedSignInExpected(): boolean {
  try {
    return localStorage.getItem(managedSignInKey) === "1";
  } catch {
    return false;
  }
}

function rememberManagedSignIn(auth: ClientConfig["auth"]): void {
  try {
    if (auth.mode === "managedSession") localStorage.setItem(managedSignInKey, "1");
    else localStorage.removeItem(managedSignInKey);
  } catch {
    // Storage is blocked: the next load reads the sign-in after the configuration.
  }
}

export function configureClientAuth(auth: ClientConfig["auth"]): void {
  activeAuthConfig = auth;
}

export function authHeadersForAccessKey(
  value: string | null,
  auth: ClientConfig["auth"] | null = activeAuthConfig,
): Record<string, string> {
  if (!value) {
    return {};
  }
  if (auth?.mode === "deploymentKey") {
    return { "x-opengeni-access-key": value };
  }
  if (auth?.mode === "configuredToken") {
    return { authorization: `Bearer ${value}` };
  }
  return {};
}

function authHeaders(): Record<string, string> {
  return authHeadersForAccessKey(getStoredAccessKey());
}

export async function requestResponse(path: string, init?: RequestInit): Promise<Response> {
  return await withAdminStepUp(
    async () => {
      const response = await managedActorFetch(`${apiBaseUrl}${path}`, {
        ...init,
        credentials: "include",
        headers: {
          "content-type": "application/json",
          [OPENGENI_API_CONTRACT_HEADER]: OPENGENI_API_CONTRACT_REVISION,
          ...authHeaders(),
          ...userActivityHeaders(),
          ...desktopAppHeaders(),
          ...init?.headers,
        },
      });
      handleApiContractResponse(response);
      return response;
    },
    { input: path, init },
  );
}

export async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await requestResponse(path, init);
  if (!response.ok) {
    handleApiContractResponse(response);
    const text = await response.text();
    throw apiErrorFromResponseBody(response.status, text);
  }
  return (await response.json()) as T;
}

async function authRequest<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await managedActorFetch(`${apiBaseUrl}/v1/auth${path}`, {
    ...init,
    credentials: "include",
    headers: {
      "content-type": "application/json",
      [OPENGENI_API_CONTRACT_HEADER]: OPENGENI_API_CONTRACT_REVISION,
      ...init?.headers,
    },
  });
  if (!response.ok) {
    handleApiContractResponse(response);
    const text = await response.text();
    let code: string | null = null;
    let message = "Authentication request failed";
    try {
      const body = JSON.parse(text) as {
        code?: unknown;
        message?: unknown;
        error?: { code?: unknown; message?: unknown; details?: { managedAuthCode?: unknown } };
      };
      // Better Auth emits a flat body; API admission failures use the common
      // envelope and retain their auth-specific code in safe details.
      const payload = body.error ?? body;
      const authCode = body.error?.details?.managedAuthCode;
      if (typeof authCode === "string" && authCode.trim()) {
        code = authCode.trim();
      }
      if (code === null && typeof payload.code === "string" && payload.code.trim()) {
        code = payload.code.trim();
      }
      if (typeof payload.message === "string" && payload.message.trim()) {
        message = payload.message.trim();
      }
    } catch {
      // Better Auth normally returns JSON. Keep malformed/upstream bodies out
      // of user-facing errors while retaining the HTTP status for mapping.
    }
    const fieldMatch = message.match(/^\[body\.([A-Za-z][A-Za-z0-9_]*)\]\s*/u);
    const field = fieldMatch?.[1] ?? null;
    if (fieldMatch) {
      message = message.slice(fieldMatch[0].length).trim() || "Invalid value";
    }
    throw new AuthApiError(response.status, code, field, message);
  }
  return (await response.json()) as T;
}

export async function fetchAuthSession(): Promise<AuthSession | null> {
  return await authRequest<AuthSession | null>("/get-session", {
    method: "GET",
  });
}

export async function signUpEmail(input: {
  signupChallengeToken?: string;
  setupCode?: string;
  name: string;
  email: string;
  password: string;
}): Promise<unknown> {
  const attribution = signupAttribution();
  const heedeoToken = await heedeoSignupToken();
  return await authRequest<unknown>("/sign-up/email", {
    method: "POST",
    body: JSON.stringify({
      ...input,
      ...(heedeoToken ? { heedeoToken } : {}),
      // The verification link returns here with a one-shot marker and the
      // first-touch campaign parameters; no browser storage is involved.
      callbackURL: signupReturnPath(authReturnBase(), "email_verified"),
      // Normalized server-side into a closed acquisition-source metric label.
      ...(attribution ? { opengeniAttribution: attribution } : {}),
    }),
  });
}

export type SelfServiceOrganizationOnboardingState =
  | "required"
  | "invitation_pending"
  | "unavailable"
  | "complete";

export async function getSelfServiceOrganizationOnboardingStatus(): Promise<{
  state: SelfServiceOrganizationOnboardingState;
}> {
  return await authRequest<{ state: SelfServiceOrganizationOnboardingState }>(
    "/organization-onboarding",
    { method: "GET" },
  );
}

export async function completeSelfServiceOrganizationSetup(input: {
  organizationName: string;
  operationId: string;
  /** The signup answer to "How do you want to use Opengeni?", kept on the organization. */
  useCase?: "everyday" | "embed" | "cloud";
}): Promise<{
  status: "complete";
  organizationId: string;
  personalWorkspaceId: string;
}> {
  return await authRequest<{
    status: "complete";
    organizationId: string;
    personalWorkspaceId: string;
  }>("/organization-onboarding", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

/**
 * The person went Back after their organization exists and chose again: their
 * new answer becomes the current one, so the new-chat page follows it on every
 * device.
 */
export async function changeSignupUseCase(input: {
  organizationId: string;
  useCase: "everyday" | "embed" | "cloud";
}): Promise<{ useCase: "everyday" | "embed" | "cloud" }> {
  return await authRequest<{ useCase: "everyday" | "embed" | "cloud" }>(
    "/organization-onboarding/use-case",
    { method: "PUT", body: JSON.stringify(input) },
  );
}

export async function completeOrganizationUserSetup(input: {
  token: string;
  name: string;
  password: string;
  operationId: string;
}): Promise<{ status: "complete" }> {
  return await authRequest<{ status: "complete" }>("/organization-setup", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export async function previewOrganizationUserSetup(input: {
  token: string;
}): Promise<OrganizationUserSetupPreview> {
  return await authRequest<OrganizationUserSetupPreview>("/organization-setup/preview", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export async function sendVerificationEmail(input: {
  email: string;
}): Promise<{ status: boolean }> {
  return await authRequest<{ status: boolean }>("/send-verification-email", {
    method: "POST",
    body: JSON.stringify({
      ...input,
      callbackURL: signupReturnPath(authReturnBase(), "email_verified"),
    }),
  });
}

export async function signInEmail(input: {
  email: string;
  password: string;
  rememberMe?: boolean;
  signupChallengeToken?: string;
}): Promise<unknown> {
  return await authRequest<unknown>("/sign-in/email", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

/** Signs in with a passkey the browser offers; leaves the session cookie set. */
export async function signInPasskey(): Promise<unknown> {
  const ceremony = await authRequest<PasskeyCeremony>("/passkey/sign-in/options", {
    method: "POST",
    body: "{}",
  });
  const response = await askForPasskey(ceremony);
  return await authRequest<unknown>("/passkey/sign-in", {
    method: "POST",
    body: JSON.stringify({ challengeId: ceremony.challengeId, response }),
  });
}

/** How long a step-up request may take before the dialog says so, apart from the passkey prompt. */
const STEP_UP_REQUEST_TIMEOUT_MS = 30_000;

function stepUpRequestDeadline(): { signal?: AbortSignal } {
  return typeof AbortSignal.timeout === "function"
    ? { signal: AbortSignal.timeout(STEP_UP_REQUEST_TIMEOUT_MS) }
    : {};
}

/**
 * Confirms it's this signed-in person with one of their passkeys. With a
 * handoff, the answer carries the one-time code for the app that handed it
 * over.
 */
async function stepUpWithPasskey(handoffId?: string): Promise<{ code?: string }> {
  const ceremony = await authRequest<PasskeyCeremony>("/passkey/step-up/options", {
    method: "POST",
    body: JSON.stringify(handoffId ? { handoffId } : {}),
    ...stepUpRequestDeadline(),
  });
  const response = await askForPasskey(ceremony);
  return await authRequest<{ code?: string }>("/passkey/step-up", {
    method: "POST",
    body: JSON.stringify({ challengeId: ceremony.challengeId, response }),
    ...stepUpRequestDeadline(),
  });
}

/** Confirms it's this signed-in person with one of their passkeys, for admin changes. */
export async function confirmAdminWithPasskey(): Promise<void> {
  await stepUpWithPasskey();
}

/** Confirms an app's handoff in this browser; returns the code to type into the app. */
export async function confirmPasskeyHandoff(handoffId: string): Promise<string> {
  const { code } = await stepUpWithPasskey(handoffId);
  if (!code) throw new Error("The server didn't return a code");
  return code;
}

/** A step-up for this session, confirmed in the person's own browser (see `PASSKEY_STEP_UP_HANDOFF_PATH`). */
export type PasskeyStepUpHandoff = {
  handoffId: string;
  expiresAt: string;
  expiresInSeconds: number;
};

export async function startPasskeyStepUpHandoff(): Promise<PasskeyStepUpHandoff> {
  return await authRequest<PasskeyStepUpHandoff>("/passkey/step-up/handoff", {
    method: "POST",
    body: "{}",
    ...stepUpRequestDeadline(),
  });
}

/** This session claims its handoff with the code the browser showed, which confirms it. */
export async function claimPasskeyStepUpHandoff(handoffId: string, code: string): Promise<void> {
  await authRequest<unknown>(`/passkey/step-up/handoff/${encodeURIComponent(handoffId)}/claim`, {
    method: "POST",
    body: JSON.stringify({ code }),
    ...stepUpRequestDeadline(),
  });
}

/** Creates an account with only a name and a new passkey, and signs in to it. */
export async function signUpPasskey(input: {
  name: string;
  signupChallengeToken?: string;
}): Promise<unknown> {
  // Identify alongside the ceremony so the passkey prompt never waits on it.
  const heedeo = heedeoSignupToken();
  const ceremony = await authRequest<PasskeyCeremony>("/passkey/sign-up/options", {
    method: "POST",
    body: JSON.stringify(input),
  });
  const response = await createPasskey(ceremony);
  const heedeoToken = await heedeo;
  return await authRequest<unknown>("/passkey/sign-up", {
    method: "POST",
    body: JSON.stringify({
      challengeId: ceremony.challengeId,
      response,
      ...(heedeoToken ? { heedeoToken } : {}),
    }),
  });
}

/**
 * Where sign-in returns: home, or the agent, app or Site sign-in page a
 * signed-out person started from, so the pending sign-in continues instead of
 * being lost.
 */
function authReturnBase(): string {
  if (typeof window === "undefined") return "/";
  const teamsReturn = teamsAuthReturnPath(window.location);
  if (teamsReturn) return teamsReturn;
  const organizationSecurity = organizationSecurityReturnPath(
    window.location.pathname,
    window.location.search,
  );
  if (organizationSecurity) return organizationSecurity;
  return window.location.pathname === "/connect-agent" ||
    window.location.pathname === "/native-sign-in" ||
    window.location.pathname === CONSOLE_SIGN_IN_APP_PATH ||
    window.location.pathname === PASSKEY_STEP_UP_HANDOFF_PATH ||
    window.location.pathname === "/site-auth/authorize" ||
    window.location.pathname === OAUTH_SIGN_IN_TO_FINISH_PATH
    ? `${window.location.pathname}${window.location.search}`
    : "/";
}

export async function startManagedSocialSignIn(
  provider: "google" | "github" | "apple" | "microsoft",
  signupChallengeToken?: string,
): Promise<void> {
  const reauthentication = window.location.pathname === "/settings/security";
  const returnUrl = (path: string) => new URL(path, window.location.origin).toString();
  const callbackURL = returnUrl(
    reauthentication
      ? securityReauthenticationPath(window.location.search)
      : signupReturnPath(authReturnBase(), `${provider}_signin`),
  );
  const attribution = reauthentication ? null : signupAttribution();
  // A social sign-in may create an account, so each one identifies.
  const heedeoToken = reauthentication ? undefined : await heedeoSignupToken();
  const response = await authRequest<{ url?: unknown }>("/sign-in/social", {
    method: "POST",
    body: JSON.stringify({
      provider,
      ...(signupChallengeToken ? { signupChallengeToken } : {}),
      ...(heedeoToken ? { heedeoToken } : {}),
      callbackURL,
      errorCallbackURL: reauthentication
        ? callbackURL
        : returnUrl(signupReturnPath(authReturnBase())),
      // Better Auth sends newly created accounts here instead of callbackURL.
      ...(reauthentication
        ? {}
        : {
            newUserCallbackURL: returnUrl(signupReturnPath(authReturnBase(), `${provider}_signup`)),
          }),
      disableRedirect: true,
      // Kept in server-side OAuth state for the callback's sign-up metric.
      ...(attribution ? { additionalData: { opengeniAttribution: attribution } } : {}),
    }),
  });
  if (typeof response.url !== "string") {
    throw new Error("The sign-in provider did not return an authorization URL");
  }
  window.location.assign(response.url);
}

export async function signOutManaged(): Promise<unknown> {
  return await authRequest<unknown>("/sign-out", { method: "POST" });
}

async function managedBrowserMutation<T>(path: string, body: unknown): Promise<T> {
  const response = await managedActorFetch(`${apiBaseUrl}${path}`, {
    method: "POST",
    credentials: "include",
    // Managed-session mutations intentionally authenticate only with the
    // Better Auth cookie. The contract header is protocol negotiation, not an
    // access-key/bearer credential, and is required by the API before routing
    // protected state changes.
    headers: {
      "content-type": "application/json",
      [OPENGENI_API_CONTRACT_HEADER]: OPENGENI_API_CONTRACT_REVISION,
    },
    body: JSON.stringify(body),
  });
  if (!response.ok) {
    handleApiContractResponse(response);
    throw apiErrorFromResponseBody(response.status, await response.text());
  }
  return (await response.json()) as T;
}

/**
 * Opengeni Console's sign-in handoff, on the app host: a one-time code for the
 * Console origin, returned as the Console callback to go to. Cookie-only, like
 * every sign-in mutation.
 */
export async function authorizeConsoleSignIn(input: {
  consoleOrigin: string;
  returnPath: string;
  codeChallenge: string;
}): Promise<{ redirectUrl: string }> {
  return await managedBrowserMutation<{ redirectUrl: string }>(
    `${CONSOLE_SIGN_IN_API_PATH}/authorize`,
    input,
  );
}

export type CodexResetRedemptionPreparation = {
  attemptId: string;
  confirmationToken: string;
  expiresAt: string;
  resumable: boolean;
  recoveryStatus: "provider_started" | "completed" | null;
};

export type CodexResetRedemptionResult = {
  status: "completed";
  attemptId: string;
  outcome: "reset" | "nothingToReset" | "noCredit" | "alreadyRedeemed";
  overview: null;
};

/**
 * Browser-only reset-credit preparation. This intentionally bypasses the SDK
 * and all configured bearer/deployment headers: only the Better Auth cookie is
 * allowed to authenticate the irreversible route.
 */
export async function prepareCodexResetRedemption(
  workspaceId: string,
  accountId: string,
  input: { attemptId: string; creditId: string },
): Promise<CodexResetRedemptionPreparation> {
  return await managedBrowserMutation<CodexResetRedemptionPreparation>(
    `/v1/workspaces/${encodeURIComponent(workspaceId)}/codex/accounts/${encodeURIComponent(accountId)}/reset-credits/prepare`,
    input,
  );
}

/** The sole browser mutation that can redeem one provider reset credit. */
export async function redeemCodexResetCredit(
  workspaceId: string,
  accountId: string,
  input: {
    attemptId: string;
    creditId: string;
    confirmationToken: string;
    confirmation: "REDEEM_USAGE_LIMIT_RESET";
  },
): Promise<CodexResetRedemptionResult> {
  return await managedBrowserMutation<CodexResetRedemptionResult>(
    `/v1/workspaces/${encodeURIComponent(workspaceId)}/codex/accounts/${encodeURIComponent(accountId)}/reset-credits/redeem`,
    input,
  );
}

/**
 * The same browser-only preparation for an organization account, from the
 * organization's Models page: an organization administrator in their own
 * browser, whether or not any workspace uses the account.
 */
export async function prepareOrganizationCodexResetRedemption(
  organizationId: string,
  accountId: string,
  input: { attemptId: string; creditId: string },
): Promise<CodexResetRedemptionPreparation> {
  return await managedBrowserMutation<CodexResetRedemptionPreparation>(
    `/v1/organizations/${encodeURIComponent(organizationId)}/codex/accounts/${encodeURIComponent(accountId)}/reset-credits/prepare`,
    input,
  );
}

/** Redeems one organization account's reset credit, browser cookie only. */
export async function redeemOrganizationCodexResetCredit(
  organizationId: string,
  accountId: string,
  input: {
    attemptId: string;
    creditId: string;
    confirmationToken: string;
    confirmation: "REDEEM_USAGE_LIMIT_RESET";
  },
): Promise<CodexResetRedemptionResult> {
  return await managedBrowserMutation<CodexResetRedemptionResult>(
    `/v1/organizations/${encodeURIComponent(organizationId)}/codex/accounts/${encodeURIComponent(accountId)}/reset-credits/redeem`,
    input,
  );
}

// Request uses the same public auth boundary as sign-in and returns no account
// existence information. Better Auth sends a link only for an eligible account.
export async function requestPasswordReset(email: string): Promise<unknown> {
  return await authRequest<unknown>("/request-password-reset", {
    method: "POST",
    body: JSON.stringify({ email, redirectTo: "/reset-password" }),
  });
}

// Completes a password reset. `token` comes from the emailed link
// (`<PUBLIC_BASE_URL>/reset-password?token=…`); Better Auth mounts this at
// `/v1/auth/reset-password` and expects `{ newPassword, token }`.
export async function resetPassword(input: {
  newPassword: string;
  token: string;
}): Promise<unknown> {
  return await authRequest<unknown>("/reset-password", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export async function fetchClientConfig(
  signal?: AbortSignal,
  workspaceId?: string,
): Promise<ClientConfig> {
  const path = workspaceId
    ? `/v1/config/client?workspaceId=${encodeURIComponent(workspaceId)}`
    : "/v1/config/client";
  const config = await request<ClientConfig>(path, { signal });
  signal?.throwIfAborted();
  reloadIfStaleApiContract(config);
  reloadIfStaleDeployment(config);
  configureClientAuth(config.auth);
  rememberManagedSignIn(config.auth);
  return config;
}

/** Check the deployment without changing the mounted app's auth or configuration. */
export async function checkDeploymentRevision(signal: AbortSignal): Promise<void> {
  const config = await request<ClientConfig>("/v1/config/client", { signal });
  signal.throwIfAborted();
  // Only a reload waits for quiet: one stalled read must not hold the notice back.
  updateDeploymentNotice(config);
  await waitForManagedActorForegroundIdle(signal);
  signal.throwIfAborted();
  reloadIfStaleApiContract(config);
  reloadIfStaleDeployment(config);
}

export function shouldReloadForApiContractRevision(
  config: { apiContractRevision: string },
  bundleRevision: string = OPENGENI_API_CONTRACT_REVISION,
  storage: Pick<Storage, "getItem" | "setItem"> | null = typeof sessionStorage === "undefined"
    ? null
    : sessionStorage,
): boolean {
  if (!config.apiContractRevision || config.apiContractRevision === bundleRevision || !storage) {
    return false;
  }
  const key = `${contractReloadStoragePrefix}${config.apiContractRevision}`;
  if (storage.getItem(key) === bundleRevision) {
    return false;
  }
  storage.setItem(key, bundleRevision);
  return true;
}

function handleApiContractResponse(response: Response): void {
  const apiContractRevision = response.headers.get(OPENGENI_API_CONTRACT_HEADER);
  if (!apiContractRevision || apiContractRevision === OPENGENI_API_CONTRACT_REVISION) {
    return;
  }
  reloadForApiContract({ apiContractRevision });
}

function reloadIfStaleApiContract(config: { apiContractRevision: string }): void {
  if (config.apiContractRevision !== OPENGENI_API_CONTRACT_REVISION) {
    reloadForApiContract(config);
  }
}

function reloadForApiContract(config: { apiContractRevision: string }): void {
  const needsReload =
    Boolean(config.apiContractRevision) &&
    config.apiContractRevision !== OPENGENI_API_CONTRACT_REVISION &&
    typeof sessionStorage !== "undefined" &&
    sessionStorage.getItem(`${contractReloadStoragePrefix}${config.apiContractRevision}`) !==
      OPENGENI_API_CONTRACT_REVISION;
  showApiUpdateNotice(needsReload && !automaticReloadBlocked());
  if (!needsReload || typeof window === "undefined" || apiContractReloadTimer !== null) return;
  apiContractReloadTimer = window.setTimeout(() => {
    apiContractReloadTimer = null;
    // Work can start while the update notice is visible. Check again before
    // consuming the guard so a deferred update can still reload later.
    const reload = !automaticReloadBlocked() && shouldReloadForApiContractRevision(config);
    showApiUpdateNotice(reload);
    if (reload) window.location.reload();
  }, 150);
}

/** The stock app reserves layout space for the existing update notice. */
export function mountApiUpdateNotice(container: HTMLElement | null): void {
  apiUpdateNoticeContainer = container;
  if (container) {
    const notice = document.getElementById("opengeni-api-update-notice");
    if (notice) container.append(notice);
  }
}

/** Exported for the desktop notices fixture (apps/web/test/desktop-notices-fixture.tsx). */
export function showApiUpdateNotice(willReload: boolean): void {
  if (typeof document === "undefined") {
    return;
  }
  const existing = document.getElementById("opengeni-api-update-notice");
  const notice = existing ?? document.createElement("div");
  notice.id = "opengeni-api-update-notice";
  notice.setAttribute("role", "status");
  // A notice across the top of the app (styled in apps/web/src/styles.css);
  // in the desktop app it sits below the window bar and also moves the window.
  notice.setAttribute("data-app-notice", "");
  notice.setAttribute("data-window-drag", "");
  const message = document.createElement("span");
  message.textContent = willReload ? "Opengeni updated — reloading…" : "Opengeni updated.";
  if (willReload) {
    notice.replaceChildren(message);
  } else {
    // The same words in a browser tab and in the desktop app: Reload is the
    // one action, so the notice needs no instructions.
    const reload = document.createElement("button");
    reload.type = "button";
    reload.textContent = "Reload";
    reload.addEventListener("click", () => {
      // Counts as this tab's one reload for that build, like an automatic one.
      if (noticedDeploymentRevision)
        shouldReloadForDeploymentRevision({ deploymentRevision: noticedDeploymentRevision });
      window.location.reload();
    });
    notice.replaceChildren(message, reload);
  }
  if (!existing) {
    (apiUpdateNoticeContainer ?? document.body).append(notice);
  }
}

export function shouldReloadForDeploymentRevision(
  config: Pick<ClientConfig, "deploymentRevision">,
  bundleRevision = bundleDeploymentRevision,
  storage: Pick<Storage, "getItem" | "setItem"> | null = typeof sessionStorage === "undefined"
    ? null
    : sessionStorage,
): boolean {
  if (
    !bundleRevision ||
    !config.deploymentRevision ||
    bundleRevision === config.deploymentRevision ||
    !storage
  ) {
    return false;
  }
  const key = `${deploymentReloadStoragePrefix}${config.deploymentRevision}`;
  if (storage.getItem(key) === bundleRevision) {
    return false;
  }
  storage.setItem(key, bundleRevision);
  return true;
}

function automaticReloadBlocked(): boolean {
  // Leave in-flight requests and the existing composer draft/upload guards in
  // charge of foreground work. Consume the loop guard only when reload is safe.
  return (
    typeof window === "undefined" ||
    document.visibilityState === "hidden" ||
    navigator.onLine === false ||
    managedActorForegroundRequestCount > 0 ||
    [...managedActorRequests].some((pendingRequest) => pendingRequest.mutation) ||
    hasUnfinishedWork()
  );
}

/** An unsent message, an unsettled upload or an unfinished save in this tab. */
function hasUnfinishedWork(): boolean {
  return browserAccountBridgeBlockersSnapshot().some(({ inspect }) => inspect() !== null);
}

/** Whether live voice may start on this bundle, must reload first, or should prompt. */
export async function checkVoiceDeployment(): Promise<VoiceDeploymentDecision> {
  const config = await request<ClientConfig>("/v1/config/client");
  return decideVoiceDeployment(
    {
      bundleRevision: bundleDeploymentRevision,
      serverRevision: config.deploymentRevision ?? "",
      bundleContract: OPENGENI_API_CONTRACT_REVISION,
      serverContract: config.apiContractRevision ?? "",
    },
    {
      reloadBlocked: voiceReloadBlocked(),
      storage: typeof sessionStorage === "undefined" ? null : sessionStorage,
    },
  );
}

/**
 * The user just asked for voice, so ordinary reads in flight may be dropped;
 * unsent drafts, uploads, and mutations still keep the tab as it is.
 */
function voiceReloadBlocked(): boolean {
  return (
    typeof window === "undefined" ||
    navigator.onLine === false ||
    [...managedActorRequests].some((pendingRequest) => pendingRequest.mutation) ||
    hasUnfinishedWork()
  );
}

/** A stale tab that cannot reload right now says so plainly. */
export function showVoiceUpdatePrompt(): void {
  showApiUpdateNotice(false);
}

/**
 * The client a voice call runs on. Live voice starts only from the current
 * build: a stale tab reloads once onto `sessionHref()` and resumes voice there
 * via `?realtime=`.
 */
export function voiceRealtimeClient<
  C extends { beginSessionRealtime: (...args: never[]) => Promise<unknown> },
>(client: C, sessionHref: () => string): C {
  return withVoiceDeploymentGuard(client, {
    decide: checkVoiceDeployment,
    relaunch: (model) => window.location.assign(voiceRelaunchUrl(sessionHref(), model)),
    prompt: showVoiceUpdatePrompt,
  });
}

/** The server build the notice on screen is about, when a newer build put it there. */
let noticedDeploymentRevision: string | null = null;

/** Shows or removes the notice for a newer build, and says what this tab should do. */
function updateDeploymentNotice(config: ClientConfig): DeploymentUpdate {
  if (typeof window === "undefined" || typeof sessionStorage === "undefined") return "none";
  const server = config.deploymentRevision ?? "";
  const update = decideDeploymentUpdate(
    { bundle: bundleDeploymentRevision, server },
    {
      alreadyReloaded:
        sessionStorage.getItem(`${deploymentReloadStoragePrefix}${server}`) ===
        bundleDeploymentRevision,
      reloadBlocked: automaticReloadBlocked(),
      unfinishedWork: hasUnfinishedWork(),
    },
  );
  if (update === "prompt") {
    noticedDeploymentRevision = server;
    showApiUpdateNotice(false);
  } else if (
    // While a release rolls out, an old server can answer a new page.
    noticedDeploymentRevision !== null &&
    server === bundleDeploymentRevision &&
    config.apiContractRevision === OPENGENI_API_CONTRACT_REVISION
  ) {
    noticedDeploymentRevision = null;
    document.getElementById("opengeni-api-update-notice")?.remove();
  }
  return update;
}

function reloadIfStaleDeployment(config: ClientConfig): void {
  if (updateDeploymentNotice(config) !== "reload") return;
  if (shouldReloadForDeploymentRevision(config)) window.location.reload();
}
