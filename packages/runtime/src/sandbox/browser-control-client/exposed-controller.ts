import {
  BROWSER_CONTROL_MAX_JSON_BYTES,
  BROWSER_CONTROL_PROTOCOL_VERSION,
  COMPUTER_SCREENSHOT_MAX_BYTES,
  InteractionError,
  parseInteractionDriverDiagnostic,
  parseInteractionFailureReason,
} from "@opengeni/contracts";
import { isRecord } from "@opengeni/contracts/values";
import {
  type ExposedPortEndpoint,
  StreamPortUnavailableError,
  buildStreamUrl,
  joinExposedPortPath,
} from "../stream-port";
import {
  BrowserControlProtocolError,
  BrowserControlRequestError,
  BrowserControlTransportError,
} from "./errors";
import { browserControlFrame, computerControlFrame } from "./frames";
import type { BrowserControlFrame, ComputerControlFrame, FrameRequest } from "./types";
import { boundedTimeout, parseUnsignedInteger, requireToken } from "./value-checks";

export function joinControllerPath(endpointPath: string | undefined, requestPath: string): string {
  try {
    return joinExposedPortPath(endpointPath, requestPath);
  } catch (error) {
    if (error instanceof StreamPortUnavailableError) {
      throw new BrowserControlProtocolError(error.message);
    }
    throw error;
  }
}

function exposedPortHeaders(endpoint: ExposedPortEndpoint): Record<string, string> {
  const raw = endpoint.headers;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const headers: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof key !== "string" || typeof value !== "string") continue;
    if (key.toLowerCase() === "authorization") continue;
    headers[key] = value;
  }
  return headers;
}

export async function requestExposedController(
  endpoint: ExposedPortEndpoint,
  input: {
    method: "GET" | "POST" | "PUT" | "DELETE";
    path: string;
    token: string;
    body?: unknown;
    timeoutMs?: number;
  },
  defaultTimeoutMs: number,
): Promise<unknown> {
  const token = requireToken(input.token, "browser controller token");
  const timeoutMs = boundedTimeout(input.timeoutMs ?? defaultTimeoutMs);
  const streamUrl = exposedControllerUrl(endpoint, input.path);
  streamUrl.protocol = streamUrl.protocol === "wss:" ? "https:" : "http:";
  const body = input.body === undefined ? undefined : JSON.stringify(input.body);
  if (body !== undefined && Buffer.byteLength(body) > BROWSER_CONTROL_MAX_JSON_BYTES) {
    throw new RangeError("browser controller request body is too large");
  }
  const response = await controllerTransport(
    async () =>
      await fetch(streamUrl, {
        method: input.method,
        headers: {
          ...exposedPortHeaders(endpoint),
          authorization: `Bearer ${token}`,
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(body === undefined ? {} : { body }),
        redirect: "manual",
        signal: AbortSignal.timeout(timeoutMs),
        // The signal is this request's whole deadline. The runtime's default
        // five-minute socket idle timer would otherwise end a longer action
        // batch, whose controller sends nothing until the batch finishes.
        timeout: false,
      }),
  );
  const responseText = await controllerTransport(async () => await response.text());
  if (Buffer.byteLength(responseText) > BROWSER_CONTROL_MAX_JSON_BYTES) {
    throw new BrowserControlProtocolError("browser controller response is too large");
  }
  rejectProviderGatewayResponse(responseText, response.status);
  if (
    (response.status === 401 || response.status === 403) &&
    !looksLikeBrowserControlEnvelope(responseText)
  ) {
    throw new BrowserControlTransportError(`browser controller returned HTTP ${response.status}`);
  }
  return parseEnvelope(responseText, response.status);
}

export async function requestExposedControllerBytes(
  endpoint: ExposedPortEndpoint,
  input: FrameRequest,
  defaultTimeoutMs: number,
): Promise<ComputerControlFrame | BrowserControlFrame> {
  const token = requireToken(input.token, "browser controller token");
  const timeoutMs = boundedTimeout(input.timeoutMs ?? defaultTimeoutMs);
  const streamUrl = exposedControllerUrl(endpoint, input.path);
  streamUrl.protocol = streamUrl.protocol === "wss:" ? "https:" : "http:";
  const response = await controllerTransport(
    async () =>
      await fetch(streamUrl, {
        method: input.method,
        headers: {
          ...exposedPortHeaders(endpoint),
          authorization: `Bearer ${token}`,
          accept: "image/jpeg, image/png",
        },
        redirect: "manual",
        signal: AbortSignal.timeout(timeoutMs),
      }),
  );
  if (!response.ok) {
    const responseText = await controllerTransport(async () => await response.text());
    if (Buffer.byteLength(responseText) > BROWSER_CONTROL_MAX_JSON_BYTES) {
      throw new BrowserControlProtocolError("browser controller response is too large");
    }
    rejectProviderGatewayResponse(responseText, response.status);
    parseEnvelope(responseText, response.status);
    throw new BrowserControlProtocolError("browser controller image response is invalid");
  }
  const declaredLength = Number(response.headers.get("content-length"));
  const maxBytes = input.surface === "browser" ? 24 * 1024 * 1024 : COMPUTER_SCREENSHOT_MAX_BYTES;
  if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
    await response.body?.cancel("frame exceeds its byte bound").catch(() => undefined);
    throw new RangeError("frame exceeds its byte bound");
  }
  const data = await controllerTransport(
    async () => await readBoundedFrameResponse(response, maxBytes),
  );
  return controllerImageFrame(data, response.headers, input);
}

