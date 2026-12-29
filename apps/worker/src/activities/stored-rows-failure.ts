import {
  CodemodeAnswerMismatchError,
  nestedPostgresSqlState,
  StoredFileMismatchError,
  type SessionArchiveScope,
} from "@opengeni/db";
import { sessionTelemetryKey } from "@opengeni/observability";
import { WorkspaceArchiveStorageError } from "@opengeni/storage";

/**
 * What a pass that moves rows of a chat to storage logs when a chat fails:
 * a hash of the chat's id, a closed code, the error's class name and the
 * SQLSTATE. Never the message: a database error can echo row values.
 */
export function storedRowsFailureAttributes(chat: SessionArchiveScope, error: unknown) {
  return {
    sessionKey: sessionTelemetryKey(chat.sessionId),
    errorClass: "StoredRowsOperationError",
    errorCode: storedRowsFailureCode(error),
    causeClass: causeClass(error),
    sqlState: nestedPostgresSqlState(error) ?? undefined,
  };
}

function storedRowsFailureCode(error: unknown): string {
  if (error instanceof CodemodeAnswerMismatchError || error instanceof StoredFileMismatchError) {
    return "stored_rows_different";
  }
  if (!(error instanceof WorkspaceArchiveStorageError)) return "stored_rows_failed";
  switch (error.code) {
    case "archive_object_missing":
      return "stored_rows_object_missing";
    case "archive_hash_mismatch":
      return "stored_rows_hash_mismatch";
    default:
      return "stored_rows_storage_failed";
  }
}

/** Storage wraps what its client threw, and that says more than the wrapper. */
function causeClass(error: unknown): string {
  if (error instanceof WorkspaceArchiveStorageError && error.cause instanceof Error) {
    return error.cause.name;
  }
  return error instanceof Error ? error.name : "unknown";
}
