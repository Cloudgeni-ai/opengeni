import { IntegrationInvocationError } from "@opengeni/capabilities";
import { type ToolAuthNeededPayload, isSecretReferenceError } from "@opengeni/contracts";
import {
  ConnectionApprovalPreflightError,
  isMcpAccountParameterChoiceError,
  isMcpRequestNotSentError,
  isMcpServerUnreachableError,
} from "@opengeni/runtime/workspace-tool-gateway";
import {
  ToolGatewayApprovalRequiredError,
  ToolGatewayBlockedError,
  ToolGatewayCatalogStaleError,
  ToolGatewayInputValidationError,
  ToolGatewayToolNotFoundError,
} from "@opengeni/tool-gateway";
import { HTTPException } from "hono/http-exception";
import { ApiHttpError } from "../http/api-error";

/**
 * A provider review that stopped because the account must first sign in again
 * or allow more access. `payload` is the connector's own typed auth-needed
 * report for that exact tool, raised while reading the review; nothing ran.
 */
export class ToolReviewAuthNeededError extends Error {
  constructor(readonly payload: ToolAuthNeededPayload) {
    super("tool review needs the account's sign-in or more access");
    this.name = "ToolReviewAuthNeededError";
  }
}

function catalogStaleHttpError(): ApiHttpError {
  return new ApiHttpError(409, {
    code: "conflict",
    message: "The workspace tool catalog changed; retry with the current catalog.",
    retryable: true,
    details: { code: "catalog_stale" },
  });
}

export function throwWorkspaceToolGatewayHttpError(error: unknown): never {
  if (error instanceof ToolGatewayCatalogStaleError) {
    throw catalogStaleHttpError();
  }
  if (error instanceof ToolGatewayToolNotFoundError) {
    throw new HTTPException(404, { message: error.code, cause: error });
  }
  if (error instanceof ToolGatewayInputValidationError) {
    // The same value-free summary the model sees: which properties are missing
    // or mistyped, never the submitted argument values.
    throw new ApiHttpError(422, {
      code: "validation_failed",
      message: error.message,
      retryable: false,
      details: {
        code: error.code,
        issues: error.issues,
        omittedIssueCount: error.omittedIssueCount,
      },
    });
  }
  if (error instanceof ToolGatewayApprovalRequiredError) {
    throw new HTTPException(409, { message: error.code, cause: error });
  }
  if (error instanceof ToolGatewayBlockedError) {
    // The message stays the bare code existing callers match on.
    throw new ApiHttpError(403, {
      code: "forbidden",
      message: error.code,
      retryable: false,
      outcomeUnknown: false,
      details: { code: "tool_blocked" },
    });
  }
  if (isMcpRequestNotSentError(error)) throw toolServerUnreachableError();
  if (isMcpAccountParameterChoiceError(error)) {
    // Nothing was sent; the message names the account's values to choose from.
    throw new ApiHttpError(422, {
      code: "validation_failed",
      message: error.message,
      retryable: false,
      outcomeUnknown: false,
      details: { code: "account_parameter_choice_required", parameter: error.parameter },
    });
  }
  if (error instanceof ConnectionApprovalPreflightError) {
    // Nothing reached the provider: the person's connection needs attention.
    throw new ApiHttpError(409, {
      code: "conflict",
      message: "Reconnect this account in Opengeni, then try again.",
      retryable: false,
      outcomeUnknown: false,
      details: { code: "tool_connection_needs_attention", reason: error.reason },
    });
  }
  if (isSecretReferenceError(error)) {
    // Nothing ran. The failures name references, never values.
    throw new ApiHttpError(422, {
      code: "validation_failed",
      message: error.message,
      retryable: false,
      details: {
        code: error.code,
        failures: error.failures.map((failure) => ({
          raw: failure.raw,
          code: failure.code,
          message: failure.message,
          ...(failure.candidates ? { candidates: failure.candidates } : {}),
        })),
      },
    });
  }
  if (error instanceof IntegrationInvocationError && error.outcome === "unknown") {
    throw new ApiHttpError(502, {
      code: "upstream_unavailable",
      message:
        "The integration call ended without a confirmed provider result. Inspect the external system before retrying.",
      retryable: false,
      outcomeUnknown: true,
      details: { code: "tool_outcome_unknown", providerCode: error.code },
    });
  }
  throw error;
}

/**
 * The tool's server could not be reached (connection refused, DNS failure, a
 * tunnel that is gone), and the call itself was never sent. Safe to retry.
 */
export function toolServerUnreachableError(cause?: unknown): ApiHttpError {
  return new ApiHttpError(503, {
    code: "upstream_unavailable",
    message: "The tool's server couldn't be reached. Nothing was sent; try again.",
    retryable: true,
    outcomeUnknown: false,
    details: { code: "tool_server_unreachable" },
    ...(cause === undefined ? {} : { cause }),
  });
}

/**
 * A failure while executing a prepared call. A request that provably never
 * left is retryable; any other typed transport failure may have reached the
 * provider, so its outcome is unknown. Everything else keeps the ordinary
 * gateway mapping.
 */
export function throwWorkspaceToolGatewayExecuteError(error: unknown): never {
  if (isMcpRequestNotSentError(error)) throw toolServerUnreachableError();
  if (!(error instanceof HTTPException) && isMcpServerUnreachableError(error))
    throw new ApiHttpError(502, {
      code: "upstream_unavailable",
      message: "The tool call ended without a confirmed result. Reconcile before retrying.",
      retryable: false,
      outcomeUnknown: true,
      details: { code: "tool_outcome_unknown" },
    });
  throwWorkspaceToolGatewayHttpError(error);
}
