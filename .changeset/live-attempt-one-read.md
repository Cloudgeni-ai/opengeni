---
"@opengeni/db": patch
---

Checking that an agent's attempt is still running now reads the turn and its external link in one statement. Before, the link was looked up in a nested scope of its own, although hardly any turn has one. A turn with a link is still checked against the live link every time.
