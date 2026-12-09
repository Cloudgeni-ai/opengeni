---
"@opengeni/db": patch
---

Session content blobs can now name a value stored once per workspace (`workspace_content_blobs`, migration 1951) instead of holding it themselves: a row with a NULL value is a reference. Readers, the session archive export and the secret scrub resolve both forms, so stored and archived values are unchanged. The session storage pass gains a collector for shared values no session names any more, withheld from the runtime until the next release grants it. This release still writes every value inline; the next one stores tool catalog entries, which are nearly identical across a workspace's sessions, once per workspace.
