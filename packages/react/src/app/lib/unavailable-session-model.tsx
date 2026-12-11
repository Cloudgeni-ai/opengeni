import type { SessionEvent } from "@opengeni/sdk";

import { modelDisplayName } from "@opengeni/sdk/model-display";

// The unavailable-model resolution is shared with native hosts.
export {
  sessionModelMissingFromCatalog,
  unavailableModelReplacement,
  type UnavailableModelReplacement,
} from "../../model-policy";

/**
 * A readable name for a model the catalog no longer describes: the shared
 * display name, never the routing id (`openrouter/vendor/name:free` becomes
 * `Name`, `codex/gpt-6.1-sol` becomes `GPT-6.1 Sol`).
 */
export function unavailableModelName(modelId: string): string {
  return modelDisplayName(modelId);
}

/**
 * Failure codes for a ChatGPT/Codex plan that has run out of usage, and for a
 * subscription capacity wait that ended without capacity.
 */
const CODEX_USAGE_LIMIT_FAILURE_CODES: ReadonlySet<string> = new Set([
  "codex_usage_limit_reached",
  "codex_included_usage_exhausted",
  "subscription_capacity_unavailable",
]);

export function isCodexUsageLimitFailure(failureCode: string | null | undefined): boolean {
  return failureCode !== null && failureCode !== undefined
    ? CODEX_USAGE_LIMIT_FAILURE_CODES.has(failureCode)
    : false;
}

/** Turn lifecycle events after which an earlier usage-limit failure is no longer current. */
const TURN_PROGRESS_EVENTS: ReadonlySet<string> = new Set([
  "user.message",
  "turn.started",
  "turn.completed",
  "turn.cancelled",
  "turn.superseded",
]);

/**
 * The chat's latest turn ended on a usage limit (the chat itself stays idle
 * and takes new messages). Any later message or turn makes it stale.
 */
export function latestTurnFailedOnUsageLimit(events: readonly SessionEvent[]): boolean {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]!;
    if (event.type === "turn.failed") {
      const code = (event.payload as Record<string, unknown> | null)?.code;
      return isCodexUsageLimitFailure(typeof code === "string" ? code : null);
    }
    if (TURN_PROGRESS_EVENTS.has(event.type)) return false;
  }
  return false;
}
