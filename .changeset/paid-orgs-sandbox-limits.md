---
"@opengeni/config": patch
"@opengeni/db": patch
"@opengeni/worker-bundle": patch
---

A Free or plan-less organization that bought credit or had a paid subscription now gets a paid plan's sandbox limits (the `pro` entry of `OPENGENI_SANDBOX_PLAN_LIMITS_JSON`, by default 20 running boxes and 10 viewer-only boxes, 3 per member) instead of Free's 2 running boxes. Admission, the compute-bounds reaper, rig verification and the viewer-only reaper all apply it. Organizations that never paid keep the Free bounds, and a held or denied one is still restricted until it pays. New `sandboxPlanLimitTier` and `sandboxPlanLimitForStanding`; `paidSandboxPlanLimit` and `UNPAID_ONLY_SANDBOX_PLAN_LIMIT_FIELDS` are deprecated.
