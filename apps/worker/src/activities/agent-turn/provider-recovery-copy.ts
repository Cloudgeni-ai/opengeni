/**
 * Person-facing copy for finite same-turn provider recovery. Presentation only:
 * retry authority, pacing and the recovery budget stay in `errors.ts`.
 *
 * `@opengeni/react` (`lib/provider-recovery.ts`) composes the same sentences
 * from the structured event fields, so live retry status and historical
 * failures read identically in every surface. Keep the two in step.
 */

/** Closed provider condition recorded on model-provider recovery payloads. */
export type ProviderCondition =
  | "overloaded"
  | "unavailable"
  | "unresponsive"
  | "rate_limited"
  /** OpenAI stopped its own answer part-way ("Request blocked."). Retried like any outage. */
  | "blocked";

/** Kept in step with `lib.providerRecovery.openAiBlockedEveryTry` in `@opengeni/react`. */
const OPENAI_BLOCKED_EVERY_TRY =
  "OpenAI blocked this answer and every new try. It doesn't say why, and it can be a mistake. Send a message to try again, or switch to another model.";

/** Failure codes whose transient condition belongs to the turn's model route. */
export const MODEL_PROVIDER_RECOVERY_CODES: ReadonlySet<string> = new Set([
  "provider_unavailable",
  "provider_rate_limited",
  "provider_unknown_finish_reason",
  "post_compaction_continuation_empty",
]);

export type ProviderRecoveryCopyInput = {
  code?: string | null | undefined;
  providerCondition?: ProviderCondition | null | undefined;
  modelLabel?: string | null | undefined;
  providerLabel?: string | null | undefined;
};

function label(value: string | null | undefined): string | null {
  const trimmed = typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
  return trimmed ? trimmed.slice(0, 120) : null;
}

/** One present-tense clause naming what is unavailable, without a trailing period. */
export function providerRecoverySubject(input: ProviderRecoveryCopyInput): string {
  const model = label(input.modelLabel) ?? "The model";
  const provider = label(input.providerLabel);
  const at = provider ? ` at the provider (${provider})` : " at the provider";
  switch (input.code) {
    case "provider_rate_limited":
      return `${model} is rate limited${at}`;
    case "provider_unavailable":
      return input.providerCondition === "overloaded"
        ? `${model} is overloaded${at}`
        : input.providerCondition === "unresponsive"
          ? `${model} stopped responding${at}`
          : `${model} is temporarily unavailable${at}`;
    case "provider_unknown_finish_reason":
      return `${model} ended its response unexpectedly`;
    case "post_compaction_continuation_empty":
      return `${model} stopped right after compacting the conversation`;
    case "upstream_connectivity_unavailable":
      return "An upstream service can't be reached";
    case "mcp_transport_timeout":
      return "A required MCP server isn't responding";
    case "mcp_transport_unavailable":
      return "A required MCP server is unreachable";
    case "sandbox_command_start_unavailable":
      return "The sandbox isn't ready yet";
    case "sandbox_machine_restarting":
      return "The workspace machine couldn't start programs, so it was restarted";
    case "sandbox_capacity_unavailable":
      return "No sandbox capacity is available right now";
    case "sandbox_service_unavailable":
      return "The sandbox service is temporarily unavailable";
    case "retained_attachment_unavailable":
      return "A file from earlier in this conversation can't be read from storage";
    case "object_storage_unavailable":
      return "File storage can't be reached";
    case "turn_execution_policy_definition_mismatch":
      return "A configuration update is being applied";
    default:
      return "A service this turn depends on is temporarily unavailable";
  }
}

/** Terminal copy once the finite automatic recovery budget is spent. */
export function providerRecoveryExhaustedMessage(
  input: ProviderRecoveryCopyInput & { providerRecoveryCount: number },
): string {
  if (input.code === "provider_unavailable" && input.providerCondition === "blocked") {
    return OPENAI_BLOCKED_EVERY_TRY;
  }
  const count = input.providerRecoveryCount;
  const retried = `Retried ${count} ${count === 1 ? "time" : "times"} without success.`;
  const remedy = MODEL_PROVIDER_RECOVERY_CODES.has(input.code ?? "")
    ? "Try again in a few minutes, or switch to another model."
    : "Try again in a few minutes.";
  return `${providerRecoverySubject(input)}. ${retried} ${remedy}`;
}