async function controllerTransport<T>(readOrDispatch: () => Promise<T>): Promise<T> {
  try {
    return await readOrDispatch();
  } catch (error) {
    if (
      error instanceof BrowserControlProtocolError ||
      error instanceof BrowserControlTransportError ||
      error instanceof RangeError
    ) {
      throw error;
    }
    // Fetch or response-body failure cannot prove the controller did not
    // execute a mutation. Keep it typed so endpoint discovery's in-box fallback
    // cannot replay an already-dispatched request.
    throw new BrowserControlTransportError("browser controller host-fetch failed", {
      cause: error,
    });
  }
}

async function readBoundedFrameResponse(response: Response, maxBytes: number): Promise<Uint8Array> {
  if (!response.body) throw new BrowserControlProtocolError("browser controller image is empty");
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) {
        await reader.cancel("frame exceeds its byte bound").catch(() => undefined);
        throw new RangeError("frame exceeds its byte bound");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const data = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    data.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return data;
}

export function controllerImageFrame(
  data: Uint8Array,
  headers: { get(name: string): string | null | undefined },
  input: FrameRequest,
): ComputerControlFrame | BrowserControlFrame {
  return input.surface === "browser"
    ? browserControlFrame(data, headers, input.expectedFrameEvidence)
    : computerControlFrame(data, headers, input.expectedFrameEvidence);
}

function exposedControllerUrl(endpoint: ExposedPortEndpoint, requestPath: string): URL {
  const separator = requestPath.indexOf("?");
  const path = separator === -1 ? requestPath : requestPath.slice(0, separator);
  const requestQuery = separator === -1 ? "" : requestPath.slice(separator + 1);
  const url = new URL(
    buildStreamUrl({ ...endpoint, path: joinControllerPath(endpoint.path, path) }),
  );
  for (const [name, value] of new URLSearchParams(requestQuery)) {
    url.searchParams.append(name, value);
  }
  return url;
}

export function parseCurlResponseHeaders(value: string): Map<string, string> {
  const headers = new Map<string, string>();
  for (const line of value.split(/\r?\n/u)) {
    if (/^HTTP\//u.test(line)) {
      headers.clear();
      continue;
    }
    const separator = line.indexOf(":");
    if (separator <= 0) continue;
    const name = line.slice(0, separator).trim().toLowerCase();
    const headerValue = line.slice(separator + 1).trim();
    if (name && headerValue) headers.set(name, headerValue);
  }
  return headers;
}

function looksLikeBrowserControlEnvelope(body: string): boolean {
  try {
    const value: unknown = JSON.parse(body);
    return isRecord(value) && value.protocolVersion === BROWSER_CONTROL_PROTOCOL_VERSION;
  } catch {
    return false;
  }
}

function rejectProviderGatewayResponse(body: string, status: number): void {
  // A tunnel's transient upstream failure is not a browserd protocol response.
  // Preserve browserd envelopes, including their semantic retry policy. This
  // transport classification cannot prove that a mutation was not dispatched.
  if ([502, 503, 504].includes(status) && !looksLikeBrowserControlEnvelope(body)) {
    throw new BrowserControlTransportError(`browser controller returned HTTP ${status}`);
  }
}

export function parseEnvelope(body: string, status: number): unknown {
  let value: unknown;
  try {
    value = JSON.parse(body);
  } catch {
    throw new BrowserControlProtocolError("browser controller response is invalid JSON");
  }
  if (!isRecord(value) || value.protocolVersion !== BROWSER_CONTROL_PROTOCOL_VERSION) {
    throw new BrowserControlProtocolError("browser controller protocol version is invalid");
  }
  if (value.ok === true && status >= 200 && status < 300 && "data" in value) return value.data;
  if (value.ok === false && status >= 400 && status <= 599) {
    const parsed = InteractionError.safeParse(value.error);
    if (parsed.success) {
      throw new BrowserControlRequestError(
        status,
        parsed.data,
        // A driver failure, or a read that kept failing for an unclassified
        // reason, carries the driver's error class and frame for logs.
        parsed.data.code === "driver_failed" || parsed.data.code === "resource_unavailable"
          ? parseInteractionDriverDiagnostic(value.diagnostic)
          : null,
        parseInteractionFailureReason(value.failureReason),
      );
    }
  }
  throw new BrowserControlProtocolError("browser controller response envelope is invalid");
}

export function parseHttpStatus(value: string): number {
  const status = parseUnsignedInteger(value, "HTTP status");
  if (status < 100 || status > 599) {
    throw new BrowserControlProtocolError("HTTP status is invalid");
  }
  return status;
}
