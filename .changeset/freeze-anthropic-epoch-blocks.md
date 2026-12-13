---
"@opengeni/db": patch
"@opengeni/runtime": patch
"@opengeni/worker-bundle": patch
---

Keep Claude Messages system instructions in the same blocks across worker restarts, releases and compaction checkpoints. A rolling migration adds a nullable split offset to prompt epochs. Existing epochs keep their exact text and adopt a block layout on their first upgraded request.
