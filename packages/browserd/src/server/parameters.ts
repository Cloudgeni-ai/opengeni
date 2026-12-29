import { BrowserDiagnosticKind } from "@opengeni/contracts";
import type { ComputerSessionReference } from "../computer-supervisor";
import type { BrowserSessionReference } from "../supervisor/types";
import { ProtocolError } from "./responses";
import type { ComputerSessionAuthority, SessionAuthority } from "./types";

const MAX_VIEW_GRANT_TTL_MS = 10 * 60_000;

export function requireSha256(value: unknown, label: string): string {
  const digest = requireString(value, label, 64);
  if (!/^[0-9a-f]{64}$/u.test(digest)) {
    throw new ProtocolError("invalid_action", `${label} is invalid`, 400);
  }
  return digest;
}

export function requireCanonicalBase64(
  value: unknown,
  minimumBytes: number,
  maximumBytes: number,
  label: string,
): Buffer {
  const encoded = requireString(value, label, Math.ceil((maximumBytes * 4) / 3) + 4);
  if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u.test(encoded)) {
    throw new ProtocolError("invalid_action", `${label} is invalid`, 400);
  }
  const decoded = Buffer.from(encoded, "base64");
  if (
    decoded.byteLength < minimumBytes ||
    decoded.byteLength > maximumBytes ||
    decoded.toString("base64") !== encoded
  ) {
    decoded.fill(0);
    throw new ProtocolError("invalid_action", `${label} is invalid`, 400);
  }
  return decoded;
}

export function binding(
  authority: SessionAuthority | BrowserSessionReference,
): BrowserSessionReference {
  return {
    browserSessionId: authority.browserSessionId,
    controllerGeneration: authority.controllerGeneration,
  };
}

export function computerBinding(
  authority: ComputerSessionAuthority | ComputerSessionReference,
): ComputerSessionReference {
  return {
    computerSessionId: authority.computerSessionId,
    controllerGeneration: authority.controllerGeneration,
  };
}

export function pathSegments(pathname: string): string[] {
  try {
    return pathname
      .split("/")
      .filter(Boolean)
      .map((segment) => decodeURIComponent(segment));
  } catch {
    throw new ProtocolError("invalid_action", "path encoding is invalid", 400);
  }
}

export function requireUuid(value: unknown, label: string): string {
  const string = requireString(value, label, 36);
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(string)) {
    throw new ProtocolError("invalid_action", `${label} must be a UUID`, 400);
  }
  return string;
}

export function requireGeneration(value: unknown): string {
  const generation = requireString(value, "controllerGeneration", 256);
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]*$/u.test(generation)) {
    throw new ProtocolError("invalid_action", "controllerGeneration is invalid", 400);
  }
  return generation;
}

export function requireOpaqueId(value: unknown, label: string): string {
  const id = requireString(value, label, 512);
  if (/[\x00-\x1f\x7f]/u.test(id)) {
    throw new ProtocolError("invalid_action", `${label} is invalid`, 400);
  }
  return id;
}

export function requireString(value: unknown, label: string, maxBytes: number): string {
  if (typeof value !== "string" || value.length === 0 || Buffer.byteLength(value) > maxBytes) {
    throw new ProtocolError("invalid_action", `${label} is invalid`, 400);
  }
  return value;
}

export function requireBoolean(value: unknown, label: string): boolean {
  if (typeof value !== "boolean") {
    throw new ProtocolError("invalid_action", `${label} must be boolean`, 400);
  }
  return value;
}

export function requireInteger(
  value: unknown,
  label: string,
  minimum: number,
  maximum: number,
): number {
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value < minimum ||
    value > maximum
  ) {
    throw new ProtocolError("invalid_action", `${label} is invalid`, 400);
  }
  return value;
}

export function parseInteger(
  value: string | null,
  label: string,
  minimum: number,
  maximum: number,
): number {
  if (value === null || !/^(0|[1-9][0-9]*)$/u.test(value)) {
    throw new ProtocolError("invalid_action", `${label} is invalid`, 400);
  }
  return requireInteger(Number(value), label, minimum, maximum);
}

export function parseBoolean(value: string | null, label: string): boolean {
  if (value === "true") return true;
  if (value === "false") return false;
  throw new ProtocolError("invalid_action", `${label} is invalid`, 400);
}

export function parseImageFormat(value: string | null): "jpeg" | "png" {
  if (value === "jpeg" || value === "png") return value;
  throw new ProtocolError("invalid_action", "image format is invalid", 400);
}

export function parseDiagnosticKinds(value: string): BrowserDiagnosticKind[] {
  const kinds = value.split(",").filter(Boolean);
  const allowed = new Set<string>(BrowserDiagnosticKind.options);
  if (
    kinds.length === 0 ||
    kinds.length > allowed.size ||
    kinds.some((kind) => !allowed.has(kind))
  ) {
    throw new ProtocolError("invalid_action", "diagnostic kinds are invalid", 400);
  }
  return [...new Set(kinds)] as BrowserDiagnosticKind[];
}

export function assertOnlyKeys(value: Record<string, unknown>, allowed: readonly string[]): void {
  const allowedSet = new Set(allowed);
  if (Object.keys(value).some((key) => !allowedSet.has(key))) {
    throw new ProtocolError("invalid_action", "request contains unknown fields", 400);
  }
}

export function normalizeOrigin(value: string): string {
  const url = new URL(value);
  if (url.origin === "null" || url.pathname !== "/" || url.search || url.hash) {
    throw new Error("allowed browser origin must be an absolute origin");
  }
  return url.origin;
}

export function parseOrigin(value: unknown): string {
  if (typeof value !== "string") {
    throw new ProtocolError("invalid_action", "origin is invalid", 400);
  }
  try {
    return normalizeOrigin(value);
  } catch {
    throw new ProtocolError("invalid_action", "origin must be an absolute origin", 400);
  }
}

export function requireFutureTimestamp(
  value: unknown,
  label: string,
): { value: string; milliseconds: number } {
  if (
    typeof value !== "string" ||
    value.length > 128 ||
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/u.test(value)
  ) {
    throw new ProtocolError("invalid_action", `${label} is invalid`, 400);
  }
  const milliseconds = Date.parse(value);
  const remaining = milliseconds - Date.now();
  if (!Number.isFinite(milliseconds) || remaining <= 0 || remaining > MAX_VIEW_GRANT_TTL_MS) {
    throw new ProtocolError("invalid_action", `${label} is outside its supported window`, 400);
  }
  return { value, milliseconds };
}
