import {
  type CanonicalGitHubRepository,
  parseCanonicalGitHubRepositoryUrl,
} from "@opengeni/contracts/github-repository";
import type { VerifyPublicGitHubRepositoryRefResponse } from "@opengeni/contracts/github-repository-contracts";
import { readResponseTextBounded } from "@opengeni/network";
import { GitHubPublicRepositoryVerificationError } from "./errors";
import { githubHeaders } from "./http";
import {
  githubApiBase,
  githubPublicRepositoryVerificationResponseMaxBytes,
  githubPublicRepositoryVerificationTimeoutMs,
} from "./limits";

/**
 * Verify one exact anonymous github.com repository and ref. The provider URL
 * is derived only from strict canonical coordinates, follows no redirects,
 * sends no credentials, and bounds both request time and response bytes.
 */
export async function verifyPublicGitHubRepositoryRef(
  input: { repository: CanonicalGitHubRepository; ref: string },
  fetchImpl: typeof fetch = fetch,
): Promise<VerifyPublicGitHubRepositoryRefResponse> {
  const ref = input.ref.trim();
  if (!ref || ref.length > 1024 || /[\u0000-\u001f\u007f]/u.test(ref)) {
    throw new GitHubPublicRepositoryVerificationError(
      "invalid_input",
      "Enter a branch, tag, or commit SHA.",
    );
  }
  const repositoryUrl = new URL(
    `${githubApiBase}/repos/${encodeURIComponent(input.repository.owner)}/${encodeURIComponent(input.repository.name)}`,
  );
  const repositoryPayload = await anonymousGitHubJson(
    fetchImpl,
    repositoryUrl,
    "GitHub repository",
  );
  if (
    !repositoryPayload ||
    typeof repositoryPayload !== "object" ||
    Array.isArray(repositoryPayload)
  ) {
    throw new GitHubPublicRepositoryVerificationError(
      "provider_unavailable",
      "GitHub returned an invalid repository response.",
    );
  }
  const repository = repositoryPayload as Record<string, unknown>;
  const fullName = typeof repository.full_name === "string" ? repository.full_name : "";
  const defaultBranch =
    typeof repository.default_branch === "string" ? repository.default_branch : "";
  const privateRepository = repository.private;
  if (
    !Number.isSafeInteger(repository.id) ||
    Number(repository.id) <= 0 ||
    privateRepository !== false ||
    !fullName ||
    fullName.toLowerCase() !== input.repository.fullName.toLowerCase() ||
    !defaultBranch ||
    defaultBranch.length > 1024
  ) {
    throw new GitHubPublicRepositoryVerificationError(
      "unavailable",
      "That GitHub repository is private or unavailable.",
    );
  }
  let canonical: CanonicalGitHubRepository;
  try {
    canonical = parseCanonicalGitHubRepositoryUrl(`https://github.com/${fullName}`);
  } catch {
    throw new GitHubPublicRepositoryVerificationError(
      "provider_unavailable",
      "GitHub returned an invalid repository identity.",
    );
  }
  const commitUrl = new URL(
    `${githubApiBase}/repos/${encodeURIComponent(canonical.owner)}/${encodeURIComponent(canonical.name)}/commits/${encodeURIComponent(ref)}`,
  );
  const commitPayload = await anonymousGitHubJson(fetchImpl, commitUrl, "GitHub repository ref");
  const commitSha =
    commitPayload && typeof commitPayload === "object" && !Array.isArray(commitPayload)
      ? (commitPayload as Record<string, unknown>).sha
      : null;
  if (typeof commitSha !== "string" || !/^[0-9a-f]{40}$/u.test(commitSha)) {
    throw new GitHubPublicRepositoryVerificationError(
      "unavailable",
      "That branch, tag, or commit SHA is not available on the public repository.",
    );
  }
  return {
    ...canonical,
    defaultBranch,
    ref,
    commitSha,
  };
}

async function anonymousGitHubJson(
  fetchImpl: typeof fetch,
  url: URL,
  label: string,
): Promise<unknown> {
  let response: Response;
  try {
    response = await fetchImpl(url, {
      headers: githubHeaders(),
      redirect: "manual",
      signal: AbortSignal.timeout(githubPublicRepositoryVerificationTimeoutMs),
    });
  } catch {
    throw new GitHubPublicRepositoryVerificationError(
      "provider_unavailable",
      `${label} verification is temporarily unavailable.`,
    );
  }
  if (response.status === 404) {
    throw new GitHubPublicRepositoryVerificationError(
      "unavailable",
      label === "GitHub repository"
        ? "That GitHub repository is private or unavailable."
        : "That branch, tag, or commit SHA is not available on the public repository.",
      response.status,
    );
  }
  if (!response.ok) {
    throw new GitHubPublicRepositoryVerificationError(
      "provider_unavailable",
      response.status === 429
        ? "GitHub is temporarily rate limited. Try again shortly."
        : `${label} verification is temporarily unavailable.`,
      response.status,
    );
  }
  try {
    return JSON.parse(
      await readResponseTextBounded(
        response,
        githubPublicRepositoryVerificationResponseMaxBytes,
        `${label} verification response`,
      ),
    ) as unknown;
  } catch {
    throw new GitHubPublicRepositoryVerificationError(
      "provider_unavailable",
      `${label} verification returned an invalid response.`,
    );
  }
}
