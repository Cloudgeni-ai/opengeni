---
"@opengeni/db": patch
"@opengeni/api-router": patch
---

A Skill that replaced another one can be removed for good, and so can the workspace it is in (migration 2223). Before, both failed with a foreign-key error, on every try, as long as the replaced Skill was still there. The replaced Skill stays replaced, and its history keeps who did it, when and why; only the link to the removed Skill is emptied. Nothing was lost by the failed tries, so removing it again is enough.
