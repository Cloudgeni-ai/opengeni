import {
  ADD_CREDITS_ACTION,
  API_CREDITS_REQUIRED_CODE,
  AgentConfigError,
  BYOK_PAID_CREDIT_REQUIRED_CODE,
  SUBSCRIPTION_PLAN_REQUIRED_CODE,
  SUBSCRIPTION_API_UNAVAILABLE_CODE,
  UPGRADE_PLAN_ACTION,
  byokRefusalAction,
  AllowanceExhaustedRefusal,
  GitHubRepositoryUnavailableError,
  ModelPolicyRefusedError,
  ModelUnavailableError,
  PRIVATE_EVENT_SOURCE_NEEDS_AUDIENCE_CODE,
  ScheduledTaskTargetAccessChange,
  type ErrorCode,
} from "@opengeni/contracts";
import {
  isDatabaseConnectionLoss,
  SessionUsageLimitUnavailableError,
  nestedPostgresSqlState,
  safeDatabaseErrorFacts,
  SessionCommandIdempotencyError,
  SessionControlConflictError,
  SessionApprovalForbiddenError,
  SessionMissingFromWorkspaceError,
  WorkspaceControlBusyError,
  WorkspaceContentFlowRefusedError,
} from "@opengeni/db";
import { ACCOUNT_DENIED_CODE } from "@opengeni/db/account-denial";
import {
  AuthenticationRequiredRefusal,
  ConnectionAccountSelectionError,
  isAgentSetupIncompleteCause,
  isPrivateEventSourceNeedsAudienceCause,
  MissingPermissionRefusal,
  ScheduledTaskScheduleRejectedError,
  ScheduledTaskSyncError,
  SessionUsageLimitHttpError,
  sessionUsageLimitRefusalFromError,
  TranscriptionServiceError,
} from "@opengeni/core";
import { InferenceRegionRestrictedError } from "@opengeni/runtime/model-call";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { HTTPException } from "hono/http-exception";

/** A public error message is cut after this many bytes; the SDK keeps as much. */
export const API_PUBLIC_ERROR_MESSAGE_MAX_BYTES = 512;

type ApiHttpErrorOptions = {
  code: ErrorCode;
  message: string;
  retryable?: boolean;
  outcomeUnknown?: boolean;
  details?: Record<string, unknown>;
  /** What went wrong underneath, for logs only; never sent to the client. */
  cause?: unknown;
};

/** A public, structured API failure whose message and details are safe for clients. */
export class ApiHttpError extends HTTPException {
  readonly code: ErrorCode;
  readonly retryable: boolean | undefined;
  readonly outcomeUnknown: boolean | undefined;
  readonly details: Record<string, unknown> | undefined;

  constructor(status: number, options: ApiHttpErrorOptions) {
    super(status as ContentfulStatusCode, {
      message: options.message,
      ...(options.cause === undefined ? {} : { cause: options.cause }),
    });
    this.name = "ApiHttpError";
    this.code = options.code;
    this.retryable = options.retryable;
    this.outcomeUnknown = options.outcomeUnknown;
    this.details = options.details;
  }
}

/**
 * The `Retry-After` seconds an error names in `details.retryAfterSeconds`
 * (a sandbox limit, a rate limit), or null. Sent as the standard header too,
 * so clients that honor it back off instead of retrying at once.
 */
export function apiErrorRetryAfterSeconds(error: unknown): number | null {
  if (!(error instanceof ApiHttpError)) return null;
  const seconds = error.details?.retryAfterSeconds;
  return typeof seconds === "number" && Number.isSafeInteger(seconds) && seconds > 0
    ? seconds
    : null;
}

/**
 * A session deleted while the request read it. A request that names that
 * session finds it gone (404); any other request, such as a list whose page
 * included it, read a changing workspace (409). Only a read retries blindly:
 * a write may have committed before its later read found the session gone.
 */
