import type { AttemptToolResult as AttemptToolResultValue } from "@opengeni/contracts";
import {
  type InteractionControlFailure,
  OpenGeniApiError,
  interactionControlFailureFromError,
} from "@opengeni/sdk";

export type InteractionToolErrorResult = {
  isError: true;
  content: [{ type: "text"; text: string }];
  structuredContent: {
    error: {
      code: string;
      message: string;
      retryable: boolean;
      outcomeUnknown: boolean;
      requestId?: string;
      details?: {
        interactionLayer: "connected_machine";
        interactionSurface: "browser" | "computer";
        controlFailureCode: InteractionControlFailure["code"];
        controlRequestId?: string;
      };
      guidance: string;
    };
  };
};

/** Preserve the API's closed control-failure projection at the model seam.
 * Uncertain execution still throws from the tool executor; rendering its error
 * must not replace that uncertainty with a generic instruction to retry. */
export function interactionToolErrorOutput(error: unknown): InteractionToolErrorResult | null {
  try {
    if (!(error instanceof OpenGeniApiError)) return null;
    const failure = interactionControlFailureFromError(error);
    if (!failure && !error.outcomeUnknown) return null;
    const opaque = (value: unknown): string | undefined =>
      typeof value === "string" && value.length <= 128 && /^[A-Za-z0-9._:-]+$/u.test(value)
        ? value
        : undefined;
    const requestId = opaque(error.correlationId);
    const details = failure
      ? {
          interactionLayer: failure.layer,
          interactionSurface: failure.surface,
          controlFailureCode: failure.code,
          ...(failure.controlRequestId ? { controlRequestId: failure.controlRequestId } : {}),
        }
      : undefined;
    const projected = {
      code:
        typeof error.code === "string" && /^[A-Za-z0-9_]{1,64}$/u.test(error.code)
          ? error.code
          : "interaction_request_failed",
      message: boundedErrorMessage(error.message),
      retryable: error.retryable,
      outcomeUnknown: error.outcomeUnknown,
      ...(requestId ? { requestId } : {}),
      ...(details ? { details } : {}),
      guidance: error.outcomeUnknown
        ? "The request may have completed. Do not repeat actions automatically; inspect the existing session before continuing."
        : failure?.code === "agent_offline"
          ? `The machine this ${failure.surface} runs on is offline. Wait for it to reconnect, or, if the work does not need this machine, open a new ${failure.surface} on another online machine from sandboxes_list.`
          : error.retryable
            ? "Check the existing session before retrying. Keep its identity and do not recreate it to bypass the failure."
            : "Resolve the reported issue before calling again; this failure is not marked retryable.",
    };
    return {
      isError: true,
      content: [{ type: "text", text: JSON.stringify({ error: projected }) }],
      structuredContent: { error: projected },
    };
  } catch {
    return null;
  }
}

export function interactionErrorResult(
  code: string,
  message: string,
  retryable = false,
  requestId?: string,
): AttemptToolResultValue {
  const error = { code, message, retryable, ...(requestId ? { requestId } : {}) };
  return {
    isError: true,
    content: [{ type: "text" as const, text: JSON.stringify({ error }) }],
    structuredContent: { error },
  };
}

/** The API refused a Browser or Computer action before dispatch because a
 * `{{secret:…}}` reference failed. Render it exactly like the in-process
 * adapters (`SecretReferenceError.toModelOutput()`), including the ready-made
 * ask card for missing secrets. The body never contains values. */
export function secretReferenceToolResult(error: unknown): AttemptToolResultValue | null {
  if (!(error instanceof OpenGeniApiError) || error.status !== 422 || !error.body) return null;
  try {
    const parsed = JSON.parse(error.body) as {
      error?: { details?: { reason?: unknown; secretReference?: unknown } };
    };
    const details = parsed.error?.details;
    const output = details?.secretReference;
    if (
      details?.reason !== "secret_reference_error" ||
      typeof output !== "object" ||
      output === null ||
      Array.isArray(output)
    ) {
      return null;
    }
    return {
      isError: true,
      content: [{ type: "text" as const, text: JSON.stringify(output) }],
      structuredContent: output as NonNullable<AttemptToolResultValue["structuredContent"]>,
    };
  } catch {
    return null;
  }
}

/** The API's own explanation of a failed request, without the status and
 * reference the SDK adds around it. */
export function apiErrorReason(error: OpenGeniApiError): string {
  try {
    const message: unknown = (JSON.parse(error.body) as { error?: { message?: unknown } }).error
      ?.message;
    if (typeof message === "string" && message.trim()) return boundedErrorMessage(message.trim());
  } catch {
    // Not the API's JSON error body.
  }
  return boundedErrorMessage(error.message);
}

export function boundedErrorMessage(message: string): string {
  return message.length <= 1_024 ? message : `${message.slice(0, 1_021)}...`;
}
