---
"@opengeni/react": minor
"@opengeni/react-native": minor
"@opengeni/contracts": minor
---

Every capacity wait and subscription failure in the timeline now reads through a message key, on the web and in the React Native timeline. The English sentence the server records is no longer shown in its place, so a host's message overrides cover all of them.

- New keys: `lib.subscriptionFailure.apiKeyCreditsExhausted` (an API-key provider is out of credits), `waitAccountNeedsSignIn`, `waitAccountRefusedRequest` and `waitAccountsTurnedOff` (waits recorded by code alone, for any provider), `waitNeedsAttention` (a wait reason newer than the client that needs a person), and, for failed turns, `capacityUnavailable`, `accountUnavailable` and `leaseBusyRetrying`.
- A reason or refusal newer than the client reads as one of these generic keys instead of the recorded text. A wait flagged `actionRequired` now always shows its explanation row.
- A turn stopped by any provider's capacity-recovery code, including Antigravity's, reads `lib.format.capacityRecoveryExhausted`.
- `@opengeni/contracts/subscription-capacity-wait` publishes the lists a server records: `CAPACITY_WAIT_REASONS` (with `SUBSCRIPTION_PLACEMENT_WAIT_REASONS` and `PROVIDER_CAPACITY_WAIT_REASONS`), `SUBSCRIPTION_ACCOUNT_REFUSALS` and `SUBSCRIPTION_CORE_WAIT_EXHAUSTED_CODES`.
