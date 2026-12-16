---
"@opengeni/contracts": patch
"@opengeni/db": patch
"@opengeni/config": patch
"@opengeni/worker-bundle": patch
---

A workspace or organization compaction limit saved for a Claude subscription model now applies whichever of the model's IDs a turn runs under. The same model is listed as `claude/<model>`, `workspace-claude-subscription/<model>` and `organization-claude-subscription/<model>`; the limit was read only under the exact ID it was saved with, so a turn resolving the model under another ID kept compacting at the model's default. When more than one ID holds a value the lower one applies, and saving or resetting a limit now clears the model's other IDs.
