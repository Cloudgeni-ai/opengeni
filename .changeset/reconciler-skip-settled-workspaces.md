---
"@opengeni/db": patch
---

Model-call fact reconciliation no longer locks and rewrites a workspace's progress row when its last scan finished and nothing is queued. The reconciler visits every workspace on every run, so this removes one row update per idle workspace per run.
