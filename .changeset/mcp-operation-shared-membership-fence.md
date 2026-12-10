---
"@opengeni/db": patch
---

Recoverable tool operations no longer hold up an organization's session work. Recording, reading and settling a tool operation took the organization's membership fence exclusively, so each one waited for every request reading the organization's membership, every later request (authentication, session creation, turn admission) queued behind it, and tool operations of different sessions in one organization ran one at a time. The ledger now holds the fence shared, like the other membership readers: membership changes still exclude it, and one operation's writes are still serialized by its attempt and operation locks.
