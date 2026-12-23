import { EditableArtifactSyncError } from "../errors";
import type { EditableArtifactModality } from "../types";
import { MAX_IDENTIFIER_BYTES } from "./limits";
import type { EditableArtifactCacheAuthority } from "./types";

export function safeSequence(value: number, label: string): number {
  return nonNegativeSafeInteger(value, label);
}

export function requireModality(value: unknown): EditableArtifactModality {
  if (value !== "document" && value !== "spreadsheet" && value !== "presentation") {
    throw new TypeError("artifact modality is invalid");
  }
  return value;
}

export function requireNativeRevision(value: number | null, label: string): number {
  if (value === null || !Number.isSafeInteger(value) || value < 0) {
    throw new TypeError(`${label} must be a non-negative safe integer`);
  }
  return value;
}

export function requireNativeRevisionEqual(actual: number, expected: number, source: string): void {
  requireNativeRevision(actual, `${source} actual native revision`);
  requireNativeRevision(expected, `${source} expected native revision`);
  if (actual !== expected) {
    throw new EditableArtifactSyncError(
      "authored_causal_mismatch",
      `${source} native revision ${actual} does not match ${expected}`,
      { retryable: true, requiresSnapshot: true },
    );
  }
}

export function positiveSafeInteger(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value <= 0) throw new RangeError(`${label} must be positive`);
  return value;
}

export function positiveU16(value: number, label: string): number {
  const validated = positiveSafeInteger(value, label);
  if (validated > 0xffff) throw new RangeError(`${label} must fit an unsigned 16-bit integer`);
  return validated;
}

export function nonNegativeSafeInteger(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`${label} must be a non-negative safe integer`);
  }
  return value;
}

function requireNonEmpty(value: string, label: string): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new TypeError(`${label} must be a non-empty string`);
  }
  return value;
}

export function boundedNonEmpty(value: string, label: string, maxBytes: number): string {
  requireNonEmpty(value, label);
  if (new TextEncoder().encode(value).byteLength > maxBytes) {
    throw new RangeError(`${label} exceeds ${maxBytes} UTF-8 bytes`);
  }
  return value;
}

export function requireSha256(value: string, label: string): string {
  if (!/^sha256:[a-f0-9]{64}$/.test(value)) {
    throw new TypeError(`${label} must be a canonical sha256: digest`);
  }
  return value;
}

export function requireStableId(value: string, label: string): string {
  if (!/^(?!0{32}$)[a-f0-9]{32}$/u.test(value)) {
    throw new TypeError(`${label} must be 32 lowercase nonzero hex characters`);
  }
  return value;
}

export function requireClientTransactionId(value: string, label: string): string {
  if (!/^[A-Za-z0-9._:-]{1,200}$/u.test(value)) {
    throw new TypeError(`${label} must be a canonical portable transaction id`);
  }
  return value;
}

export function requireReplicaId(value: string, label: string): string {
  if (!/^(?!0{16}$)[a-f0-9]{16}$/.test(value)) {
    throw new TypeError(`${label} must be 16 lowercase nonzero hex characters`);
  }
  return value;
}

export function defaultWriterReplicaId(): string {
  for (;;) {
    const bytes = crypto.getRandomValues(new Uint8Array(8));
    const value = [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
    if (value !== "0000000000000000") return value;
  }
}

export function editableArtifactCacheNamespace(authority: EditableArtifactCacheAuthority): string {
  const origin = new URL(authority.deploymentOrigin).origin;
  if (!origin.startsWith("https://") && !origin.startsWith("http://")) {
    throw new TypeError("storageAuthority.deploymentOrigin must be HTTP(S)");
  }
  return JSON.stringify([
    origin,
    boundedNonEmpty(authority.accountId, "storageAuthority.accountId", MAX_IDENTIFIER_BYTES),
    boundedNonEmpty(authority.workspaceId, "storageAuthority.workspaceId", MAX_IDENTIFIER_BYTES),
    boundedNonEmpty(authority.principalId, "storageAuthority.principalId", MAX_IDENTIFIER_BYTES),
    boundedNonEmpty(
      authority.authorizationEpoch,
      "storageAuthority.authorizationEpoch",
      MAX_IDENTIFIER_BYTES,
    ),
  ]);
}
