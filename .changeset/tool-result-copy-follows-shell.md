---
"@opengeni/worker-bundle": patch
---

A stored tool result's sandbox copy and a generated image's sandbox copy now go to the machine the shell runs on now. Before, after a mid-turn switch to another connected machine with the same workspace root, both were written to the machine the turn started on: a personal machine refused the write ("personal machine authority is no longer live"), so the copy was skipped, and a shared machine took a copy the shell could no longer see.
