---
"@opengeni/contracts": minor
"@opengeni/config": minor
"@opengeni/api-router": patch
---

Agents acting as a person through Your GitHub can now push changes to `.github/workflows/*`. Connects and reconnects ask GitHub for `repo workflow`, set by the new `OPENGENI_GITHUB_PERSONAL_OAUTH_SCOPES` deployment setting (only `repo` and `workflow` are allowed, and `repo` is required; an invalid value logs a warning and asks for `repo` alone). Existing `repo`-only connections keep working. When GitHub refuses one of their pushes for a missing `workflow` scope, Git now shows a reconnect link that opens an "Allow workflow changes" action, and `github_connect_link` reports `workflowAccess` and `workflowAccessUrl`. Connection metadata records the granted scopes in `oauthScopes`; the `grantedScopes` authority stays `["repo"]`, so older releases keep accepting these connections during a rolling deploy. The Your GitHub OAuth state is now bound to the browser that started it, like other integration sign-ins.
