import { EditableArtifactSyncError } from "../errors";
import type { EditableArtifactSyncState } from "../types";

export function invalidBootstrap(message: string, retryable = false): EditableArtifactSyncError {
  return new EditableArtifactSyncError("invalid_bootstrap", message, {
    retryable,
    requiresSnapshot: retryable,
  });
}

export function invalidSequence(message: string): EditableArtifactSyncError {
  return new EditableArtifactSyncError("invalid_sequence", message, {
    retryable: true,
    requiresSnapshot: true,
  });
}

export function transientError(cause: unknown): EditableArtifactSyncError {
  return new EditableArtifactSyncError("invalid_bootstrap", "artifact transport interrupted", {
    retryable: true,
    cause,
  });
}

export function storageError(message: string, cause?: unknown): EditableArtifactSyncError {
  return new EditableArtifactSyncError("storage_failed", message, { cause });
}

export function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

export function errorCode(error: Error): string | null {
  const code = (error as Error & { code?: unknown }).code;
  return typeof code === "string" && code.length > 0 ? code : null;
}

export function isRetryableFailure(error: Error): boolean {
  if (error instanceof EditableArtifactSyncError) return error.retryable;
  return (error as Error & { retryable?: unknown }).retryable === true;
}

export function isTerminal(state: EditableArtifactSyncState): boolean {
  return state === "unsupported" || state === "failed" || state === "closed";
}
