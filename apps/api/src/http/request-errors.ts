import type { ErrorCode } from "@opengeni/contracts";
import { ConnectAttemptConflictError, ConnectAttemptNotFoundError } from "@opengeni/db";
import { McpPayloadTooLargeError } from "@opengeni/runtime/mcp-network";
import { HTTPException } from "hono/http-exception";
import { workspaceControlBusyHttpError } from "./api-error";
import { isRequestBodyValidationError } from "./request-body";

export function httpStatusForError(error: unknown): number {
  if (error instanceof ConnectAttemptConflictError) return 409;
  if (error instanceof ConnectAttemptNotFoundError) return 404;
  if (workspaceControlBusyHttpError(error)) {
    return 503;
  }
  if (isRequestBodyValidationError(error)) {
    return 400;
  }
  if (error instanceof HTTPException) {
    return error.status;
  }
  if (error instanceof McpPayloadTooLargeError) {
    return 413;
  }
  return 500;
}

export function errorCodeForStatus(status: number): ErrorCode {
  if (status === 401) return "unauthenticated";
  if (status === 402) return "payment_required";
  if (status === 403) return "forbidden";
  if (status === 404 || status === 405) return "not_found";
  if (status === 409) return "conflict";
  if (status === 410) return "gone";
  if (status === 413 || status === 422 || status === 400) return "validation_failed";
  if (status === 429) return "limit_exceeded";
  if (status === 502 || status === 503 || status === 504) return "upstream_unavailable";
  return "internal_error";
}
