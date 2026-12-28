export type WorkspaceArchiveIntegrityCode =
  | "archive_metadata_missing"
  | "archive_metadata_invalid"
  | "archive_base64_invalid"
  | "archive_hash_mismatch"
  | "archive_hydration_failed"
  /** The referenced archive object does not exist (deleted, wrong bucket or
   * account). Never proof that the checkpoint content is corrupt. */
  | "archive_object_missing"
  /** This process has no archive object storage configured. */
  | "archive_storage_unavailable"
  | "workspace_fingerprint_unavailable"
  | "workspace_changed_during_capture"
  | "workspace_fingerprint_mismatch"
  | "native_snapshot_reference_invalid"
  | "native_snapshot_fallback_unverified"
  /** A reduced save (paths left out) did not finish within its hard bound. */
  | "workspace_capture_timeout";

export class WorkspaceArchiveIntegrityError extends Error {
  readonly name = "WorkspaceArchiveIntegrityError";
  readonly retryable: boolean;

  constructor(
    public readonly code: WorkspaceArchiveIntegrityCode,
    message: string,
    options: { retryable?: boolean; cause?: unknown } = {},
  ) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.retryable = options.retryable ?? false;
  }
}
