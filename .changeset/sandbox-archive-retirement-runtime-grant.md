---
"@opengeni/db": patch
---

Workspace archive retirement can now run. Migration 2051 grants the runtime the six retirement routines that 2036 created withheld, so the sandbox reaper's sweep works in `preview` and `enforce` instead of reporting itself unavailable, and `bun run operator:sandbox-archive-retirement-dry-run` and `bun run operator:sandbox-archive-retirement-summary` run as the runtime from an API pod. Retirement stays off by default (`OPENGENI_SANDBOX_ARCHIVE_RETIREMENT=off`); the grant enables nothing by itself.
