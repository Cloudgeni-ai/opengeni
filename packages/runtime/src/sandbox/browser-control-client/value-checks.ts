import { BROWSER_OBSERVATION_NOTICES_PARAMETER } from "@opengeni/contracts";
import { posix as posixPath } from "node:path";
import { MAX_REQUEST_TIMEOUT_MS, SHA256_PATTERN, TOKEN_PATTERN } from "./constants";
import { BrowserControlProtocolError } from "./errors";

export function isUuidString(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(value)
  );
}

export function sha256(value: unknown, label: string): string {
  if (typeof value !== "string" || !SHA256_PATTERN.test(value)) {
    throw new BrowserControlProtocolError(`${label} is invalid`);
  }
  return value;
}

export function requireToken(value: unknown, label: string): string {
  if (typeof value !== "string" || !TOKEN_PATTERN.test(value)) {
    throw new BrowserControlProtocolError(`${label} is invalid`);
  }
  return value;
}

export function requireUuid(value: unknown, label: string): string {
  if (
    typeof value !== "string" ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(value)
  ) {
    throw new BrowserControlProtocolError(`${label} is invalid`);
  }
  return value;
}

export function requireGeneration(value: unknown): string {
  if (
    typeof value !== "string" ||
    value.length > 256 ||
    !/^[A-Za-z0-9][A-Za-z0-9._:-]*$/u.test(value)
  ) {
    throw new BrowserControlProtocolError("controller generation is invalid");
  }
  return value;
}

export function requireOpaqueId(value: unknown, label: string): string {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    Buffer.byteLength(value) > 512 ||
    /[\u0000-\u001f\u007f]/u.test(value)
  ) {
    throw new BrowserControlProtocolError(`${label} is invalid`);
  }
  return value;
}

export function requireBridgeGeneration(value: unknown): string {
  if (
    typeof value !== "string" ||
    value.length > 512 ||
    !/^[A-Za-z0-9][A-Za-z0-9._:-]*$/u.test(value)
  ) {
    throw new BrowserControlProtocolError("attached browser connection generation is invalid");
  }
  return value;
}

export function requireBoundedText(
  value: unknown,
  minimum: number,
  maximum: number,
  label: string,
): string {
  if (
    typeof value !== "string" ||
    Buffer.byteLength(value) < minimum ||
    Buffer.byteLength(value) > maximum ||
    /[\u0000-\u001f\u007f]/u.test(value)
  ) {
    throw new BrowserControlProtocolError(`${label} is invalid`);
  }
  return value;
}

/** Whether a request returns BrowserObservation.notice to its caller, the
 * agent; other callers neither receive nor use one up. */
export type BrowserObservationNoticeRequest = { notices?: boolean };

export function withObservationNotices(
  path: string,
  options: BrowserObservationNoticeRequest,
): string {
  if (!options.notices) return path;
  return `${path}${path.includes("?") ? "&" : "?"}${BROWSER_OBSERVATION_NOTICES_PARAMETER}=1`;
}

export function boundedUrl(value: unknown): string {
  if (typeof value !== "string" || value.length === 0 || Buffer.byteLength(value) > 16_384) {
    throw new BrowserControlProtocolError("browser URL is invalid");
  }
  return value;
}

export function normalizeOrigin(value: unknown): string {
  if (typeof value !== "string") throw new BrowserControlProtocolError("browser origin is invalid");
  try {
    const url = new URL(value);
    if (url.origin === "null" || url.pathname !== "/" || url.search || url.hash) throw new Error();
    return url.origin;
  } catch {
    throw new BrowserControlProtocolError("browser origin must be an absolute origin");
  }
}

export function timestamp(value: unknown, label: string): string {
  if (typeof value !== "string" || value.length > 128 || !Number.isFinite(Date.parse(value))) {
    throw new BrowserControlProtocolError(`${label} is invalid`);
  }
  return value;
}

export function absolutePrivatePath(value: string, label: string): string {
  if (
    !value.startsWith("/") ||
    value.includes("\0") ||
    value.endsWith("/") ||
    posixPath.normalize(value) !== value
  ) {
    throw new BrowserControlProtocolError(`${label} is invalid`);
  }
  return value;
}

export function boundedPort(value: number): number {
  if (!Number.isSafeInteger(value) || value < 1 || value > 65_535) {
    throw new RangeError("browser controller port is invalid");
  }
  return value;
}

export function boundedInteger(
  value: number,
  minimum: number,
  maximum: number,
  label: string,
): number {
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
    throw new RangeError(`${label} is invalid`);
  }
  return value;
}

export function frameStreamUrlWithOptions(
  value: string,
  stream: {
    format?: "jpeg" | "png" | undefined;
    quality?: number | undefined;
    maxWidth?: number | undefined;
    maxHeight?: number | undefined;
    everyNthFrame?: number | undefined;
  },
): string {
  const url = new URL(value);
  if (stream.format !== undefined) url.searchParams.set("format", stream.format);
  if (stream.quality !== undefined) {
    url.searchParams.set(
      "quality",
      String(boundedInteger(stream.quality, 1, 100, "browser frame quality")),
    );
  }
  if (stream.maxWidth !== undefined) {
    url.searchParams.set(
      "maxWidth",
      String(boundedInteger(stream.maxWidth, 1, 4_096, "browser frame width")),
    );
  }
  if (stream.maxHeight !== undefined) {
    url.searchParams.set(
      "maxHeight",
      String(boundedInteger(stream.maxHeight, 1, 4_096, "browser frame height")),
    );
  }
  if (stream.everyNthFrame !== undefined) {
    url.searchParams.set(
      "everyNthFrame",
      String(boundedInteger(stream.everyNthFrame, 1, 60, "browser frame sampling interval")),
    );
  }
  return url.toString();
}

export function boundedTimeout(value: number): number {
  if (!Number.isSafeInteger(value) || value < 1 || value > MAX_REQUEST_TIMEOUT_MS) {
    throw new RangeError("browser controller timeout is invalid");
  }
  return value;
}

export function positiveSafeInteger(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
    throw new RangeError(`${label} is invalid`);
  }
  return value;
}

export function nonnegativeSafeInteger(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`${label} is invalid`);
  }
  return value;
}

export function parseUnsignedInteger(value: string, label: string): number {
  const trimmed = value.trim();
  if (!/^(0|[1-9][0-9]*)$/u.test(trimmed)) {
    throw new BrowserControlProtocolError(`${label} is invalid`);
  }
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed)) {
    throw new BrowserControlProtocolError(`${label} is invalid`);
  }
  return parsed;
}
