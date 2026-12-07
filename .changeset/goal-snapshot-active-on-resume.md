---
"@opengeni/db": patch
---

A message that resumes a goal paused by its continuation limit or by a failed continuation (`continuation_failed`, `continuation_failure_limit`) now freezes that goal as active into its own turn. Before, the goal was resumed only after the turn row was written, so the model saw the goal as paused on that message and often called goal_resume again for nothing. Only the order of writes inside the same transaction changes; events, their sequence and the `goal.resumed` payload are unchanged.
