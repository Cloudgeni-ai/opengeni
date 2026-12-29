---
"@opengeni/browserd": patch
---

A managed browser on Windows now starts when the machine agent keeps its files in a deep folder, such as an installed app's private data folder. Chrome exited at once there with code 0 or 21, because its profile path was too long.
