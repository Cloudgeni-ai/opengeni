---
"@opengeni/db": patch
---

Deleting a workspace as an organization administrator now waits for running and queued work in other members' private chats, as the other deletion routes do, and also removes the external schedules that post into those chats. Before, the deletion did not see that work and removed it while it ran.
