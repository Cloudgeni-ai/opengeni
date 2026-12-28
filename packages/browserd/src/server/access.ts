import { BROWSER_OBSERVATION_NOTICES_PARAMETER } from "@opengeni/contracts";
import { createHash, timingSafeEqual } from "node:crypto";
import { normalizeOrigin } from "./parameters";
import { ProtocolError } from "./responses";
import type { ComputerRfbScope } from "./types";

const TOKEN_PATTERN = /^[A-Za-z0-9._~-]{32,2048}$/u;

export function bearerToken(request: Request): string | null {
  const value = request.headers.get("authorization");
  if (!value?.startsWith("Bearer ")) return null;
  try {
    return requireToken(value.slice(7), "bearer token");
  } catch {
    return null;
  }
}

export function requireToken(value: unknown, label: string): string {
  if (typeof value !== "string" || !TOKEN_PATTERN.test(value)) {
    throw new ProtocolError("permission_denied", `${label} is invalid`, 401);
  }
  return value;
}

export function tokenDigest(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

export function sameDigest(left: Buffer, right: Buffer): boolean {
  return left.byteLength === right.byteLength && timingSafeEqual(left, right);
}

export function safeNormalizeOrigin(value: string): string | null {
  try {
    return normalizeOrigin(value);
  } catch {
    return null;
  }
}

export function formatHost(hostname: string): string {
  return hostname.includes(":") && !hostname.startsWith("[") ? `[${hostname}]` : hostname;
}

export function sameRfbScope(left: ComputerRfbScope, right: ComputerRfbScope): boolean {
  return (
    left.targetId === right.targetId &&
    left.targetGeneration === right.targetGeneration &&
    left.inputAllowed === right.inputAllowed
  );
}

/** Whether the caller asked for observation notices; only it receives and
 * uses one up (see BROWSER_OBSERVATION_NOTICES_PARAMETER). */
export function observationNotices(url: URL): { notices?: true } {
  return url.searchParams.get(BROWSER_OBSERVATION_NOTICES_PARAMETER) === "1"
    ? { notices: true }
    : {};
}
