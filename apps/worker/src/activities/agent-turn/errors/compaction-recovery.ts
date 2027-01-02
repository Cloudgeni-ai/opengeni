import {
  classifyCodexEncryptedArtifactRejection,
  classifyCodexEntitlementRejection,
  classifyCodexUsageLimitError,
  isCodexTransportError,
} from "@opengeni/codex";
import { CompactionProviderResponseError } from "@opengeni/runtime";
import { findCodexCreditPolicyError } from "../codex-credit-policy";
import { causeChain } from "./causes";
import { classifyClaudeProviderError, isClaudeModelNotFound } from "./codex-credentials";
import { agentRunFailurePayload } from "./failure-payload";
import {
  classifyAntigravityProviderError,
  classifyCursorProviderError,
  isClaudeSubscriptionTransportError,
} from "./provider-errors";
import { sandboxRouteTransitionCode } from "./sandbox-failures";

export function shouldRecoverCompactionProviderFailure(error: unknown): boolean {
  // The active sandbox route moved (another home, workspace root or native
  // capability set) before the checkpoint request left: the transport's
  // pre-dispatch route check refused it, so no provider saw it. That is the
  // same route transition an ordinary request recovers from. Failure
  // settlement continues the same turn in a fresh attempt on the new route,
  // which checkpoints there. Checked before the wrapper type: the check may
  // also throw unwrapped.
  if (sandboxRouteTransitionCode(error) !== null) return true;
  // Subscription refusals on a portable checkpoint belong to the same
  // exact lease as ordinary responses; never turn them into a lost summary.
  if (
    classifyAntigravityProviderError(error) ||
    classifyCursorProviderError(error) ||
    causeChain(error).some((cause) => {
      const code = (cause as { code?: unknown }).code;
      return (
        code === "antigravity_credential_lease_lost" ||
        code === "antigravity_stream_interrupted" ||
        code === "cursor_credential_lease_lost" ||
        code === "cursor_stream_interrupted"
      );
    })
  )
    return true;
  if (!(error instanceof CompactionProviderResponseError)) return false;
  // The worker's own included-usage refusal (usage exhausted or unverifiable)
  // happens before dispatch, so the checkpoint request was never sent. It
  // settles exactly like the same refusal on an ordinary request: recorded
  // against the account, then the same turn re-places or waits for capacity.
  if (findCodexCreditPolicyError(error)) return true;
  if (isCodexTransportError(error) && classifyCodexUsageLimitError(error)) return true;
  // A Claude subscription refusal on the checkpoint
  // request recovers exactly like one on an ordinary request: failure
  // settlement rotates to another account or waits for capacity on the same
  // logical turn. Its wording or retry hint never makes it a terminal quota.
  const claudeRefusal = isClaudeSubscriptionTransportError(error)
    ? classifyClaudeProviderError(error)
    : null;
  if (
    claudeRefusal?.kind === "unauthorized" ||
    claudeRefusal?.kind === "rate_limited" ||
    claudeRefusal?.kind === "forbidden" ||
    isClaudeModelNotFound(error)
  )
    return true;
  // Codex may reject an opaque artifact it minted itself on the compaction
  // request exactly as it can on an ordinary request. Failure settlement
  // invalidates only the exact participating artifacts and recovers the same
  // logical turn; when nothing can be invalidated it fails closed there.
  if (classifyCodexEncryptedArtifactRejection(error)) return true;
  // A ChatGPT plan that no longer includes the model refuses the compaction
  // request exactly as it refuses an ordinary one (often with an empty 400).
  // Failure settlement re-checks the plan and, when it proves the loss,
  // excludes that account for the model and fails the same turn over; an
  // unexplained rejection still fails there with typed copy.
  if (classifyCodexEntitlementRejection(error)) return true;
  return agentRunFailurePayload(error).retryable === true;
}
