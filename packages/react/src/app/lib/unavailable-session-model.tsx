import type { SessionEvent } from "@opengeni/sdk";

import { modelDisplayName } from "@opengeni/sdk/model-display";

import { waitEventProvider } from "./usage-limit-wait";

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

/**
 * Whether a turn's recorded failure is a Codex usage limit.
 * `subscription_capacity_unavailable` names no provider, so the turn's own
 * account events decide; without any, the caller's Codex model stands.
 */
export function turnFailedOnCodexUsage(
  failure: { code: string | null | undefined; turnId: string | null | undefined },
  events: readonly SessionEvent[],
): boolean {
  if (!isCodexUsageLimitFailure(failure.code)) return false;
  if (failure.code !== "subscription_capacity_unavailable" || !failure.turnId) return true;
  let latest: SessionEvent | null = null;
  for (const event of events) {
    if (event.turnId !== failure.turnId || !TURN_PROVIDER_EVENTS.has(event.type)) continue;
    if (!latest || event.sequence > latest.sequence) latest = event;
  }
  if (!latest) return true;
  return latest.type === "subscription.account.selected"
    ? (latest.payload as Record<string, unknown> | null)?.provider === "codex"
    : waitEventProvider(latest) === "codex";
}

/** Events that name the provider a turn ran on or waited for. */
const TURN_PROVIDER_EVENTS: ReadonlySet<string> = new Set([
  "codex.capacity.waiting",
  "turn.capacity_waiting",
  "subscription.account.selected",
]);

/** Turn lifecycle events after which an earlier usage-limit failure is no longer current. */
const TURN_PROGRESS_EVENTS: ReadonlySet<string> = new Set([
  "user.message",
  "turn.started",
  "turn.completed",
  "turn.cancelled",
  "turn.superseded",
]);

/**
 * The chat's latest turn ended on a Codex usage limit (the chat itself stays idle
 * and takes new messages). Any later message or turn makes it stale.
 */
export function latestTurnFailedOnUsageLimit(events: readonly SessionEvent[]): boolean {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]!;
    if (event.type === "turn.failed") {
      const code = (event.payload as Record<string, unknown> | null)?.code;
      return turnFailedOnCodexUsage(
        { code: typeof code === "string" ? code : null, turnId: event.turnId },
        events,
      );
    }
    if (TURN_PROGRESS_EVENTS.has(event.type)) return false;
  }
  return false;
}
