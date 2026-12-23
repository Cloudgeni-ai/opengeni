---
"@opengeni/db": patch
---

Three changes no longer deadlock with the answer that a chat is streaming: removing, suspending or offboarding a member; changing who can use a Connected Machine; and an agent moving its own running turn to a personal machine. They now lock the chat's event cursor before its turn, as every event writer does (migration 2120).
