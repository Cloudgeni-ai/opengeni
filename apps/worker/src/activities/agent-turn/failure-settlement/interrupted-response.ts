import { CodexStreamingTerminalError } from "@opengeni/codex";
import { XAI_STREAM_INTERRUPTED_CODE } from "@opengeni/xai-subscription";
import { agentRunFailurePayload } from "../errors/failure-payload";
import type { CodexSubscriptionCoreTurn } from "../turn-context";
import { findInCauseChain, hasErrorCodeInCauseChain } from "./error-causes";

/**
 * Failure codes that mean the response stream broke (ended without its
 * terminal event, or went silent after it began) rather than a provider
 * answer. Most are terminal on their own; with this attempt's own settled
 * request as the only obstacle they are recovered.
 */
const INTERRUPTED_RESPONSE_CODES = new Set([
  "invalid_sse_terminal",
  "codex_response_timeout",
  "xai_response_stream_idle_timeout",
  "xai_hosted_tool_continuation_stalled",
  XAI_STREAM_INTERRUPTED_CODE,
  "antigravity_stream_interrupted",
  "cursor_stream_interrupted",
  "anthropic_stream_interrupted",
]);

/**
 * Classify a core subscription failure whose
 * only replay obstacle is this attempt's own interrupted request. Returns the
 * retryable failure the bounded provider recovery should use, or null when
 * the unknown outcome must stay terminal.
 */
export function ownInterruptedCoreRequestRecovery(
  error: unknown,
  core: Pick<CodexSubscriptionCoreTurn, "requests">,
  options: { displayName: string; isCodexTurn: boolean },
): ReturnType<typeof agentRunFailurePayload> | null {
  const lane = core.requests;
  if (!lane?.hasUnknownOutcome()) return null;
  if (lane.admissionRefused()) return null;
  if (!lane.unknownIsOwnAndSettled()) return null;
  // A complete provider terminal that is incomplete (for example the output
  // token limit) would end the same way again.
  if (findInCauseChain(error, CodexStreamingTerminalError)?.code === "response_incomplete") {
    return null;
  }
  const interrupted = {
    error: `The ${options.displayName} response was interrupted before it finished`,
    code: "provider_unavailable",
    retryable: true,
  };
  // After an interrupted request the tracker refuses the SDK's own retry with
  // the native unknown-outcome error; the SDK retried, so the cause was
  // transient.
  if (
    hasErrorCodeInCauseChain(
      error,
      (code) =>
        code === "subscription_core_request_outcome_unknown" ||
        INTERRUPTED_RESPONSE_CODES.has(code),
    )
  ) {
    return interrupted;
  }
  let failure: ReturnType<typeof agentRunFailurePayload>;
  try {
    failure = agentRunFailurePayload(error, { isCodexTurn: options.isCodexTurn });
  } catch {
    return null;
  }
  if (failure.code && INTERRUPTED_RESPONSE_CODES.has(failure.code)) return interrupted;
  return failure.retryable === true ? failure : null;
}
