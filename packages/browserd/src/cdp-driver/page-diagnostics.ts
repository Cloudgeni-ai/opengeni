import {
  BrowserDiagnosticEntry,
  BrowserDialog,
  INTERACTION_MAX_DIAGNOSTIC_ENTRIES,
} from "@opengeni/contracts";
import { isRecord } from "@opengeni/contracts/values";
import { type TrackedRequest, requestIgnoredForIdle } from "../network-idle";
import { COMMITTED_LOADER_HISTORY, boundedTextField, boundedUrlField } from "./limits";
import { BrowserDriverState } from "./state";
import type { BrowserCdpConnection, TargetState } from "./types";
import { stringField } from "./values";

/** Response types that stay open for the life of the page by design. */
const STREAMING_MIME_TYPES = new Set(["text/event-stream", "multipart/x-mixed-replace"]);

/** Finished requests remembered per tab for a caller that asks for them.
 * Kept apart from errors and downloads so a busy page cannot push those out. */
const REQUEST_DIAGNOSTIC_HISTORY = 500;

/** Request types listed as a tab's requests: its documents and the calls its
 * scripts make. Images, fonts, styles and scripts would bury them, and one
 * that fails is still reported as a failed request. */
const LISTED_REQUEST_TYPES = new Set(["Document", "XHR", "Fetch", "Other"]);

/** The longest message a diagnostic entry may carry (BrowserDiagnosticEntry). */
const MAX_DIAGNOSTIC_MESSAGE = 8_192;

