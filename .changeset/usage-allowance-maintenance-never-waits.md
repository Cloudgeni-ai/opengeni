---
"@opengeni/db": patch
---

Usage-allowance maintenance no longer deadlocks. A maintenance pass handles several due workspaces in one transaction and used to wait for each workspace's allowance lock while holding the earlier ones. Passes run on every API replica and can order the same workspaces differently, so two passes could each hold one workspace and wait for the other's. PostgreSQL then cancelled one of them, and could also cancel an allowance read or change of those workspaces queued behind them, failing a live request. A pass now takes each workspace only if it is free (`pg_try_advisory_xact_lock`, and `FOR KEY SHARE SKIP LOCKED` on the workspace row) and leaves a busy one due for a later pass, so it never waits while holding another workspace. `maintainWorkspaceAllowances` now also counts the workspaces it skipped as busy, so the pump comes back after its short interval. Migration 1990 replaces `maintain_usage_allowances` (rolling, same signature).
