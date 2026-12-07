---
"@opengeni/browserd": patch
---

A managed browser no longer runs until the machine reboots when no controller takes it over. A browser handed off at shutdown, or left behind by a controller that was killed, now exits on its own once its lease lapses: when its successor would have stopped it as idle, or about twelve minutes after its controller last renewed it. A successor that adopts the browser renews the lease and keeps its live tabs as before. Isolated Linux desktops and Lightpanda servers left by a killed controller now stop the same way, and on Windows a managed browser now exits with its controller.
