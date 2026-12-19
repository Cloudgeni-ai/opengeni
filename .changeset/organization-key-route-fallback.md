---
"@opengeni/runtime": minor
"@opengeni/subscriptions": minor
"@opengeni/db": minor
"@opengeni/worker-bundle": minor
"@opengeni/contracts": patch
"@opengeni/sdk": patch
---

Let an organization's API-key model route continue on another of its routes when the provider definitively refuses because the account is exhausted. A route entry in the model account fallback order (`"organization-openai/*": ["organization-azure-openai/*"]`) names the routes that serve the same model under the same upstream id. The refused request runs again at once on the next eligible route in the same model call, for the agent, compaction and session titles, and usage is recorded on the route that served it. The exhausted route is skipped for five minutes, then probed, and the first success switches back. State is shared through the new `model_route_exhaustions` table. The session's chosen model never changes, and turns without an eligible fallback behave as before.