/** Console messages, failed requests and exceptions a page reported. @internal */
export class BrowserPageDiagnostics extends BrowserDriverState {
  /**
   * Keeps the tab's request ledger from one session's Network domain: the
   * page's, or a cross-origin iframe's. Such a frame's document request starts
   * on its parent's session and ends on the frame's own, so every session of
   * a tab shares one ledger keyed by request id. Failed requests are reported
   * from the page session only, as before frames were tracked.
   */
  protected trackNetwork(
    connection: BrowserCdpConnection,
    state: TargetState,
    sessionId: string,
    page: boolean,
  ): Array<() => void> {
    const counted = (request: TrackedRequest | undefined) =>
      request === undefined || (!request.ignored && !request.stream);
    return [
      connection.on(
        "Network.requestWillBeSent",
        (event) => {
          const requestId = stringField(event.params, "requestId");
          const now = Date.now();
          let tracked: TrackedRequest | undefined;
          if (requestId) {
            if (state.inflightRequests.size >= 10_000 && !state.inflightRequests.has(requestId)) {
              state.networkTrackingOverflow = true;
            } else {
              state.inflightRequests.add(requestId);
            }
            const request = isRecord(event.params.request) ? event.params.request : {};
            const initiator = isRecord(event.params.initiator) ? event.params.initiator : {};
            const type = stringField(event.params, "type");
            const url = boundedUrlField(request.url) ?? "about:blank";
            // Chrome fetches the page's icon (/favicon.ico or a declared
            // <link rel=icon>) by itself, reported as type Other with an
            // "other" initiator. A missing icon is not a page failure and,
            // being on almost every site, would otherwise show as a failed
            // request in every observation.
            const browserInitiated = type === "Other" && initiator.type === "other";
            tracked = {
              method: boundedMethod(request.method),
              url,
              loaderId: stringField(event.params, "loaderId"),
              browserInitiated,
              stream: type === "EventSource",
              ignored: requestIgnoredForIdle(type, url, browserInitiated),
              type,
              frameId: stringField(event.params, "frameId"),
              sessionId,
              // A redirect is the same request continuing under the same id.
              startedAt: state.requests.get(requestId)?.startedAt ?? now,
              respondedAt: null,
              dataAt: null,
            };
            state.requests.set(requestId, tracked);
            boundMap(state.requests, 10_000);
          }
          state.networkActivitySequence += 1;
          if (counted(tracked)) state.lastNetworkActivityAt = now;
        },
        sessionId,
      ),
      connection.on(
        "Network.loadingFinished",
        (event) => {
          const requestId = stringField(event.params, "requestId");
          const request = requestId ? state.requests.get(requestId) : undefined;
          if (requestId) {
            state.inflightRequests.delete(requestId);
            state.failedRequests.delete(requestId);
            state.requests.delete(requestId);
          }
          state.networkActivitySequence += 1;
          if (counted(request)) state.lastNetworkActivityAt = Date.now();
          // Listed after its bookkeeping, which must happen whatever this does.
          if (request) this.recordFinishedRequest(state, request, null);
        },
        sessionId,
      ),
      connection.on(
        "Network.loadingFailed",
        (event) => {
          const requestId = stringField(event.params, "requestId");
          const request = requestId ? state.requests.get(requestId) : undefined;
          if (requestId) {
            state.inflightRequests.delete(requestId);
            // A document request's id is its navigation's loader id. One the
            // browser cancelled (a newer navigation took over) never commits.
            if (
              page &&
              event.params.type === "Document" &&
              (event.params.canceled === true || event.params.errorText === "net::ERR_ABORTED")
            ) {
              state.abandonedLoaders.push(requestId);
              if (state.abandonedLoaders.length > COMMITTED_LOADER_HISTORY)
                state.abandonedLoaders.shift();
            }
            if (
              page &&
              // A request the tab never saw start is not one the page made:
              // Chrome's inspector re-reads a document or stylesheet from its
              // cache only (after CSS.enable, during a full-page capture), and
              // a no-store one fails with ERR_CACHE_MISS. It has no URL to
              // report either.
              request !== undefined &&
              event.params.canceled !== true &&
              event.params.errorText !== "net::ERR_ABORTED"
            ) {
              this.recordFailedRequest(state, requestId, {
                message:
                  boundedTextField(event.params.errorText, 8_192) ?? "Network request failed",
              });
            }
            state.failedRequests.delete(requestId);
            state.requests.delete(requestId);
          }
          state.networkActivitySequence += 1;
          if (counted(request)) state.lastNetworkActivityAt = Date.now();
          // Listed after its bookkeeping, which must happen whatever this does.
          if (request) {
            this.recordFinishedRequest(state, request, {
              text: boundedTextField(event.params.errorText, 8_192) ?? "Network request failed",
              cancelled:
                event.params.canceled === true || event.params.errorText === "net::ERR_ABORTED",
            });
          }
        },
        sessionId,
      ),
      connection.on(
        "Network.responseReceived",
        (event) => {
          const requestId = stringField(event.params, "requestId");
          const response = isRecord(event.params.response) ? event.params.response : null;
          const request = requestId ? state.requests.get(requestId) : undefined;
          if (request) request.respondedAt = Date.now();
          if (request && typeof response?.status === "number") {
            request.status = Math.trunc(response.status);
          }
          if (
            request &&
            typeof response?.mimeType === "string" &&
            STREAMING_MIME_TYPES.has(response.mimeType.split(";")[0]!.trim().toLowerCase())
          ) {
            request.stream = true;
          }
          if (page && requestId && typeof response?.status === "number" && response.status >= 400) {
            this.recordFailedRequest(state, requestId, {
              message: `HTTP ${Math.trunc(response.status)}`,
              status: Math.trunc(response.status),
              url: boundedUrlField(response.url),
            });
          }
        },
        sessionId,
      ),
      connection.on(
        "Network.dataReceived",
        (event) => {
          const requestId = stringField(event.params, "requestId");
          const request = requestId ? state.requests.get(requestId) : undefined;
          if (request) request.dataAt = Date.now();
        },
        sessionId,
      ),
    ];
  }

  /**
   * A shared worker belongs to no single tab, yet a page's request for its
   * script starts on the page's session and finishes on the worker's. Settle
   * such requests in whichever tab's ledger holds them; the worker's own
   * requests are not any tab's loading.
   */
  protected finishPageRequests(
    connection: BrowserCdpConnection,
    sessionId: string,
  ): Array<() => void> {
    const holders = (event: { params: Record<string, unknown> }) => {
      const requestId = stringField(event.params, "requestId");
      if (!requestId) return [];
      return [...this.states.values()].flatMap((state) => {
        const request = state.requests.get(requestId);
        return request ? [{ state, requestId, request }] : [];
      });
    };
    const finish = (event: { params: Record<string, unknown> }) => {
      for (const { state, requestId, request } of holders(event)) {
        state.inflightRequests.delete(requestId);
        state.failedRequests.delete(requestId);
        state.requests.delete(requestId);
        state.networkActivitySequence += 1;
        if (!request.ignored && !request.stream) state.lastNetworkActivityAt = Date.now();
      }
    };
    return [
      connection.on(
        "Network.responseReceived",
        (event) => {
          for (const { request } of holders(event)) request.respondedAt = Date.now();
        },
        sessionId,
      ),
      connection.on(
        "Network.dataReceived",
        (event) => {
          for (const { request } of holders(event)) request.dataAt = Date.now();
        },
        sessionId,
      ),
      connection.on("Network.loadingFinished", finish, sessionId),
      connection.on("Network.loadingFailed", finish, sessionId),
    ];
  }

