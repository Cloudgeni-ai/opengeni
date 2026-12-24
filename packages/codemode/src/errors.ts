import type {
  AttemptToolResult as AttemptToolResultValue,
  CodemodeOperation as CodemodeOperationValue,
} from "@opengeni/contracts";

export class CodemodeTransportError extends Error {
  readonly code = "codemode_transport_error";
  readonly remoteCode: string | null;
  readonly retryable: boolean | null;
  readonly outcomeUnknown: boolean | null;
  readonly details: Readonly<Record<string, unknown>> | null;

  constructor(
    message: string,
    readonly status: number | null = null,
    options: {
      code?: string;
      retryable?: boolean;
      outcomeUnknown?: boolean;
      details?: Readonly<Record<string, unknown>>;
    } = {},
  ) {
    super(message);
    this.name = "CodemodeTransportError";
    this.remoteCode = options.code ?? null;
    this.retryable = options.retryable ?? null;
    this.outcomeUnknown = options.outcomeUnknown ?? null;
    this.details = options.details ?? null;
  }
}

export class CodemodeOperationError extends Error {
  constructor(
    readonly operation: CodemodeOperationValue,
    readonly code: string,
  ) {
    super(operation.errorMessage ?? `Codemode operation ${operation.state}`);
    this.name = "CodemodeOperationError";
    // Preserve the public operation property without dumping protected arguments into error logs.
    Object.defineProperty(this, "operation", { value: operation, enumerable: false });
  }
}

/** Compact receipt: payloads remain in the protected operation journal. */
export class CodemodeApprovalPendingError extends Error {
  readonly code = "codemode_approval_pending";
  readonly state = "waiting_for_approval";
  constructor(
    readonly operationId: string,
    readonly approvalRequestId: string | undefined,
  ) {
    super(
      `Operation ${operationId} is waiting for approval. After review, read or resume this handle; do not submit its arguments again.`,
    );
    this.name = "CodemodeApprovalPendingError";
  }
}

export class CodemodeToolCallError extends Error {
  readonly code: string;
  readonly retryable: boolean;

  constructor(readonly result: AttemptToolResultValue) {
    const error = structuredToolError(result);
    super(error.message);
    this.name = "CodemodeToolCallError";
    this.code = error.code;
    this.retryable = error.retryable;
  }
}

export class CodemodeToolContractError extends Error {
  readonly code = "invalid_tool_result";

  constructor(message: string) {
    super(message);
    this.name = "CodemodeToolContractError";
  }
}

/** The API's refusal for a bearer whose agent attempt has ended. It never
 * becomes valid again; only a different (renewed) bearer can succeed. */
export const CODEMODE_CALLER_STALE_CODE = "agent_attempt_caller_stale";

/** True when the attempt bearer used for this request was refused permanently. */
export function isCodemodeCallerStaleError(error: unknown): error is CodemodeTransportError {
  return error instanceof CodemodeTransportError && error.remoteCode === CODEMODE_CALLER_STALE_CODE;
}

function structuredToolError(result: AttemptToolResultValue): {
  code: string;
  message: string;
  retryable: boolean;
} {
  const structured = result.structuredContent as
    | { error?: { code?: unknown; message?: unknown; retryable?: unknown } }
    | undefined;
  const error = structured?.error;
  return {
    code: typeof error?.code === "string" ? error.code : "tool_error",
    message: typeof error?.message === "string" ? error.message : "Codemode tool failed",
    retryable: error?.retryable === true,
  };
}
