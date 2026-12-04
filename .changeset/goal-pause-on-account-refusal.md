---
"@opengeni/contracts": patch
"@opengeni/db": patch
"@opengeni/react": patch
"@opengeni/worker-bundle": patch
---

A goal whose automatic continuation is definitively refused by the model account (sign-in, access, or a plan that does not include the model) now pauses once with the refusal's own explanation and stops waking, instead of retrying the same refused turn every few minutes. The pause commits atomically with the failed continuation, only for the goal that turn continued, with `pausedReason: "account_refused"` (exported as `ACCOUNT_REFUSED_GOAL_PAUSED_REASON`). A person's own messages run and fail as before, and the person resumes the goal after fixing the model or account. Capacity waits, busy leases, usage limits, exhausted failover and transient errors keep their behaviour. The session header shows the new reason as "Paused · account"; older clients show "Paused" with the explanation.
