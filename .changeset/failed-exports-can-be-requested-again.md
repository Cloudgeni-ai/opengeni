---
"@opengeni/db": patch
"@opengeni/worker-bundle": patch
---

An export of a spreadsheet, document or presentation that failed because no worker with the right engine version could run it can be requested again. Before, the failed job was shared by every later request for the same export, so one rollout could make an export fail for good. Failures caused by the content itself stay final (migration 2186).
