---
"@opengeni/db": patch
"@opengeni/core": patch
"@opengeni/api-router": patch
---

"This workspace" automations start right after a meeting transcript, chat or app fact is written instead of waiting for the next 15-second read. Migration 1706 sends a commit-time hint (`opengeni_workspace_facts`) per workspace when recording events or activity facts are inserted; the API hears it on its existing session-list LISTEN connection, wakes that workspace's listening feeds and reads them at once. While the hints are heard, feeds read on a 5-minute safety timer instead of every 15 seconds; without a LISTEN connection they keep the 15-second timer. A fact written while its feed is being read keeps the feed due, and a failing feed keeps its retry wait. `SessionListChangeSource` gains an optional `subscribeWorkspaceFacts`.
