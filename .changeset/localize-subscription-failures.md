---
"@opengeni/react": patch
"@opengeni/react-native": patch
---

Subscription and provider-capacity turn failures and capacity waits now read in the host's language. The chat words them from their recorded code (`subscription_account_refused`, `subscription_capacity_unavailable`, `subscription_lease_busy`, `subscription_failover_exhausted`, `subscription_core_unsupported`, `codex_usage_limit_reached`, `codex_included_usage_exhausted`) and its existing fields (`refusal`, `waitReason`, `model`, `resetsAt`, `failoverSteps`, `retryable`) through new `lib.subscriptionFailure.*` message keys with English defaults. Unknown codes and sub-reasons keep the server's recorded text. The recorded event, and what the model reads, is unchanged.
