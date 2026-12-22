import { readResponseTextBounded } from "@opengeni/network";
import { githubErrorMessageMaxLength, githubErrorResponseMaxBytes } from "./limits";

export class GitHubAppConfigurationError extends Error {
  constructor(readonly missing: string[]) {
    super("GitHub App is not configured");
  }
}

export class GitHubAppApiError extends Error {
  override name = "GitHubAppApiError";

  constructor(
    message: string,
    readonly status: number | null = null,
  ) {
    super(message);
  }
}

export type GitHubPublicRepositoryVerificationErrorCode =
  | "invalid_input"
  | "unavailable"
  | "provider_unavailable";

export class GitHubPublicRepositoryVerificationError extends Error {
  constructor(
    readonly code: GitHubPublicRepositoryVerificationErrorCode,
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = "GitHubPublicRepositoryVerificationError";
  }
}

export type GitHubInstallationAuthorityFailure =
  | "authority_denied"
  | "authority_unavailable"
  | "installation_missing"
  | "installation_suspended"
  | "repository_access_empty";

export class GitHubInstallationAuthorityError extends GitHubAppApiError {
  constructor(
    readonly reason: GitHubInstallationAuthorityFailure,
    message: string,
    status: number | null = null,
  ) {
    super(message, status);
  }
}

export async function githubErrorMessage(response: Response): Promise<string> {
  let text: string;
  try {
    text = await readResponseTextBounded(
      response,
      githubErrorResponseMaxBytes,
      "GitHub error response",
    );
  } catch {
    return `GitHub API ${response.status}`;
  }
  try {
    const payload = JSON.parse(text) as unknown;
    if (payload && typeof payload === "object" && "message" in payload) {
      return `GitHub API ${response.status}: ${String(
        (payload as Record<string, unknown>).message,
      ).slice(0, githubErrorMessageMaxLength)}`;
    }
  } catch {
    // Fall through to the bounded text body.
  }
  return `GitHub API ${response.status}: ${text.slice(0, githubErrorMessageMaxLength)}`;
}
