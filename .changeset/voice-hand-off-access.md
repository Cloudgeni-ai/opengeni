---
"@opengeni/api-router": patch
"@opengeni/db": patch
---

What is handed to the agent when a voice call ends now gets exactly the access it should. A chat that becomes private hands over none, also when the call had already run out. A call whose last request was refused keeps the access of its last accepted one. A hang-up without access of its own gets none instead of an earlier request's.
