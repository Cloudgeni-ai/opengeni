---
"@opengeni/contracts": patch
"@opengeni/config": patch
"@opengeni/react": patch
"@opengeni/api-router": patch
---

Agents acting as a person through Your GitHub can now push changes to `.github/workflows/*`. New connects ask GitHub for `repo workflow`, set by the new `OPENGENI_GITHUB_PERSONAL_OAUTH_SCOPES` deployment setting (only `repo` and `workflow` are allowed, and `repo` is required). Existing `repo`-only connections keep working. When GitHub refuses one of their pushes for a missing `workflow` scope, Git now shows a reconnect link that opens an "Allow workflow changes" action. The personal GitHub start and reconnect routes accept an optional `requestedScopes: ["workflow"]` that the grant must include, and `reconnectPersonalGitHub` accepts the same option. Connection metadata records the granted scopes in `oauthScopes`. The `grantedScopes` authority stays `["repo"]`, so older releases keep accepting these connections during a rolling deploy.
