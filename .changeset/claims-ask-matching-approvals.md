---
"@opengeni/db": patch
---

Claiming a turn asks about a stored personal machine approval only when it is for the machine the chat is on. Before, each claim checked every stored approval, which cost a new database connection up to a few hundred milliseconds.
