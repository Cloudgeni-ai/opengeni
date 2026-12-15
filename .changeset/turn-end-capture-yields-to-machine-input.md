---
"@opengeni/db": patch
"@opengeni/worker-bundle": patch
---

An agent's next turn starts right away when a child result, an agent message or other input that wakes the session arrives during the previous turn: the turn-end workspace capture now stops for it, as it already did for a queued message.
