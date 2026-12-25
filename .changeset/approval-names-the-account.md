---
"@opengeni/api-router": patch
"@opengeni/contracts": minor
"@opengeni/react": patch
"@opengeni/runtime": patch
"@opengeni/sdk": minor
---

The tool approval page now names the connected account when Opengeni knows which one a tool will use. An approval given there or in an app's approval dialog is only for that account: if another account is connected first, nothing is approved and the person is asked again. Tools that pick their account while running, such as Fiken, X, Reddit and the Slack bot, and ChatGPT's connected apps show no account name.

`resolve` and `manifest` return a digest that also covers the connected account, so a digest kept as `expectedDefinitionDigest` goes stale when a different account is connected. Digests kept from earlier versions still work for calls, but approving with one is refused: resolve the tool again after upgrading or rolling back. The new `approval-review` endpoint returns the tool and the account's name.

Apps and other callers that name one tool can now use a connector that has two accounts with the same display name. These calls were refused before.

Gmail approvals now show the Reply-To address, and every address when a recipient header is repeated.

On managed deployments, a GitHub App link can only be finished by the person who asked for it, including when an agent posts the link for them. Links requested with an API key, for an external user or by agent work that no person started name no person. Links already open during the upgrade keep working until they expire.

Large pushes with Your GitHub no longer hold up other requests while they are checked, and a push that stops before it is sent to GitHub is no longer reported as having an unknown outcome.

When an X or Reddit sign-in changes while a call is running, the call now says to try again instead of asking you to reconnect.
