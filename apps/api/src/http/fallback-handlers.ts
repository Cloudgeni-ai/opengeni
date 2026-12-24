import { UnsupportedLatencyModeError } from "@opengeni/config";
import {
  type ErrorCode,
  ErrorEnvelope,
  OPENGENI_API_CONTRACT_HEADER,
  OPENGENI_API_CONTRACT_REVISION,
  OPENGENI_CORRELATION_HEADER,
  OrganizationIntegrationDeniedError,
} from "@opengeni/contracts";
import { type ApiRouteDeps, PersonalWorkspacesOffError } from "@opengeni/core";
import {
  ConnectAttemptConflictError,
  ConnectAttemptNotFoundError,
  SessionRepositoryRemovedError,
} from "@opengeni/db";
import { McpPayloadTooLargeError } from "@opengeni/runtime/mcp-network";
import {
  BrowserControlProtocolError,
  BrowserControlTransportError,
} from "@opengeni/runtime/sandbox";
import type { Context, Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { agentAttemptStaleHttpError } from "../access-grant-rls";
import { subscriptionSettingsLockedHttpError } from "../routes/model-account-settings";
import { archivedSessionImportErrorResponse } from "../routes/session-history-imports";
import {
  ApiHttpError,
  DATABASE_CONTENTION_ERROR_DETAIL_CODE,
  DATABASE_UNAVAILABLE_ERROR_DETAIL_CODE,
  agentConfigHttpError,
  allowanceExhaustedHttpError,
  apiErrorRetryAfterSeconds,
  authenticationRequiredHttpError,
  connectionAccountSelectionHttpError,
  databaseContentionHttpError,
  databaseUnavailableHttpError,
  githubRepositoryUnavailableHttpError,
  insufficientCreditsHttpError,
  interactionOperationIdHttpError,
  missingPermissionHttpError,
  modelPolicyRefusedHttpError,
  modelUnavailableHttpError,
  regionRestrictedHttpError,
  scheduledTaskSyncHttpError,
  scheduledTaskTargetAccessHttpError,
  sessionCommandConflictHttpError,
  sessionMissingHttpError,
  sessionUsageLimitHttpError,
  workspaceControlBusyHttpError,
} from "./api-error";
import { isNativeIosRequest, neutralPurchaseRefusalMessage } from "./native-purchase-presentation";
import { nullCharacterHttpError } from "./null-character";
import { invalidPathIdentifierHttpError, invalidQueryIdentifierHttpError } from "./path-identifier";
import { rejectedValueHttpError } from "./rejected-value";
import { requestBodyValidationHttpError } from "./request-body";
import { errorCodeForStatus, httpStatusForError } from "./request-errors";

const API_PUBLIC_ERROR_MESSAGE_MAX_BYTES = 512;

export function installFallbackHandlers(
  app: Hono,
  routeDeps: ApiRouteDeps,
  correlationIds: WeakMap<Context, string>,
  logHttpFailure: (c: Context, status: number, code: ErrorCode, error?: unknown) => void,
): void {
  app.notFound((c) => {
    if (!new URL(c.req.url).pathname.startsWith("/v1/")) return c.text("Not Found", 404);
    const requestId = correlationIds.get(c) ?? crypto.randomUUID();
    return c.json(
      ErrorEnvelope.parse({
        error: {
          status: 404,
          code: "not_found",
          message: "Resource not found.",
          retryable: false,
          requestId,
        },
      }),
      404,
    );
  });

  app.onError(async (rawError, c) => {
    const requestId = correlationIds.get(c) ?? crypto.randomUUID();
    c.header(OPENGENI_CORRELATION_HEADER, requestId);
    if (new URL(c.req.url).pathname.startsWith("/v1/")) {
      c.header(OPENGENI_API_CONTRACT_HEADER, OPENGENI_API_CONTRACT_REVISION);
    }
    // Archives remain read-only through the existing Send/Steer/control paths.
    const importErrorResponse = archivedSessionImportErrorResponse(c, rawError);
    if (importErrorResponse) return importErrorResponse;
    // One central mapping for every Send/Steer/control route: a bounded
    // control-prefix wait that expired is a known, retryable, not-applied 503.
    const error =
      rawError instanceof OrganizationIntegrationDeniedError ||
      rawError instanceof SessionRepositoryRemovedError
        ? new HTTPException(403, { message: rawError.message })
        : rawError instanceof PersonalWorkspacesOffError
          ? new ApiHttpError(403, {
              code: "forbidden",
              message: rawError.message,
              retryable: false,
              outcomeUnknown: false,
              details: { code: rawError.code },
            })
          : (missingPermissionHttpError(rawError) ??
            agentAttemptStaleHttpError(rawError, c.req.raw) ??
            sessionMissingHttpError(rawError, c.req.url, c.req.method) ??
            authenticationRequiredHttpError(rawError) ??
            sessionUsageLimitHttpError(rawError) ??
            allowanceExhaustedHttpError(rawError) ??
            insufficientCreditsHttpError(rawError) ??
            subscriptionSettingsLockedHttpError(rawError) ??
            workspaceControlBusyHttpError(rawError) ??
            regionRestrictedHttpError(rawError) ??
            scheduledTaskTargetAccessHttpError(rawError) ??
            scheduledTaskSyncHttpError(rawError) ??
            agentConfigHttpError(rawError) ??
            modelUnavailableHttpError(rawError) ??
            modelPolicyRefusedHttpError(rawError) ??
            githubRepositoryUnavailableHttpError(rawError) ??
            connectionAccountSelectionHttpError(rawError) ??
            (rawError instanceof UnsupportedLatencyModeError
              ? new ApiHttpError(422, {
                  code: "validation_failed",
                  message: rawError.message,
                  retryable: false,
                  outcomeUnknown: false,
                  details: {
                    code: rawError.code,
                    modelId: rawError.modelId,
                    latencyMode: rawError.latencyMode,
                    allowedLatencyModes: [...rawError.allowedLatencyModes],
                  },
                })
              : null) ??
            requestBodyValidationHttpError(rawError) ??
            invalidPathIdentifierHttpError(rawError, new URL(c.req.url).pathname) ??
            invalidQueryIdentifierHttpError(rawError, new URL(c.req.url).searchParams) ??
            (await nullCharacterHttpError(rawError, c)) ??
            (await rejectedValueHttpError(rawError, c)) ??
            sessionCommandConflictHttpError(rawError) ??
            interactionOperationIdHttpError(rawError) ??
            databaseUnavailableHttpError(rawError, c.req.method) ??
            databaseContentionHttpError(rawError, c.req.method) ??
            rawError);
    const apiError = error instanceof ApiHttpError ? error : null;
    const status = httpStatusForError(error);
    const code: ErrorCode = apiError?.code ?? errorCodeForStatus(status);
    if (status >= 500) logHttpFailure(c, status, code, rawError);
    if (
      apiError?.details?.code === DATABASE_UNAVAILABLE_ERROR_DETAIL_CODE ||
      apiError?.details?.code === DATABASE_CONTENTION_ERROR_DETAIL_CODE
    ) {
      c.header("retry-after", "1");
    }
    // A refusal that names when to retry (a sandbox limit, a rate limit)
    // says so in the standard header too, for clients that honor it.
    const retryAfterSeconds = apiErrorRetryAfterSeconds(apiError);
    if (retryAfterSeconds !== null) c.header("retry-after", String(retryAfterSeconds));
    const purchaseCode = apiError?.details?.code;
    const nativePurchaseMessage =
      apiError && typeof purchaseCode === "string"
        ? neutralPurchaseRefusalMessage(
            purchaseCode,
            apiError.message,
            /\/recordings(?:\/|$)/u.test(c.req.path) ? "transcription" : "model",
          )
        : null;
    const hidePurchase = nativePurchaseMessage !== null && (await isNativeIosRequest(c, routeDeps));
    const details =
      hidePurchase && apiError?.details
        ? Object.fromEntries(Object.entries(apiError.details).filter(([key]) => key !== "action"))
        : apiError?.details;
    const envelope = ErrorEnvelope.parse({
      error: {
        status,
        code,
        message: apiError
          ? (boundedPublicMessage(hidePurchase ? nativePurchaseMessage : apiError.message) ??
            "Request failed.")
          : publicErrorMessage(error, status),
        retryable: apiError?.retryable ?? retryableHttpStatus(status),
        ...((apiError?.outcomeUnknown ?? mutationOutcomeUnknown(error, c.req.method))
          ? { outcomeUnknown: true }
          : {}),
        requestId,
        ...(details ? { details } : {}),
      },
    });
    return c.json(envelope, status as ContentfulStatusCode);
  });
}

function mutationOutcomeUnknown(error: unknown, method: string): boolean {
  if (method === "GET" || method === "HEAD" || method === "OPTIONS") return false;
  const cause = error instanceof HTTPException ? error.cause : error;
  return (
    cause instanceof BrowserControlTransportError || cause instanceof BrowserControlProtocolError
  );
}

function retryableHttpStatus(status: number): boolean {
  return status === 408 || status === 425 || status === 429 || status >= 500;
}

function publicErrorMessage(error: unknown, status: number): string {
  if (error instanceof ConnectAttemptConflictError)
    return "Connection setup changed or is still in progress. Reload its current status before retrying.";
  if (error instanceof ConnectAttemptNotFoundError) return "Connection setup not found.";
  if (status === 502 || status === 503 || status === 504) {
    return "The workspace is temporarily unavailable — retry.";
  }
  if (status >= 500) {
    return "The workspace could not complete the request.";
  }
  if (error instanceof HTTPException) {
    return boundedPublicMessage(error.message) ?? "Request failed.";
  }
  if (error instanceof McpPayloadTooLargeError) {
    return "Request payload is too large.";
  }
  return "Request failed.";
}

function boundedPublicMessage(value: string): string | null {
  const normalized = value.replace(/[\u0000-\u001f\u007f]+/g, " ").trim();
  if (!normalized) return null;
  const bytes = new TextEncoder().encode(normalized);
  if (bytes.byteLength <= API_PUBLIC_ERROR_MESSAGE_MAX_BYTES) return normalized;
  return new TextDecoder().decode(bytes.slice(0, API_PUBLIC_ERROR_MESSAGE_MAX_BYTES)).trim();
}
