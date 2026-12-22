export class RecordingNotFoundError extends Error {
  readonly name = "RecordingNotFoundError";
  constructor(message = "Recording not found") {
    super(message);
  }
}

/** The request conflicts with what is stored (a reused id, different chunk bytes). */
export class RecordingConflictError extends Error {
  readonly name = "RecordingConflictError";
  constructor(
    message: string,
    readonly code: string,
  ) {
    super(message);
  }
}

/** Only the person who recorded may do this. */
export class RecordingForbiddenError extends Error {
  readonly name = "RecordingForbiddenError";
  constructor(message = "Only the person who recorded this can do that") {
    super(message);
  }
}
