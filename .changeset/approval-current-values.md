---
"@opengeni/contracts": patch
"@opengeni/db": patch
"@opengeni/runtime": patch
"@opengeni/worker-bundle": patch
---

More update approvals show what changes. Before asking, Opengeni now reads the current value with a paired read and saves it with the approval as `ToolReviewContext.before`, so the card and Details show a before/after diff for workspace settings, the sidebar layout, app status and settings, connector tool permissions and other app actions with a matching read. A tool in another service can declare a read-only tool as its read in its tool `_meta` under `opengeni/currentValueRead` (Gmail drafts, Google Calendar events and Linear issues come declared); the read runs under the same person's access, only when a direct call of it would run without asking, with a bounded timeout and no retries, and falls back to naming the fields when there is no read or it fails. `ToolReviewContext.before` gains an optional `source` and `after` an optional `merges` list. Secrets stay masked, and a paired read's values show only to the person they were read as. Older clients ignore the new optional fields.
