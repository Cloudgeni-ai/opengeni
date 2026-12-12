---
"@opengeni/runtime": minor
"@opengeni/core": minor
"@opengeni/api-router": patch
"@opengeni/agent-proto": minor
"@opengeni/github": minor
---

gh on a Connected Machine keeps acting as the person for as long as a command runs, such as `gh run watch`. The machine's gh proxy gets its own pass, sent beside the command and never put in its environment, and renews it at the new `POST /v1/github/personal/gateway/pass` route while the command runs. The gateway renews only such a proxy pass, never a command's own pass, and only while it is valid for an attempt and connection that are still current, so renewal ends with the chat turn that started the command. A refused renewal is retried while the current pass lasts, so one failed check doesn't end it. Renewed passes stay in the proxy's memory.

A `run_on` command carrying the person's Your GitHub to a machine whose connector has no gh proxy now runs with gh blocked (`GH_TOKEN` and `GH_CONFIG_DIR` replaced; `GITHUB_TOKEN` is kept for other programs, since gh prefers `GH_TOKEN`), instead of letting gh use the machine's own login, and its result's `githubNote` says so and to update the connector. Commands without Your GitHub are unchanged.

The gh version check no longer fails a command closed when gh runs and fails (a broken version manager shim, a `gh.ps1` the execution policy refuses): such a gh can't use the command's login, so the proxy starts and the command keeps its tokens. A gh that can't be started still fails closed, and the fail-closed environment no longer removes the command's `GITHUB_TOKEN` (the placeholder `GH_TOKEN` takes precedence in gh). On Windows, the proxy's directory gets an owner-only access list and its sockets are created non-inheritable and never duplicated.

- `@opengeni/runtime`: Connected Machine sessions take `githubGatewayRequired`, and exec results report `ghWithoutProxy`.
- `@opengeni/core`: `RunOnResult.githubNote`, `GH_BLOCKED_ON_OLDER_CONNECTOR` and `personalGitHubGatewayProxyPass`.
- `@opengeni/agent-proto`: `GitHubGatewayProxy.pass`, the proxy's own pass.
- `@opengeni/github`: `PERSONAL_GITHUB_GATEWAY_PROXY_NONCE_PREFIX`, `isPersonalGitHubGatewayProxyClaims`, `personalGitHubGatewayProxyClaims` and `sealPersonalGitHubGatewayProxyPass`.
