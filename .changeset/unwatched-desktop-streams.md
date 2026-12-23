---
"@opengeni/api-router": patch
---

A Connected Machine stops capturing its desktop a few minutes after the last viewer has gone. The stream relay closes a desktop stream that has had no viewer for 150 seconds; before, the machine kept capturing and sending the screen with nobody watching. Machines need no update for this, and terminal and browser streams are not affected.
