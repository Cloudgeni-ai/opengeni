---
"@opengeni/runtime": patch
---

Workspace path trimming and the check for a command waiting at a prompt now take time proportional to the length of the text. Text between two terminal links is no longer ignored when looking for a prompt.
