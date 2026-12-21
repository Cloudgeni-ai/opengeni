---
"@opengeni/config": patch
"@opengeni/network": patch
"@opengeni/observability": patch
---

A turn refused before it starts keeps a stable code and failure origin on `turn.failed`: `model_unavailable` when the chat's model left the catalog (customer-owned when the model belonged to the customer's own connection), and the admission refusal codes (`insufficient_credits`, `account_denied`, `monthly_token_limit` and the others) as customer plan failures. Messages are unchanged. A pinned request (`pinnedFetch`) now ends as soon as its signal aborts, also while its connection is still being made, instead of running on until undici's connect timeout. Azure voice input that only inherits the turn model's deployment is logged as not configured at info level instead of as an error.
