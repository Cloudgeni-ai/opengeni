import {
  type AccessGrant,
  FIRST_PARTY_TOOL_ARGUMENT_REJECTED_META_KEY,
  type Permission,
  type SecretReferenceError,
  type SecretReferenceFailureCode,
  VAULT_ERROR_HTTP_STATUS,
  type VaultErrorCode,
} from "@opengeni/contracts";
import { SessionAuthorizationDeniedError, turnPersonRefusalFor } from "@opengeni/core";
import {
  AgentCommandAuthorityError,
  SessionCommandIdempotencyError,
  SessionControlConflictError,
} from "@opengeni/db";
import { HTTPException } from "hono/http-exception";

/**
 * A first-party tool refusing a call as designed: the call asks for something
 * the current state does not allow (the session already has an active goal,
 * the recipient has turned notices off, the turn was replaced), so nothing
 * was done. The message is exactly what the caller sees, as for any thrown
 * error. It is recorded as a `rejected` tool call, not as a tool failure.
 *
 * A fault (a missing configuration, an unavailable dependency, a bug) is not
 * a refusal and keeps throwing a plain error.
 */
export class ToolRefusal extends Error {
  override name = "ToolRefusal";
}

/**
 * A first-party tool refusing the caller's arguments before doing any work:
 * a bad combination of fields, a malformed cursor, an ID that names nothing.
 */
export class ToolArgumentError extends ToolRefusal {
  override name = "ToolArgumentError";
}

/**
 * The refusal of a call the agent's own credential allows but the person its
 * turn works for may not make, or null when `permission` isn't withheld.
 */
export function turnPersonToolRefusal(
  grant: AccessGrant,
  permission: Permission | null,
): ToolRefusal | null {
  return permission && new ToolRefusal(turnPersonRefusalFor(grant, permission));
}

/**
 * HTTP statuses that mean the request itself was refused: it was invalid or
 * named something that does not exist. 409 is not among them: a conflict can
 * also report a call whose outcome is unknown, so a state conflict is a
 * refusal only when its error says so.
 */
const REFUSAL_HTTP_STATUSES: ReadonlySet<number> = new Set([400, 404, 410, 422]);

export function isRefusalHttpStatus(status: number): boolean {
  return REFUSAL_HTTP_STATUSES.has(status);
}

function isRefusalHttpException(error: unknown): boolean {
  return error instanceof HTTPException && isRefusalHttpStatus(error.status);
}

/**
 * Whether a vault error code is a refusal. The vault's status table declares
 * its conflicts explicitly (a name or generation conflict, a provider
 * refusing the item shape) and reports an unknown outcome as 503, so its 409s
 * are refusals too.
 */
export function isVaultRefusalCode(code: VaultErrorCode): boolean {
  const status = VAULT_ERROR_HTTP_STATUS[code];
  return isRefusalHttpStatus(status) || status === 409;
}

/**
 * Secret-reference failures where the vault isn't serving. Every other code
 * is about the reference or its use, so the call was refused.
 */
const SECRET_PROVIDER_FAILURE_CODES: ReadonlySet<SecretReferenceFailureCode> = new Set([
  "provider_unavailable",
  "provider_rate_limited",
  "provider_auth_expired",
]);

/**
 * Whether a call was refused because of its secret references. A turn that
 * has used its own allowance of vault requests (`attemptLimit`) is refused; a
 * vault that is down, limits requests itself or needs signing in is a failure.
 */
export function isSecretReferenceRefusal(error: SecretReferenceError): boolean {
  return (
    error.failures.length > 0 &&
    error.failures.every(
      (failure) =>
        failure.attemptLimit !== undefined || !SECRET_PROVIDER_FAILURE_CODES.has(failure.code),
    )
  );
}

/**
 * Typed refusals from the shared session-control and authorization code: a
 * reused operation key, a concurrent change to what the call depends on (such
 * as a goal's objective revision), a caller whose turn is stale or that may
 * not act on the target, and a session the caller cannot see.
 */
function isDomainRefusal(error: unknown): boolean {
  return (
    error instanceof SessionCommandIdempotencyError ||
    error instanceof SessionControlConflictError ||
    error instanceof AgentCommandAuthorityError ||
    error instanceof SessionAuthorizationDeniedError
  );
}

/**
 * Whether a tool's error is a designed refusal of the call rather than a
 * failure: a {@link ToolRefusal}, a typed refusal from the shared session
 * code, or an API 400/404/410/422 (also when re-thrown as the cause of a plain
 * error that keeps its message).
 */
export function isToolRefusal(error: unknown): boolean {
  if (error instanceof ToolRefusal || isDomainRefusal(error)) return true;
  if (error instanceof HTTPException) return isRefusalHttpStatus(error.status);
  return (
    error instanceof Error &&
    error.cause instanceof Error &&
    error.cause.message === error.message &&
    (isRefusalHttpException(error.cause) || isDomainRefusal(error.cause))
  );
}

/**
 * The MCP SDK refuses arguments that do not match a tool's input schema before
 * the tool runs, and turns that into an error result carrying only this
 * message (`McpServer.validateToolInput`, an InvalidParams McpError). An
 * unknown or disabled tool is refused with the same code but is not matched.
 */
const SDK_ARGUMENT_REJECTION =
  /^(?:MCP error -32602: )?(?:Input validation error: )?Invalid arguments for tool /u;

export function isSdkToolArgumentRejectionMessage(message: string): boolean {
  return SDK_ARGUMENT_REJECTION.test(message);
}

/** Mark an error result as a refusal. Its content, the only part the model
 * sees, stays exactly as it was. */
export function markToolRefusal<T extends object>(
  result: T,
): T & { _meta: Record<string, unknown> } {
  const meta = (result as { _meta?: Record<string, unknown> })._meta;
  return { ...result, _meta: { ...meta, [FIRST_PARTY_TOOL_ARGUMENT_REJECTED_META_KEY]: true } };
}

/** The error result the MCP SDK makes from a thrown error, marked as a
 * refusal. */
export function toolRefusalResult(error: Error) {
  return markToolRefusal({
    content: [{ type: "text" as const, text: error.message }],
    isError: true as const,
  });
}

/**
 * App error codes that refuse the call. A conflict, an SQL error, an
 * unavailable service or a tool that failed is not among them.
 */
const APP_REFUSAL_CODES: ReadonlySet<string> = new Set([
  "validation",
  "not_found",
  "forbidden",
  "quota_exceeded",
  "rate_limited",
]);

/** A refusal's code after the work began: something may have changed. */
function mayHaveRun(details: unknown): boolean {
  const { partialRebuild, outcomeUnknown } = (details ?? {}) as Record<string, unknown>;
  return partialRebuild === true || outcomeUnknown === true;
}

/** The error result of the app tools, marked when the call was refused. */
export function appToolErrorResult(error: { code: string; message: string; details: unknown }) {
  const envelope = {
    error: { code: error.code, message: error.message, details: error.details },
  };
  const result = {
    content: [{ type: "text" as const, text: JSON.stringify(envelope, null, 2) }],
    structuredContent: envelope,
    isError: true as const,
  };
  return APP_REFUSAL_CODES.has(error.code) && !mayHaveRun(error.details)
    ? markToolRefusal(result)
    : result;
}
