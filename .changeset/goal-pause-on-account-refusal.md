---
"@opengeni/contracts": patch
"@opengeni/db": patch
"@opengeni/react": patch
"@opengeni/worker-bundle": patch
---

A goal whose automatic continuation is refused because no usable model account's plan includes its model now pauses once and stops waking, instead of retrying the same refused turn every few minutes. The pause commits atomically with the failed continuation, with `pausedReason: "account_refused"` (exported as `ACCOUNT_REFUSED_GOAL_PAUSED_REASON` and listed in `SessionGoalPausedReason`) and the refusal's explanation ending "then resume the goal". It applies only while the goal's latest continuation is that turn, so a goal the person resumed, re-stated or replaced meanwhile stays active. A person's own messages run and fail as before. Refusals from the leased account mid-turn, capacity waits, busy leases, usage limits, exhausted failover and transient errors keep their behaviour. The session header shows the new reason as "Paused · account"; older clients show "Paused" with the explanation.
