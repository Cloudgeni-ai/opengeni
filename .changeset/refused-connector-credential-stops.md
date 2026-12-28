---
"@opengeni/db": patch
"@opengeni/runtime": patch
"@opengeni/contracts": patch
---

When a connected service refuses the saved key, Opengeni now stops trying it, shows the account as needing reconnecting and tells the person once. Before, every message tried the refused key again and nobody was told. A short outage, or one tool that isn't allowed, doesn't disconnect anything.
