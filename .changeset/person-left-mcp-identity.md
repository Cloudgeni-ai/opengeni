---
"@opengeni/worker-bundle": patch
---

MCP servers are no longer told who a turn's person was once that person lost access to the workspace: `_meta.opengeni` carries null for `initiatingHumanSubjectId` and `initiatingHumanExternalIdentity`, as credential requests already do. A loss during a turn counts from the next turn.
