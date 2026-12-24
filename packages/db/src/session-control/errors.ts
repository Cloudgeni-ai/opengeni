export class SessionControlInvariantError extends Error {
  readonly code = "SESSION_CONTROL_INVARIANT";

  constructor(message: string) {
    super(message);
    this.name = "SessionControlInvariantError";
  }
}

/**
 * The session is not in its workspace: it never was, or a concurrent deletion
 * committed while the caller waited on the workspace-control lock. Callers
 * that only catch the invariant error still see one; an HTTP surface answers
 * 404 instead of a server error.
 */
export class SessionMissingFromWorkspaceError extends SessionControlInvariantError {
  constructor(readonly sessionId: string) {
    super(`Session ${sessionId} does not exist in its workspace`);
  }
}

export class SessionControlConflictError extends Error {
  readonly code = "CONTROL_CHANGED";

  constructor(message = "The workstream control changed") {
    super(message);
    this.name = "SessionControlConflictError";
  }
}

/** The session has no goal for the requested goal change. */
export class SessionGoalNotFoundError extends Error {
  readonly code = "SESSION_GOAL_NOT_FOUND";

  constructor() {
    super("this session has no goal");
    this.name = "SessionGoalNotFoundError";
  }
}

export class SessionCommandIdempotencyError extends Error {
  readonly code = "IDEMPOTENCY_KEY_REUSED";

  constructor() {
    super("The operation key was already used with different input");
    this.name = "SessionCommandIdempotencyError";
  }
}
