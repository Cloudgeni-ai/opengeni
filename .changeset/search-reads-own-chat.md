---
"@opengeni/db": patch
---

Text search in a long chat no longer times out: a search inside one chat, and the check for a later copy of each hit, read that chat's own rows in order instead of every match in the workspace or every event of the chat. Results are unchanged.
