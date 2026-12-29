import { CONNECTOR_OUTCOME_META_KEY } from "./constants";
import { objectRecord, optionalOutputString } from "./responses";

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
  const row = objectRecord(output);
  const outcome = objectRecord(row._meta)[CONNECTOR_OUTCOME_META_KEY];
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

export function providerError(
  status: number,
  payload: unknown,
  retryAfter: string | null = null,
): string {
  const row = objectRecord(payload);
  const message = optionalOutputString(row.message, 512);
  // A 422 says only "Validation Failed" and gives its reason per field.
  const details = (Array.isArray(row.errors) ? row.errors : [])
    .slice(0, 5)
    .map(validationDetail)
    .filter((detail) => detail && !message?.includes(detail));
  return [
    `GitHub request failed (${status})`,
    ...(message ? [`: ${message}`] : []),
    ...(details.length > 0 ? [` (${details.join("; ")})`] : []),
    ...(retryAfter && /^\d{1,6}$/u.test(retryAfter) ? [`; retry after ${retryAfter}s`] : []),
  ].join("");
}

function validationDetail(value: unknown): string {
  if (typeof value === "string") return value.slice(0, 256);
  const row = objectRecord(value);
  return (
    optionalOutputString(row.message, 256) ??
    [row.field, row.code]
      .filter((part): part is string => typeof part === "string")
      .join(" ")
      .slice(0, 256)
  );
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
