---
"@opengeni/db": patch
---

The session list plans its statements once per connection instead of on most reads, and its cost follows the chats it lists rather than the workspace. The sidebar's own reads name a plan family: they prefer a pooled connection that served them before and keep one plan for all values there. `withRlsContext` and the other scoped transactions take an optional `planFamily`. The totals no longer load the sub-chats of archived or pinned trees, and the child check, ancestry and pause reads take their chats by key.
