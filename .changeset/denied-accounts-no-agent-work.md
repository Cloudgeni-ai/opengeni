---
"@opengeni/db": minor
"@opengeni/core": minor
---

A denied organization (its own promotion decision is `denied` while enforcement is on) runs no agent work: API turn admission, worker turn claims, scheduled and event-triggered runs, goal continuations, meeting summaries, direct model calls (`chat/completions`, `embeddings`) and live voice refuse it with the non-retryable code `account_denied` (403 over HTTP). Scheduled runs are recorded as skipped and keep the schedule's status. Nothing is revoked, so reversing the decision restores everything. Held and eligible organizations are unaffected. New `isAccountDenied`, `ACCOUNT_DENIED_CODE` and `ACCOUNT_DENIED_MESSAGE` exports in `@opengeni/db`.
