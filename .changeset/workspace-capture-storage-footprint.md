---
"@opengeni/worker-bundle": patch
"@opengeni/db": minor
---

Workspace captures no longer write a separate tree-index object next to each manifest. Nothing read it: the manifest carries the same tree and is what every reader loads. A new operator command, `bun run operator:workspace-capture-storage-sweep`, reports (and with `--apply` removes) capture objects no reader can reach: tree-index objects from older releases, objects of failed captures, and objects no capture row names that are older than a day. Keys an available capture names are never deleted. See docs/workspace-capture-storage.md.