  /** A cross-origin iframe's document request started on its parent's session.
   * Once the frame has stopped loading, or is gone, it can no longer be loading
   * however the frame's own session reported it. */
  protected finishFrameDocuments(state: TargetState, frameIds: ReadonlySet<string>): void {
    for (const requestId of [...state.inflightRequests]) {
      const request = state.requests.get(requestId);
      if (request?.type !== "Document" || !request.frameId || !frameIds.has(request.frameId))
        continue;
      state.inflightRequests.delete(requestId);
      state.requests.delete(requestId);
      state.lastNetworkActivityAt = Date.now();
    }
  }

  private recordFailedRequest(
    state: TargetState,
    requestId: string,
    details: { message: string; status?: number; url?: string | null },
  ): void {
    if (state.failedRequests.has(requestId)) return;
    const request = state.requests.get(requestId);
    if (request?.browserInitiated) return;
    state.failedRequests.add(requestId);
    state.diagnostics.failedRequestCount += 1;
    this.appendDiagnostic(state, {
      kind: "failed_request",
      level: "error",
      message: details.message,
      url: details.url ?? request?.url ?? null,
      method: request?.method ?? null,
      status: details.status ?? null,
      filename: null,
    });
  }

  /** Remember one of the tab's requests as it ends, for a caller that lists
   * the tab's requests: with its status and any network error that ended it.
   * A page that stops reading a response, or never reads it, cancels it after
   * its status arrived; that request still got its answer. Runs inside a
   * network event handler, so a request it cannot describe is left out
   * rather than thrown. */
  private recordFinishedRequest(
    state: TargetState,
    request: TrackedRequest,
    networkError: { text: string; cancelled: boolean } | null,
  ): void {
    if (request.browserInitiated || !LISTED_REQUEST_TYPES.has(request.type ?? "Other")) return;
    const status =
      request.status !== undefined && request.status >= 100 && request.status <= 999
        ? request.status
        : null;
    const failed =
      (status !== null && status >= 400) ||
      (networkError !== null && (status === null || !networkError.cancelled));
    const outcome =
      status === null
        ? (networkError?.text ?? "Finished")
        : networkError === null
          ? `HTTP ${status}`
          : `HTTP ${status}, then ${networkError.text}`;
    const suffix = request.type ? ` (${request.type})` : "";
    // The error text alone may fill the message's whole length.
    const message = `${outcome.slice(0, MAX_DIAGNOSTIC_MESSAGE - suffix.length)}${suffix}`;
    const parsed = BrowserDiagnosticEntry.safeParse({
      kind: "request",
      level: failed ? "error" : "info",
      message,
      url: request.url,
      method: request.method,
      status,
      filename: null,
      sequence: state.diagnosticSequence + 1,
      occurredAt: this.timestamp(),
    });
    if (!parsed.success) return;
    state.diagnosticSequence = parsed.data.sequence;
    state.requestEntries.push(parsed.data);
    if (state.requestEntries.length > REQUEST_DIAGNOSTIC_HISTORY) {
      const dropped = state.requestEntries.splice(
        0,
        state.requestEntries.length - REQUEST_DIAGNOSTIC_HISTORY,
      );
      state.droppedRequestSequence = dropped.at(-1)!.sequence;
    }
  }

