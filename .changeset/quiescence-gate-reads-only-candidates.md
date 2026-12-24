---
"@opengeni/db": patch
---

Checking whether a chat still waits for an earlier turn's work to end reads only the few turns it is about. With PostgreSQL's cached plan it read the chat's whole turn history, several times over.
