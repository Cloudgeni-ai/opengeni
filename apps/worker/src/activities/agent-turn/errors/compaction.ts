import { CODEX_RESPONSE_TIMEOUT_ERROR_TYPE } from "@opengeni/codex";
import type { ProviderAccountRefusal } from "@opengeni/observability";
import {
  type CompactionProviderRejection,
  CompactionProviderResponseError,
  EmptyCompactionSummaryError,
  INCOMPLETE_CHAT_COMPLETION_CODE,
  type ProviderQuotaScope,
  compactionProviderRejection,
  describeCompactionProviderRejection,
  providerQuotaExhaustedMessage,
} from "@opengeni/runtime";
import { POST_COMPACTION_CONTINUATION_EMPTY_CODE } from "./failure-codes";
import {
  chatModelProviderAccountRefusal,
  classifyProviderQuotaExhaustionError,
} from "./provider-errors";
import { sandboxLifecycleTransitionDiagnostic } from "./sandbox-failures";

export class PostCompactionContinuationEmptyError extends Error {
  readonly code = POST_COMPACTION_CONTINUATION_EMPTY_CODE;

  constructor() {
    super("Post-compaction continuation stream ended before a terminal model response");
    this.name = "PostCompactionContinuationEmptyError";
  }
}

export function modelPreparationFailureEventPayload(error: unknown, durationMs: number) {
  const transition = sandboxLifecycleTransitionDiagnostic(error);
  return {
    phase: "model_preparation",
    durationMs: Math.max(0, Math.round(durationMs)),
    expectedTransition: transition !== null,
    ...(transition
      ? {
          failureCategory: "drain_capture_wait",
          failureStage: "lifecycle_wait",
          failureCode: transition.reason,
          retryable: true,
        }
      : {}),
  };
}

/**
 * Review captures and protective snapshots are cache/persistence housekeeping,
 * never part of cancellation correctness. A control-fenced or Temporal-cancelled
 * attempt must release its physical activity promptly so Steer/Pause can advance.
 */
export function compactionFailureReason(reason: string): string {
  return reason.startsWith("compaction summarization failed:")
    ? reason
    : `compaction summarization failed: ${reason}`;
}

/**
 * Guidance appended to a definitive provider rejection. Repeating the exact
 * request cannot succeed, so the generic "send another message to retry"
 * advice is wrong here: a new prompt re-sends the same rejected history.
 */
export const COMPACTION_PROVIDER_REJECTION_GUIDANCE =
  "The provider refused this exact request, so repeating it fails the same way until the conversation changes. If a new message fails again, start a new session.";

/**
 * The provider's own error message for a failed compaction request, bounded
 * at capture. It is recorded only in the structured `providerMessage` field
 * of the session's own events (readable by the same people as the
 * conversation), never in the free-text `error`, which is also copied into
 * workspace activity for automations, and never logged.
 */
export function compactionFailureProviderMessage(error: unknown): string | null {
  return error instanceof CompactionProviderResponseError ? error.providerMessage : null;
}

export function compactionFailureReasonFromError(error: unknown): string {
  const rejection = compactionProviderRejection(error);
  if (rejection) {
    return compactionFailureReason(
      `the model provider rejected the compaction request (${describeCompactionProviderRejection(rejection)}). Active history was preserved. ${COMPACTION_PROVIDER_REJECTION_GUIDANCE}`,
    );
  }
  // An exhausted provider quota is not retried (see agentRunFailurePayload),
  // so name the refusal plainly instead of the raw diagnostic envelope.
  const quota = classifyProviderQuotaExhaustionError(error);
  if (quota) {
    return compactionFailureReason(
      `${providerQuotaExhaustedMessage(quota.scope)} Active history was preserved.`,
    );
  }
  if (
    error instanceof CompactionProviderResponseError ||
    error instanceof EmptyCompactionSummaryError
  ) {
    return compactionFailureReason(error.message);
  }
  const errorName = error instanceof Error && error.name ? error.name : "unknown error";
  return compactionFailureReason(`unexpected ${errorName}`);
}

/**
 * Exact `turn.failed` payload for a terminal compaction failure. A definitive
 * provider rejection additionally carries its closed identifier record so the
 * timeline, API consumers, and operators can name the rejected field without
 * parsing the message.
 */
export function compactionFailureTurnEventPayload(
  error: unknown,
  overrides: { error?: string } = {},
): {
  error: string;
  code: "context_compaction_failed";
  retryable: false;
  recovery: "user_message";
  compacted: false;
  providerRejection?: CompactionProviderRejection;
  providerMessage?: string;
  quotaScope?: ProviderQuotaScope;
  providerAccountRefusal?: ProviderAccountRefusal;
} {
  const rejection = compactionProviderRejection(error);
  // The same closed marker as a `provider_quota_exhausted` turn failure, so
  // clients can name the exhausted limit and offer another model here too.
  const quota = rejection ? null : classifyProviderQuotaExhaustionError(error);
  const accountRefusal = rejection ? null : chatModelProviderAccountRefusal(error);
  const providerMessage = compactionFailureProviderMessage(error);
  return {
    error: overrides.error ?? compactionFailureReasonFromError(error),
    code: "context_compaction_failed",
    retryable: false,
    recovery: "user_message",
    compacted: false,
    ...(rejection ? { providerRejection: rejection } : {}),
    ...(providerMessage ? { providerMessage } : {}),
    ...(quota ? { quotaScope: quota.scope } : {}),
    ...(accountRefusal ? { providerAccountRefusal: accountRefusal } : {}),
  };
}

export function isCompactionSummaryFailure(error: unknown): boolean {
  return (
    error instanceof CompactionProviderResponseError || error instanceof EmptyCompactionSummaryError
  );
}

/** Transport failures that are terminal on ordinary requests only because replay could repeat effects. */
export const REPLAY_SAFE_CHECKPOINT_TRANSPORT_CODES: ReadonlySet<string> = new Set([
  "invalid_sse_terminal",
  "anthropic_stream_interrupted",
  "xai_response_stream_idle_timeout",
  "xai_stream_interrupted",
  INCOMPLETE_CHAT_COMPLETION_CODE,
  CODEX_RESPONSE_TIMEOUT_ERROR_TYPE,
]);

/**
 * A checkpoint failure whose diagnostics carry nothing but an error name: no
 * HTTP status, response, request id, provider code, type, field, stream event
 * or rejection reason. The provider never answered.
 */
export function isUnansweredCompactionProviderFailure(
  error: unknown,
): error is CompactionProviderResponseError {
  if (!(error instanceof CompactionProviderResponseError)) return false;
  return Object.entries(error.diagnostics).every(
    ([key, value]) => key === "errorName" || value === null || value === undefined,
  );
}