export function sessionMissingHttpError(
  error: unknown,
  requestUrl: string,
  method: string,
): ApiHttpError | null {
  if (!(error instanceof SessionMissingFromWorkspaceError)) return null;
  const url = new URL(requestUrl);
  const sessionId = error.sessionId.toLowerCase();
  const named = [
    ...url.pathname.split("/").map(decodeURIComponentSafe),
    ...url.searchParams.values(),
  ].some((value) => value.toLowerCase() === sessionId);
  if (named) {
    return new ApiHttpError(404, {
      code: "not_found",
      message: "session not found",
      retryable: false,
    });
  }
  const read = method === "GET" || method === "HEAD";
  return new ApiHttpError(409, {
    code: "conflict",
    message: read
      ? "A session was deleted while the request read it. Retry the request."
      : "A session was deleted while the request ran. Check whether the change applied before retrying.",
    retryable: read,
    outcomeUnknown: !read,
  });
}

function decodeURIComponentSafe(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/** A missing permission keeps its plain sentence and names the permission in `details`. */
export function missingPermissionHttpError(error: unknown): ApiHttpError | null {
  if (!(error instanceof MissingPermissionRefusal)) return null;
  return new ApiHttpError(403, {
    code: "forbidden",
    message: error.message,
    retryable: false,
    outcomeUnknown: false,
    details: error.details,
  });
}

/** A request that signs no one in says why in `details.code` (missing or lapsed sign-in). */
export function authenticationRequiredHttpError(error: unknown): ApiHttpError | null {
  if (!(error instanceof AuthenticationRequiredRefusal)) return null;
  return new ApiHttpError(401, {
    code: "unauthenticated",
    message: error.message,
    retryable: false,
    outcomeUnknown: false,
    details: error.details,
  });
}

/**
 * Approving an action on someone else's own login: says who can approve, and
 * keeps the stable code in `details` so clients can tell it from other 403s.
 */
export function approvalForbiddenHttpError(error: unknown): ApiHttpError | null {
  if (!(error instanceof SessionApprovalForbiddenError)) return null;
  return new ApiHttpError(403, {
    code: "forbidden",
    message: error.message,
    retryable: false,
    outcomeUnknown: false,
    details: {
      code: error.code,
      ...(error.owner.label ? { accountOwnerLabel: error.owner.label } : {}),
    },
  });
}

export function scheduledTaskTargetAccessHttpError(error: unknown): ApiHttpError | null {
  if (!(error instanceof HTTPException)) return null;
  // A private event source whose automation can't be Only me: share it or not.
  if (error.status === 422 && isPrivateEventSourceNeedsAudienceCause(error.cause))
    return new ApiHttpError(422, {
      code: "validation_failed",
      message: error.message,
      retryable: false,
      outcomeUnknown: false,
      details: { code: PRIVATE_EVENT_SOURCE_NEEDS_AUDIENCE_CODE },
    });
  if (error.status !== 409) return null;
  // A ready-made agent's trigger refused until its required connections are on.
  if (isAgentSetupIncompleteCause(error.cause))
    return new ApiHttpError(409, {
      code: "conflict",
      message: error.message,
      retryable: false,
      outcomeUnknown: false,
      details: { code: error.cause.code, missing: error.cause.missing },
    });
  const result = ScheduledTaskTargetAccessChange.safeParse(error.cause);
  return result.success
    ? new ApiHttpError(409, {
        code: "conflict",
        message: error.message,
        retryable: false,
        outcomeUnknown: false,
        details: result.data,
      })
    : null;
}

/**
 * A scheduled-task create or edit whose schedule the scheduler did not take.
 * Says plainly whether the change was saved: undone (nothing to reconcile;
 * retry), or not undone (outcome unknown; the saved task is reconciled).
 * A refusal for a limit or an unreachable scheduler is a retryable 503. An
 * undone schedule that can't be built as written is the caller's to change:
 * a 422. Any other scheduler error, including its refusal of a write for
 * another reason, is a 500. Neither is retryable, since repeating the same write fails the same way. `details.code` is
 * `scheduled_task_<reason>`. Lock or commit failures keep their own mapping.
 *
 * `existingTask` words an undone edit, pause or resume of a task that already
 * existed: the task was left as it was, rather than nothing being saved.
 */
export function scheduledTaskSyncHttpError(
  error: unknown,
  options: { existingTask?: boolean } = {},
): ApiHttpError | null {
  if (!(error instanceof ScheduledTaskSyncError) || error.reason === "storage_error") return null;
  const busy = error.reason === "scheduler_refused" || error.reason === "scheduler_unavailable";
  const unbuildable =
    error.persistenceRestored &&
    error.cause instanceof ScheduledTaskScheduleRejectedError &&
    error.cause.scheduleUnbuildable
      ? error.cause
      : null;
  const fix = !unbuildable
    ? ""
    : unbuildable.runYearOutOfRange
      ? " A one-time run must fall in the years 2000 to 2100."
      : " Check its dates, times and time zone.";
  const message = !error.persistenceRestored
    ? "The schedule could not be registered, and the change may still be saved. Check the scheduled task before retrying."
    : options.existingTask
      ? busy
        ? "The scheduler can't take this change right now, so the scheduled task was left as it was. Try again later."
        : `The schedule could not be updated, so the scheduled task was left as it was.${fix}`
      : busy
        ? "The scheduler can't take this schedule right now, so the change was not saved. Try again later."
        : `The schedule could not be registered, so the change was not saved.${fix}`;
  return new ApiHttpError(busy ? 503 : unbuildable ? 422 : 500, {
    code: busy ? "upstream_unavailable" : unbuildable ? "validation_failed" : "internal_error",
    message,
    retryable: busy,
    outcomeUnknown: !error.persistenceRestored,
    details: { code: `scheduled_task_${error.reason}` },
    cause: error,
  });
}

/** Preserve typed admission details through the common public error envelope. */
export function allowanceExhaustedHttpError(error: unknown): ApiHttpError | null {
  if (!(error instanceof HTTPException) || error.status !== 402) return null;
  const parsed = AllowanceExhaustedRefusal.safeParse(
    error.cause && typeof error.cause === "object"
      ? Object.fromEntries(Object.entries(error.cause).filter(([key]) => key !== "allowed"))
      : error.cause,
  );
  if (!parsed.success) return null;
  const { code, message, ...details } = parsed.data;
  return new ApiHttpError(402, {
    code,
    message,
    retryable: false,
    outcomeUnknown: false,
    details,
  });
}

/**
 * Core's "no credits for this model" refusal (a 402 whose cause is the
 * `insufficient_credits` limit decision) keeps its public `payment_required`
 * code and gains the stable `details.code: "insufficient_credits"`, so
 * callers can tell it from other 402s without matching message text.
 */
export function insufficientCreditsHttpError(error: unknown): ApiHttpError | null {
  if (error instanceof TranscriptionServiceError && error.subscriptionCode) {
    error = new HTTPException(
      error.subscriptionCode === SUBSCRIPTION_API_UNAVAILABLE_CODE ? 403 : 402,
      {
        message: error.message,
        cause: { allowed: false, code: error.subscriptionCode },
      },
    );
  }
  if (!(error instanceof HTTPException)) return null;
  const cause = error.cause as { allowed?: unknown; code?: unknown } | null | undefined;
  if (!cause || typeof cause !== "object" || cause.allowed !== false) return null;
  if (
    error.status === 403 &&
    (cause.code === SUBSCRIPTION_API_UNAVAILABLE_CODE || cause.code === ACCOUNT_DENIED_CODE)
  ) {
    return new ApiHttpError(403, {
      code: "forbidden",
      message: error.message,
      retryable: false,
      outcomeUnknown: false,
      details: { code: cause.code },
    });
  }
  if (error.status !== 402) return null;
  if (
    cause.code !== "insufficient_credits" &&
    cause.code !== API_CREDITS_REQUIRED_CODE &&
    cause.code !== BYOK_PAID_CREDIT_REQUIRED_CODE &&
    cause.code !== SUBSCRIPTION_PLAN_REQUIRED_CODE
  ) {
    return null;
  }
  // API work found no credits (plan credit never pays for it), the person's
  // own key found no paid credit for its fee, or their own subscription found
  // no paid plan: say so and offer the one action that fixes it.
  return new ApiHttpError(402, {
    code: "payment_required",
    message: error.message,
    retryable: false,
    outcomeUnknown: false,
    details:
      cause.code === API_CREDITS_REQUIRED_CODE
        ? { code: cause.code, action: { ...ADD_CREDITS_ACTION } }
        : cause.code === BYOK_PAID_CREDIT_REQUIRED_CODE
          ? { code: cause.code, action: { ...byokRefusalAction(error.message) } }
          : cause.code === SUBSCRIPTION_PLAN_REQUIRED_CODE
            ? { code: cause.code, action: { ...UPGRADE_PLAN_ACTION } }
            : { code: "insufficient_credits" },
  });
}

const SESSION_USAGE_LIMIT_ERROR_CODES: Record<SessionUsageLimitHttpError["code"], ErrorCode> = {
  session_usage_limit_conflict: "conflict",
  session_usage_limit_not_root: "conflict",
  session_usage_limit_preparing: "conflict",
  session_usage_limit_disabled: "validation_failed",
  session_usage_limit_forbidden: "forbidden",
  session_usage_limit_unavailable: "upstream_unavailable",
  session_not_found: "not_found",
};

/**
 * Per-task usage limits. A reached root limit is a non-retryable 402
 * `session_usage_limit_reached` whose details carry only the public refusal
 * fields; it is never `allowance_exhausted`, `payment_required` or a purchase
 * prompt. Limit writes map to stable `details.code` values. Unreadable usage
 * state is a retryable 503 that was not applied (never unlimited).
 */
export function sessionUsageLimitHttpError(error: unknown): ApiHttpError | null {
  const refusal = sessionUsageLimitRefusalFromError(error);
  if (refusal) {
    return new ApiHttpError(402, {
      code: "session_usage_limit_reached",
      message: refusal.message,
      retryable: false,
      outcomeUnknown: false,
      details: {
        basis: refusal.basis,
        rootSessionId: refusal.rootSessionId,
        limitMicros: refusal.limitMicros,
        usedMicros: refusal.usedMicros,
      },
    });
  }
  if (error instanceof SessionUsageLimitHttpError) {
    return new ApiHttpError(error.status, {
      code: SESSION_USAGE_LIMIT_ERROR_CODES[error.code],
      message: error.message,
      retryable: error.code === "session_usage_limit_unavailable",
      outcomeUnknown: false,
      details: { ...error.details, code: error.code },
    });
  }
  const unavailable =
    error instanceof SessionUsageLimitUnavailableError
      ? error
      : error instanceof HTTPException && error.cause instanceof SessionUsageLimitUnavailableError
        ? error.cause
        : null;
  if (unavailable) {
    return new ApiHttpError(503, {
      code: "upstream_unavailable",
      message: "Usage for this task is temporarily unavailable. Try again shortly.",
      retryable: true,
      outcomeUnknown: false,
      details: { code: "session_usage_limit_unavailable" },
    });
  }
  return null;
}

/**
 * A request-scoped session/workspace mutation could not enter the workspace
 * control prefix within its bounded wait. The transaction rolled back before
 * any write, so the outcome is known and the client may retry. `app.onError`
 * applies this once for every route; Slack interactions keep the raw typed
 * error so their retry classifier treats it as transient.
 */
export function workspaceControlBusyHttpError(error: unknown): ApiHttpError | null {
  const busy =
    error instanceof WorkspaceControlBusyError
      ? error
      : error instanceof HTTPException && error.cause instanceof WorkspaceControlBusyError
        ? error.cause
        : null;
  if (!busy) return null;
  return new ApiHttpError(503, {
    code: "upstream_unavailable",
    message: "The workspace is busy applying other session commands; retry shortly.",
    retryable: true,
    outcomeUnknown: false,
    details: { code: busy.code, lockTimeoutMs: busy.lockTimeoutMs },
  });
}

/** `details.code` of the retryable 503 for a request whose database connection was lost. */
export const DATABASE_UNAVAILABLE_ERROR_DETAIL_CODE = "DATABASE_UNAVAILABLE";

/**
 * The request's database connection went away (an operator drain, failover,
 * restart, or socket loss) rather than the statement being rejected. That is a
 * brief, retryable outage, not an internal error. A read is safe to repeat. A
 * mutation's outcome is unknown: the connection may have dropped after COMMIT,
 * or after an earlier transaction of the same request committed, so the client
 * must reconcile by its own idempotency key before resending.
 */
export function databaseUnavailableHttpError(
  error: unknown,
  method: string,
  options: { outcomeUnknown?: boolean } = {},
): ApiHttpError | null {
  if (error instanceof ApiHttpError) return null;
  if (error instanceof HTTPException && error.status < 500) return null;
  if (!isDatabaseConnectionLoss(error)) return null;
  const safeMethod = method === "GET" || method === "HEAD" || method === "OPTIONS";
  return new ApiHttpError(503, {
    code: "upstream_unavailable",
    message: "The workspace is temporarily unavailable. Retry shortly.",
    retryable: true,
    outcomeUnknown: options.outcomeUnknown ?? !safeMethod,
    details: { code: DATABASE_UNAVAILABLE_ERROR_DETAIL_CODE },
  });
}

/** `details.code` of the retryable 503 for a deadlock/serialization victim. */
export const DATABASE_CONTENTION_ERROR_DETAIL_CODE = "DATABASE_CONTENTION";

/**
 * PostgreSQL aborted the request's transaction as a deadlock (40P01) or
 * serialization (40001) victim after any in-process retry was exhausted. The
 * aborted transaction committed nothing, so this is transient contention, not
 * an internal error. A read is safe to repeat. For a mutation the default is
 * `outcomeUnknown` because an earlier transaction of the same request may have
 * committed; a route whose only write is the aborted idempotent transaction
 * passes `outcomeUnknown: false`.
 */
export function databaseContentionHttpError(
  error: unknown,
  method: string,
  options: { outcomeUnknown?: boolean } = {},
): ApiHttpError | null {
  if (error instanceof ApiHttpError) return null;
  if (error instanceof HTTPException && error.status < 500) return null;
  const sqlState = nestedPostgresSqlState(error);
  if (sqlState !== "40P01" && sqlState !== "40001") return null;
  const safeMethod = method === "GET" || method === "HEAD" || method === "OPTIONS";
  return new ApiHttpError(503, {
    code: "upstream_unavailable",
    message: "The workspace hit transient database contention. Retry shortly.",
    retryable: true,
    outcomeUnknown: options.outcomeUnknown ?? !safeMethod,
    details: { code: DATABASE_CONTENTION_ERROR_DETAIL_CODE, sqlState },
  });
}

/**
 * A typed agent-configuration failure (capability unavailable, conflict,
 * widening, not enabled). Rendered as 422 validation_failed with the specific
 * code in `details.code` so clients can branch without parsing messages.
 */
export function agentConfigHttpError(error: unknown): ApiHttpError | null {
  const cause =
    error instanceof AgentConfigError
      ? error
      : error instanceof HTTPException && error.cause instanceof AgentConfigError
        ? error.cause
        : null;
  if (!cause) return null;
  return new ApiHttpError(422, {
    code: "validation_failed",
    message: cause.message,
    retryable: false,
    details: {
      code: cause.code,
      ...(cause.capability ? { capability: cause.capability } : {}),
    },
  });
}

/**
 * EU-only refusals, rendered as 422 `region_restricted`; retrying can't
 * change them. Content from an EU-only workspace would reach a workspace that
 * isn't EU-only, or EU-only inference refused a model-backed feature with no
 * EU route. The inference refusal also carries `details.code:
 * "region_restricted"`, the code every availability field reports for it.
 */
export function regionRestrictedHttpError(error: unknown): ApiHttpError | null {
  if (error instanceof InferenceRegionRestrictedError) {
    return new ApiHttpError(422, {
      code: "region_restricted",
      message: error.message,
      retryable: false,
      outcomeUnknown: false,
      details: { code: error.code },
    });
  }
  const cause =
    error instanceof WorkspaceContentFlowRefusedError
      ? error
      : error instanceof HTTPException && error.cause instanceof WorkspaceContentFlowRefusedError
        ? error.cause
        : null;
  if (!cause) return null;
  return new ApiHttpError(422, {
    code: "region_restricted",
    message: cause.message,
    retryable: false,
    outcomeUnknown: false,
  });
}

/**
 * The requested or stored model is not in the live catalog. Rendered as the
 * same 422 `validation_failed` with its historical message, plus
 * `details.code: "model_unavailable"` and the model id so clients can ask for
 * another model rather than offer a retry that cannot succeed.
 */
export function modelUnavailableHttpError(error: unknown): ApiHttpError | null {
  const cause =
    error instanceof ModelUnavailableError
      ? error
      : error instanceof HTTPException && error.cause instanceof ModelUnavailableError
        ? error.cause
        : null;
  if (!cause) return null;
  return new ApiHttpError(422, {
    code: "validation_failed",
    message: cause.message,
    retryable: false,
    outcomeUnknown: false,
    details: { code: cause.code, modelId: cause.modelId },
  });
}

/**
 * A model the workspace's model policy refuses. The same request is refused
 * again until someone changes the model or the policy, so clients get
 * `details.code: "model_policy"` with the rule (`reason`) instead of a retry.
 */
export function modelPolicyRefusedHttpError(error: unknown): ApiHttpError | null {
  const cause =
    error instanceof ModelPolicyRefusedError
      ? error
      : error instanceof HTTPException && error.cause instanceof ModelPolicyRefusedError
        ? error.cause
        : null;
  if (!cause) return null;
  return new ApiHttpError(422, {
    code: "validation_failed",
    message: cause.message,
    retryable: false,
    outcomeUnknown: false,
    details: { code: cause.code, modelId: cause.modelId, reason: cause.reason },
  });
}

/**
 * GitHub App repositories the workspace can no longer use. The same 422
 * `validation_failed` with its historical message, plus
 * `details.code: "github_repository_unavailable"` and the repositories, so
 * clients can say which repository to remove or restore instead of "check
 * your input".
 */
export function githubRepositoryUnavailableHttpError(error: unknown): ApiHttpError | null {
  const cause =
    error instanceof GitHubRepositoryUnavailableError
      ? error
      : error instanceof HTTPException && error.cause instanceof GitHubRepositoryUnavailableError
        ? error.cause
        : null;
  if (!cause) return null;
  return new ApiHttpError(422, {
    code: "validation_failed",
    message: cause.message,
    retryable: false,
    outcomeUnknown: false,
    details: { code: cause.code, repositories: [...cause.repositories] },
  });
}

/** Keep a rejected credential selection actionable without changing its authority. */
export function connectionAccountSelectionHttpError(error: unknown): ApiHttpError | null {
  if (!(error instanceof ConnectionAccountSelectionError)) return null;
  return new ApiHttpError(422, {
    code: "validation_failed",
    message:
      "A selected connector account is unavailable. Review your connected accounts before sending again.",
    retryable: false,
    outcomeUnknown: false,
    details: { code: "connection_account_selection_unavailable", ...error.diagnostic },
  });
}

/**
 * A session command that lost a race with another change, or reused an
 * operation key with different input. Repeating it unchanged is refused again,
 * so it is the caller's 409. Routes that answer these themselves are unaffected.
 */
export function sessionCommandConflictHttpError(error: unknown): ApiHttpError | null {
  if (
    !(error instanceof SessionControlConflictError) &&
    !(error instanceof SessionCommandIdempotencyError)
  )
    return null;
  return new ApiHttpError(409, {
    code: "conflict",
    message: error.message,
    retryable: false,
    outcomeUnknown: false,
    details: { code: error.code },
  });
}

/**
 * Interaction operation ids are unique across workspaces, while the check for
 * an earlier use reads only the caller's own. An id taken elsewhere therefore
 * fails on the insert, which is the same conflict as one taken here.
 */
export function interactionOperationIdHttpError(error: unknown): ApiHttpError | null {
  if (error instanceof ApiHttpError) return null;
  if (safeDatabaseErrorFacts(error).constraint !== "interaction_resource_operations_pkey")
    return null;
  return new ApiHttpError(409, {
    code: "conflict",
    message: "Operation id is already bound to another interaction request",
    retryable: false,
    outcomeUnknown: false,
  });
}
