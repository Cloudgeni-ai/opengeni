import type * as z4 from "zod/v4";
import { type AccessGrant, CreateSessionRequest, GoalSpec } from "@opengeni/contracts";
import {
  allowanceExhaustedMessage,
  parseAllowanceExhaustedRefusal,
} from "@opengeni/contracts/allowance-refusal";
import {
  type ApiRouteDeps,
  MissingPermissionRefusal,
  SessionAuthorizationDeniedError,
  SessionAuthorizationUnavailableError,
  SessionSpawnDeniedError,
  sessionSpawnDenialEnvelope,
} from "@opengeni/core";
import { SessionCreateConnectionSelectionUnavailableError } from "@opengeni/db";
import { HTTPException } from "hono/http-exception";
import { readOnlySessionRefusal } from "../routes/session-history-imports";
import { exactAgentAttemptClaims } from "../sandbox/agent-fleet-context";
import { orchestrationFailureDiagnostic } from "./orchestration-failure-diagnostic";
import { isToolRefusal, markToolRefusal } from "./tool-refusal";

const ORCHESTRATION_FAILURE_CODE_MAX_LENGTH = 128;

const ORCHESTRATION_FAILURE_MESSAGE_MAX_UTF8_BYTES = 1_024;

type OrchestrationToolName = "session_create" | "session_queue_message" | "session_steer";

function boundedOrchestrationFailureMessage(value: string): string {
  const normalized = value.replace(/[\u0000-\u001f\u007f]+/g, " ").trim();
  if (!normalized) return "The workspace could not complete the request.";
  const encoded = new TextEncoder().encode(normalized);
  if (encoded.byteLength <= ORCHESTRATION_FAILURE_MESSAGE_MAX_UTF8_BYTES) return normalized;
  let end = ORCHESTRATION_FAILURE_MESSAGE_MAX_UTF8_BYTES;
  while (end > 0 && (encoded[end]! & 0xc0) === 0x80) end -= 1;
  return new TextDecoder().decode(encoded.slice(0, end)).trim();
}

function orchestrationFailureCode(tool: OrchestrationToolName, error: HTTPException): string {
  const suffix =
    error.status === 401
      ? "unauthenticated"
      : error.status === 403
        ? "forbidden"
        : error.status === 404
          ? "not_found"
          : error.status === 409
            ? "conflict"
            : error.status === 429
              ? "limit_exceeded"
              : error.status >= 500
                ? "unavailable"
                : "rejected";
  return `${tool}_${suffix}`.slice(0, ORCHESTRATION_FAILURE_CODE_MAX_LENGTH);
}

export function agentDelegationFailureResult(code: string, message: string) {
  const envelope = { error: { code, message: boundedOrchestrationFailureMessage(message) } };
  return markToolRefusal({
    content: [{ type: "text" as const, text: JSON.stringify(envelope, null, 2) }],
    structuredContent: envelope,
    isError: true as const,
  });
}

export function sessionCreateValidationFailureResult(error: z4.ZodError) {
  // Only call with issues from the raw request preflight, never downstream errors.
  // Paths may contain caller-controlled record keys, and custom issue messages
  // may contain values. Only publish canonical field names and fixed type labels.
  const details = error.issues.slice(0, 5).map((issue) => {
    const [field, goalField] = issue.path;
    let path =
      typeof field === "string" && Object.hasOwn(CreateSessionRequest.out.shape, field)
        ? field
        : "request";
    if (
      field === "goal" &&
      typeof goalField === "string" &&
      Object.hasOwn(GoalSpec.shape, goalField)
    ) {
      path += `.${goalField}`;
    }
    const expected =
      issue.code === "invalid_type" &&
      ["string", "number", "boolean", "object", "array", "int"].includes(issue.expected)
        ? `expected ${issue.expected === "int" ? "integer" : issue.expected}`
        : "failed schema validation";
    return `${path} ${expected}`;
  });
  const envelope = {
    error: {
      code: "session_create_invalid_request",
      message: boundedOrchestrationFailureMessage(
        `Invalid session create request: ${details.join("; ") || "request failed schema validation"}${error.issues.length > 5 ? "; additional fields failed validation" : ""}.`,
      ),
    },
  };
  return markToolRefusal({
    content: [{ type: "text" as const, text: JSON.stringify(envelope, null, 2) }],
    structuredContent: envelope,
    isError: true as const,
  });
}

