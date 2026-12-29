import { classifyObjectStorageFailure } from "@opengeni/storage";

/**
 * A file the conversation already sent (an image, a retained tool screenshot
 * or a pasted text) could not be read from object storage right now. The turn
 * retries rather than continue without the file's content. It is a storage
 * condition, never a model provider one.
 *
 * When the storage error shows the store itself can't be reached (connection
 * refused, a timeout, HTTP 5xx: what an outage or a restart of the store
 * looks like), `storageUnreachable` is true and the turn waits for storage to
 * come back, however long that takes. Otherwise the cause is not known and the
 * turn retries a few times. A refusal and data that is gone are
 * {@link RetainedAttachmentUnreadableError} instead: retrying cannot bring
 * those bytes back.
 */
export class RetainedAttachmentUnavailableError extends Error {
  readonly fileIds: readonly string[];
  readonly storageUnreachable: boolean;

  constructor(fileIds: readonly string[], options?: { cause?: unknown }) {
    super(
      "A file from earlier in this conversation can't be read from storage right now.",
      options?.cause === undefined ? undefined : { cause: options.cause },
    );
    this.name = "RetainedAttachmentUnavailableError";
    this.fileIds = [...fileIds];
    this.storageUnreachable =
      options?.cause !== undefined && classifyObjectStorageFailure(options.cause) === "unreachable";
  }
}

/**
 * Why a file the conversation already sent can never be read again as it was:
 * - `missing`: storage has no object for it;
 * - `integrity`: its bytes no longer match the checksum recorded when it was
 *   sent (or no longer decode as the text that was shown);
 * - `refused`: storage answered and refused the read (access denied, bad
 *   credentials, a missing bucket), which needs a person to fix;
 * - `storage_not_configured`: this worker has no object storage to read from.
 */
export type RetainedAttachmentUnreadableReason =
  | "missing"
  | "integrity"
  | "refused"
  | "storage_not_configured";

/**
 * A file the conversation already sent can't be read, and waiting won't
 * change that. The turn fails at once rather than retry: the history it
 * already sent cannot be rebuilt without the file, and sending it differently
 * would change what the model saw before.
 */
export class RetainedAttachmentUnreadableError extends Error {
  readonly fileIds: readonly string[];
  readonly reason: RetainedAttachmentUnreadableReason;

  constructor(
    fileIds: readonly string[],
    reason: RetainedAttachmentUnreadableReason,
    options?: { cause?: unknown },
  ) {
    // File ids and storage paths stay fields: messages can reach people.
    super(
      `A file from earlier in this conversation can't be read from storage (${reason}).`,
      options?.cause === undefined ? undefined : { cause: options.cause },
    );
    this.name = "RetainedAttachmentUnreadableError";
    this.fileIds = [...fileIds];
    this.reason = reason;
  }
}

/** Storage has no object for a file whose row says it is stored (after the visibility wait). */
export class RetainedObjectMissingError extends Error {
  constructor() {
    super("attachment object is missing");
    this.name = "RetainedObjectMissingError";
  }
}

/** The error a failed read of a retained file's bytes becomes, from its actual cause. */
export function retainedAttachmentReadError(
  fileIds: readonly string[],
  error: unknown,
): RetainedAttachmentUnavailableError | RetainedAttachmentUnreadableError {
  if (error instanceof RetainedAttachmentUnreadableError) return error;
  if (error instanceof RetainedAttachmentUnavailableError) return error;
  if (error instanceof RetainedObjectMissingError) {
    return new RetainedAttachmentUnreadableError(fileIds, "missing", { cause: error });
  }
  if (error !== undefined && classifyObjectStorageFailure(error) === "refused") {
    return new RetainedAttachmentUnreadableError(fileIds, "refused", { cause: error });
  }
  return new RetainedAttachmentUnavailableError(
    fileIds,
    error === undefined ? undefined : { cause: error },
  );
}

/**
 * One error for several retained files whose reads failed together. A file
 * that can never be read fails the turn; the turn waits for storage only when
 * every read says the store is unreachable, and otherwise retries a few times.
 */
export function retainedAttachmentReadFailure(
  reads: ReadonlyArray<{ fileId: string; error: unknown }>,
): RetainedAttachmentUnavailableError | RetainedAttachmentUnreadableError {
  const errors = reads.map((read) => retainedAttachmentReadError([read.fileId], read.error));
  const unreadable = errors.find(
    (error): error is RetainedAttachmentUnreadableError =>
      error instanceof RetainedAttachmentUnreadableError,
  );
  if (unreadable) return unreadable;
  const undetermined = reads.find(
    (_read, index) => !(errors[index] as RetainedAttachmentUnavailableError).storageUnreachable,
  );
  const cause = (undetermined ?? reads[0])?.error;
  return new RetainedAttachmentUnavailableError(
    reads.map((read) => read.fileId),
    cause === undefined ? undefined : { cause },
  );
}
