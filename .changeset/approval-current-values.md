---
"@opengeni/contracts": patch
"@opengeni/db": patch
"@opengeni/runtime": patch
"@opengeni/worker-bundle": patch
---

More update approvals show what changes. Before asking, Opengeni now reads the current value with a paired read and saves it with the approval as `ToolReviewContext.before`, so the card and Details show a before/after diff for workspace settings, the sidebar layout, app status, connector tool permissions and other admin actions that have a matching read. A tool in another service can declare its read in its tool `_meta` under `opengeni/currentValueRead` (Gmail drafts, Google Calendar events and Linear issues come declared); the read runs under the same person's access, only when their policy already allows it, with a bounded timeout and no retries, and falls back to naming the fields when there is no read or it fails. `ToolReviewContext.after` gains an optional `merges` list for settings that merge rather than replace. Secrets stay masked, and old values show only to viewers who can see the record. Older clients ignore the new optional fields.
