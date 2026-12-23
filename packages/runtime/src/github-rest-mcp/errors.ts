import { CONNECTOR_OUTCOME_META_KEY } from "./constants";
import { optionalOutputString } from "./responses";
import { recordOrEmpty } from "@opengeni/contracts/values";

export class GitHubRestInputError extends Error {}

export class GitHubRestAuthorityError extends Error {}

/**
 * The repository was removed from the chat. Its tools refuse it and
 * `repositories_list` leaves it out instead of failing the whole listing.
 */
export class GitHubRestRepositoryDetachedError extends GitHubRestAuthorityError {}

export class GitHubRestProviderError extends Error {}

export class GitHubRestMutationNotExecutedError extends Error {
  readonly connectorActionOutcome = "not_executed" as const;
}

export class GitHubRestMutationOutcomeUnknownError extends Error {
  readonly connectorActionOutcome = "uncertain" as const;
}

export function githubRestConnectorActionOutcome(
  output: unknown,
): "not_executed" | "uncertain" | null {
  const row = recordOrEmpty(output);
  const outcome = recordOrEmpty(row._meta)[CONNECTOR_OUTCOME_META_KEY];
  if (outcome === "not_executed" || outcome === "uncertain") return outcome;
  return row.isError === true ? "not_executed" : null;
}

export function connectorErrorResult(
  error: GitHubRestMutationNotExecutedError | GitHubRestMutationOutcomeUnknownError,
  outcome: "not_executed" | "uncertain",
) {
  return {
    isError: true,
    content: [
      {
        type: "text",
        text: error.message.slice(0, 1_024),
        _meta: { [CONNECTOR_OUTCOME_META_KEY]: outcome },
      },
    ],
    _meta: { [CONNECTOR_OUTCOME_META_KEY]: outcome },
  };
}

export function providerError(status: number, payload: unknown): string {
  const message = optionalOutputString(recordOrEmpty(payload).message, 512);
  return message
    ? `GitHub request failed (${status}): ${message}`
    : `GitHub request failed (${status})`;
}

export function safeTransportMessage(error: unknown): string {
  return error instanceof Error && /^(AbortError|TimeoutError)$/u.test(error.name)
    ? "request timed out"
    : "provider transport unavailable";
}

export function safeErrorMessage(error: unknown): string {
  if (
    error instanceof GitHubRestInputError ||
    error instanceof GitHubRestAuthorityError ||
    error instanceof GitHubRestProviderError
  )
    return error.message.slice(0, 1_024);
  return "GitHub request failed";
}
