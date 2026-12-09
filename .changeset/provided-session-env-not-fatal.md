---
"@opengeni/worker-bundle": patch
"@opengeni/runtime": patch
---

With Opengeni's pinned Agents SDK, a turn no longer fails with "Live sandbox sessions cannot change manifest environment variables" after the chat moves to another sandbox (for example a Connected Machine) and the same turn starts another run, such as after context compaction. A live sandbox keeps the environment it was started with. If, after such a move within the turn, the new sandbox refuses the next run for another manifest reason, the turn continues in a fresh attempt on the committed sandbox instead of failing. A sandbox that conflicts with the agent without a move still fails the turn as before.
