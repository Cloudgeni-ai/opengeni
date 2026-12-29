---
"@opengeni/runtime": patch
---

A command that prints a very large output on a Connected Machine no longer makes the worker hold all of it: the worker keeps only what it shows and stores the rest in batches as it is read. The text the agent sees is the same, including the size it reports, and `command_read` still returns the whole output.