export function orchestrationFailureEnvelope(
  tool: OrchestrationToolName,
  error: unknown,
  // How a chat in another workspace is reached; added to a not-found-or-denied
  // answer without saying whether the chat exists anywhere.
  denialHint?: string,
) {
  if (
    tool === "session_create" &&
    error instanceof SessionCreateConnectionSelectionUnavailableError
  ) {
    return {
      error: {
        code: "session_create_connection_selection_unavailable",
        message: error.message,
        retryable: false,
      },
    };
  }
  // An archived or imported session is read-only: say so, so the calling agent
  // starts a new session instead of retrying.
  const readOnly = readOnlySessionRefusal(error);
  if (readOnly) {
    return {
      error: {
        code: `${tool}_session_read_only`,
        message: readOnly.message,
        reason: readOnly.code,
        retryable: false,
      },
    };
  }
  const allowance =
    (error instanceof HTTPException ? parseAllowanceExhaustedRefusal(error.cause) : null) ??
    parseAllowanceExhaustedRefusal(error);
  if (allowance) {
    return {
      error: { ...allowance, message: allowanceExhaustedMessage(allowance), retryable: false },
    };
  }
  if (error instanceof SessionSpawnDeniedError) {
    const denial = sessionSpawnDenialEnvelope(error);
    return {
      error: {
        ...denial.error,
        message: boundedOrchestrationFailureMessage(denial.error.message),
      },
    };
  }
  if (error instanceof HTTPException) {
    return {
      error: {
        code: orchestrationFailureCode(tool, error),
        message:
          error.status >= 500
            ? "The workspace is temporarily unavailable — retry."
            : boundedOrchestrationFailureMessage(error.message),
        // The plain sentence doesn't name the permission; keep it machine-readable.
        ...(error instanceof MissingPermissionRefusal ? { permission: error.permission } : {}),
      },
    };
  }
  if (error instanceof SessionAuthorizationDeniedError) {
    return {
      error: {
        code: `${tool}_not_found_or_denied`,
        message:
          denialHint && (error.reason === "not_found" || error.reason === "forbidden")
            ? `Session not found or access denied. ${denialHint}`
            : "Session not found or access denied.",
      },
    };
  }
  if (error instanceof SessionAuthorizationUnavailableError) {
    return {
      error: {
        code: `${tool}_authorization_unavailable`,
        message: "Session authorization is temporarily unavailable — retry.",
      },
    };
  }
  const typedCode =
    error && typeof error === "object" && "code" in error
      ? (error as { code?: unknown }).code
      : null;
  const knownFailure =
    typedCode === "CALLER_STALE"
      ? ["caller_stale", "The calling session no longer owns this attempt."]
      : typedCode === "CALLER_INTERRUPTED"
        ? ["caller_interrupted", "The calling session was interrupted before delivery."]
        : typedCode === "TARGET_NOT_VERTICAL"
          ? ["target_not_vertical", "The calling agent cannot act on that session."]
          : typedCode === "PERSONAL_MACHINE_OWNER_REQUIRED"
            ? [
                "personal_machine_owner_required",
                "That session runs on another person's personal machine, so only its owner can steer it. Nothing was applied.",
              ]
            : typedCode === "CONTROL_CHANGED"
              ? ["conflict", "The target session control state changed; refresh and retry."]
              : typedCode === "IDEMPOTENCY_KEY_REUSED"
                ? ["idempotency_key_reused", "The idempotency key was reused with different input."]
                : typedCode === "WORKSPACE_CONTROL_BUSY"
                  ? [
                      "workspace_busy",
                      "The workspace is busy applying other session commands; nothing was applied. Retry the same call shortly.",
                    ]
                  : null;
  if (knownFailure) {
    return {
      error: {
        code: `${tool}_${knownFailure[0]}`,
        message: knownFailure[1],
      },
    };
  }
  return {
    error: {
      code: `${tool}_failed`,
      message: "The workspace could not complete the request.",
    },
  };
}

export function orchestrationFailureResult(
  tool: OrchestrationToolName,
  error: unknown,
  deps: ApiRouteDeps,
  grant: AccessGrant,
  denialHint?: string,
) {
  const envelope = orchestrationFailureEnvelope(tool, error, denialHint);
  let result: Record<string, unknown> = envelope;
  if (envelope.error.code === `${tool}_failed` || envelope.error.code === `${tool}_unavailable`) {
    try {
      result = {
        error: {
          ...envelope.error,
          ...orchestrationFailureDiagnostic(deps, tool, error, exactAgentAttemptClaims(grant)),
        },
      };
    } catch {
      // Diagnostic construction must never replace the original tool outcome.
    }
  }
  const failure = {
    content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }],
    structuredContent: result,
    isError: true as const,
  };
  return isToolRefusal(error) ? markToolRefusal(failure) : failure;
}
