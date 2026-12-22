---
"@opengeni/db": patch
"@opengeni/worker-bundle": patch
---

Prepares Knowledge search windows without changing any search. Runtime posture now knows `opengeni_private.prune_knowledge_search_windows_v1(integer)` and withholds its grant, so a later release can create and grant it and still roll back to this one. The control worker gains a `knowledge-search-window-sweep` maintenance cadence (every 10 minutes, calling again at once while a call deletes a full batch of up to 10,000). It checks the grant on every tick and stays unavailable, deleting nothing, until that routine exists and is granted. New `@opengeni/db` exports: `knowledgeSearchWindowPruneAvailable` and `pruneKnowledgeSearchWindows`.
