---
"@opengeni/db": patch
---

Checking for new events for "This workspace" and recording sources, and counting sandboxes that only a browser or computer session keeps warm, look rows up by index again. Row security kept these lookups from the index, so each one read all stored events of the source or all browser and computer sessions of the workspace.
