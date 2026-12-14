---
"@opengeni/db": patch
---

Session-list hints no longer make every write that changes a session list notify inside its own transaction. While an API process listens, the list trigger queues the hint and that process sends it, unchanged, about a second later, so list writes no longer wait on PostgreSQL's database-wide notify lock at commit. On PostgreSQL 17, 32 concurrent list writers went from 658-789 to 1,803-1,843 commits a second in `scripts/operator/bench-session-list-hints.ts`. Clients see the same hints as before; streams still deliver them on the existing 15-second cadence. Without a listening process, the trigger notifies as before.