  /** Record one Runtime console message or uncaught exception for the tab.
   * A replayed message carries when it was logged; a live one happened now. */
  protected appendRuntimeDiagnostic(
    state: TargetState,
    kind: "console" | "page_error",
    params: Record<string, unknown>,
    occurredAt?: string,
  ): void {
    if (kind === "console") {
      const level = consoleLevel(params.type);
      if (level === "error") state.diagnostics.consoleErrorCount += 1;
      this.appendDiagnostic(
        state,
        {
          kind: "console",
          level,
          message: consoleMessage(params.args),
          url: null,
          method: null,
          status: null,
          filename: null,
        },
        occurredAt,
      );
    } else {
      state.diagnostics.pageErrorCount += 1;
      const details = isRecord(params.exceptionDetails) ? params.exceptionDetails : {};
      this.appendDiagnostic(
        state,
        {
          kind: "page_error",
          level: "error",
          message: exceptionMessage(details),
          url: boundedUrlField(details.url),
          method: null,
          status: null,
          filename: null,
        },
        occurredAt,
      );
    }
  }

  protected appendDiagnostic(
    state: TargetState,
    entry: Omit<BrowserDiagnosticEntry, "sequence" | "occurredAt">,
    occurredAt: string = this.timestamp(),
  ): void {
    const parsed = BrowserDiagnosticEntry.parse({
      ...entry,
      sequence: ++state.diagnosticSequence,
      occurredAt,
    });
    state.diagnosticEntries.push(parsed);
    if (state.diagnosticEntries.length > INTERACTION_MAX_DIAGNOSTIC_ENTRIES) {
      const dropped = state.diagnosticEntries.splice(
        0,
        state.diagnosticEntries.length - INTERACTION_MAX_DIAGNOSTIC_ENTRIES,
      );
      state.droppedDiagnosticSequence = dropped.at(-1)!.sequence;
    }
  }
}

export function browserDialog(params: Record<string, unknown>, openedAt: string): BrowserDialog {
  const type = ["alert", "confirm", "prompt", "beforeunload"].includes(String(params.type))
    ? String(params.type)
    : "alert";
  return BrowserDialog.parse({
    type,
    message: boundedTextField(params.message, 8_192) ?? "",
    defaultPrompt: boundedTextField(params.defaultPrompt, 32_768) ?? "",
    openedAt,
  });
}

/** A CDP Runtime timestamp (milliseconds since the epoch) as an ISO time. */
export function runtimeTimestamp(value: unknown): string | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return undefined;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

function consoleLevel(value: unknown): BrowserDiagnosticEntry["level"] {
  if (value === "debug") return "debug";
  if (value === "error" || value === "assert") return "error";
  if (value === "warning") return "warning";
  return "info";
}

/** Console text with each argument redacted before it is clipped and joined:
 * a secret clipped mid-argument and followed by more text would otherwise
 * survive as an unrecognizable prefix. */
function consoleMessage(value: unknown): string {
  if (!Array.isArray(value) || value.length === 0) return "Console event";
  const text = value
    .slice(0, 100)
    .map((entry) => remoteObjectText(entry))
    .filter(Boolean)
    .join(" ")
    .slice(0, 8_192);
  return text || "Console event";
}

function remoteObjectText(value: unknown): string {
  if (!isRecord(value)) return "";
  if (value.value !== undefined) {
    if (typeof value.value === "string") return value.value.slice(0, 4_096);
    try {
      return (JSON.stringify(value.value) ?? "").slice(0, 4_096);
    } catch {
      return "[unserializable value]";
    }
  }
  if (typeof value.description === "string") return value.description.slice(0, 4_096);
  return typeof value.type === "string" ? `[${value.type.slice(0, 128)}]` : "";
}

function exceptionMessage(details: Record<string, unknown>): string {
  const exception = isRecord(details.exception) ? details.exception : {};
  const text =
    typeof exception.description === "string"
      ? exception.description
      : typeof details.text === "string"
        ? details.text
        : null;
  return text === null ? "Unhandled page exception" : text.slice(0, 8_192);
}

function boundedMethod(value: unknown): string {
  if (typeof value !== "string" || value.length === 0) return "GET";
  return value.slice(0, 32);
}

function boundMap<K, V>(map: Map<K, V>, maximum: number): void {
  while (map.size > maximum) {
    const oldest = map.keys().next();
    if (oldest.done) return;
    map.delete(oldest.value);
  }
}
