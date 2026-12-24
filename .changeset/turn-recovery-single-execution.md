---
"@opengeni/db": patch
"@opengeni/runtime": patch
"@opengeni/worker-bundle": patch
---

Turns recover better when a connection drops at a bad moment: a connector call that ran after the person answered its question is recorded, so recovery cannot run it a second time; a Steer that arrives while a step ends in an approval is retried after a lost database connection instead of staying behind it; and a worker whose first read of its settings fails starts them again on the next activity.
