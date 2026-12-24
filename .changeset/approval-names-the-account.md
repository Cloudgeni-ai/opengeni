---
"@opengeni/api-router": patch
"@opengeni/contracts": minor
"@opengeni/react": patch
"@opengeni/runtime": patch
"@opengeni/sdk": minor
---

The tool approval page now names the connected account a tool will use. An approval is only for the account that was shown: if another account is connected first, nothing is approved and the page asks again. `resolve` and `manifest` return a digest that also covers the connected account, so a digest kept as `expectedDefinitionDigest` goes stale when a different account is connected. Digests kept from earlier versions still work for calls. The new `approval-review` endpoint returns the tool and the account's name.

Gmail approvals now show the Reply-To address, and every address when a recipient header is repeated.

On managed deployments, a GitHub App link can only be finished by the person who asked for it. Links already open during the upgrade keep working until they expire.

Large pushes with Your GitHub no longer hold up other requests while they are checked, and a push that stops before it is sent to GitHub is no longer reported as having an unknown outcome.

When an X or Reddit sign-in changes while a call is running, the call now says to try again instead of asking you to reconnect.
