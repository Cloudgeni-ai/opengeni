---
"@opengeni/config": patch
"@opengeni/db": patch
"@opengeni/worker-bundle": patch
---

A Free or plan-less organization that bought credit or had a paid subscription now gets a paid plan's sandbox limits (the `pro` entry of `OPENGENI_SANDBOX_PLAN_LIMITS_JSON`, by default 20 running boxes and 10 viewer-only boxes, 3 per member) instead of Free's 2 running boxes, and still none of the unpaid-only bounds. Admission, the compute-bounds reaper, rig verification and the viewer-only reaper all apply it. Organizations that never paid keep the Free bounds, a held or denied one is still restricted until it pays, and on a deployment without subscription plans a plan-less organization keeps its own limits. New `sandboxPlanLimitTier` and `sandboxPlanLimitForStanding`.
