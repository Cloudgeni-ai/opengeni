---
"@opengeni/db": patch
---

Parallel Code Mode calls of one turn are admitted side by side instead of one behind the other on the turn's budget lock, so a burst no longer ties up a database connection per waiting call. The limit of 128 unfinished operations per turn stays exact.
