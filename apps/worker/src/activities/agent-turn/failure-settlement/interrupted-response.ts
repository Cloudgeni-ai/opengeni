import { CodexStreamingTerminalError } from "@opengeni/codex";
import { AnthropicStreamInterruptedError } from "@opengeni/runtime";
import { XAI_STREAM_INTERRUPTED_CODE } from "@opengeni/xai-subscription";
import { agentRunFailurePayload } from "../errors/failure-payload";
import type { ProviderCondition } from "../provider-recovery-copy";
import type { CodexSubscriptionCoreTurn } from "../turn-context";
import {
  findErrorCodeInCauseChain,
  findInCauseChain,
  hasErrorCodeInCauseChain,
} from "./error-causes";

/**
 * Failure codes that mean the response stream broke (ended without its
 * terminal event, or went silent after it began) rather than a provider
 * answer. Most are terminal on their own; with this attempt's own settled
 * request as the only obstacle they are recovered. Each names which of the
 * two happened, so the retry status can say it.
 */
const INTERRUPTED_RESPONSE_CONDITIONS: ReadonlyMap<string, ProviderCondition> = new Map([
  ["invalid_sse_terminal", "incomplete"],
  ["codex_response_timeout", "unresponsive"],
  ["xai_response_stream_idle_timeout", "unresponsive"],
  ["xai_hosted_tool_continuation_stalled", "unresponsive"],
  [XAI_STREAM_INTERRUPTED_CODE, "incomplete"],
  ["antigravity_stream_interrupted", "incomplete"],
  // Claude's code covers both; a silent stream also carries how long it waited.
  ["anthropic_stream_interrupted", "incomplete"],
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
  const interrupted = (condition?: ProviderCondition) => ({
    error: `The ${options.displayName} response was interrupted before it finished`,
    code: "provider_unavailable",
    retryable: true,
    ...(condition ? { providerCondition: condition } : {}),
  });
  const streamCode = findErrorCodeInCauseChain(error, (code) =>
    INTERRUPTED_RESPONSE_CONDITIONS.has(code),
  );
  if (streamCode) {
    const silentClaude =
      findInCauseChain(error, AnthropicStreamInterruptedError)?.idleTimeoutMs !== undefined;
    return interrupted(
      silentClaude ? "unresponsive" : INTERRUPTED_RESPONSE_CONDITIONS.get(streamCode),
    );
  }
  // After an interrupted request the tracker refuses the SDK's own retry with
  // the native unknown-outcome error; the SDK retried, so the cause was
  // transient. What broke the first request is no longer known here.
  if (
    hasErrorCodeInCauseChain(error, (code) => code === "subscription_core_request_outcome_unknown")
  ) {
    return interrupted();
  }
  let failure: ReturnType<typeof agentRunFailurePayload>;
  try {
    failure = agentRunFailurePayload(error, { isCodexTurn: options.isCodexTurn });
  } catch {
    return null;
  }
  const failed = failure.code && INTERRUPTED_RESPONSE_CONDITIONS.get(failure.code);
  if (failed) return interrupted(failed);
  return failure.retryable === true ? failure : null;
}
