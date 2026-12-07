---
"@opengeni/db": patch
---

Appending events to a chat no longer writes the chat's sessions row. Every semantic event used to rewrite that wide row (sequence and activity time): a full non-HOT update that fired every sessions trigger and took the row's update lock, even for writers that only held a share lock. Migration 1878 makes the event cursor trigger stamp only the compact cursor row, which since 1875 carries the chat's activity and has always been the sequence authority. Live list hints now come from the cursor when a chat's activity or unread point moves. The raw event writers' own sequence writes to the sessions row are gone too. `sessions.last_sequence` may now lag the cursor and `sessions.updated_at` is the row's own last change; every reader uses the cursor. The previous release must already contain 1875 and the pre-claim recovery fence fix before this ships.
