---
"@opengeni/runtime": patch
---

GitHub `pull_requests_list` now reports which pull requests merged (it always said `merged: false` before), with `mergedAt` and `closedAt`, and can list by last update (`sort: "updated"`, `direction`). `workflow_runs_list` adds each run's `headCommitAt`.
