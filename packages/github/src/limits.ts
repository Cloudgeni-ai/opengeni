export const githubApiBase = "https://api.github.com";

export const githubApiVersion = "2022-11-28";

export const githubTokenMintTimeoutMs = 60_000;

/** Bound for the server-side repository-id lookup at turn start (mint + read). */
export const githubRepositoryLookupTimeoutMs = 10_000;

export const githubRepositoryBranchesTimeoutMs = 10_000;

export const githubRepositoryBranchesResponseMaxBytes = 256 * 1024;

export const githubPublicRepositoryVerificationTimeoutMs = 10_000;

export const githubPublicRepositoryVerificationResponseMaxBytes = 128 * 1024;

export const githubInstallationTokenResponseMaxBytes = 64 * 1024;

export const githubErrorResponseMaxBytes = 64 * 1024;

export const githubErrorMessageMaxLength = 1024;

export const pkcs8PrivateKeyHeader = `-----BEGIN ${"PRIVATE KEY"}-----`;

export const rsaPrivateKeyHeader = `-----BEGIN ${"RSA PRIVATE KEY"}-----`;
