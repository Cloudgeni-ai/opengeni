---
"@opengeni/browserd": patch
---

A managed browser whose machine restarted can be continued again on Linux. Its recorded browser process was born in an earlier boot, so it has certainly stopped, but if the restarted machine happened to give that process number to an unrelated program, the browser was refused as "cannot be proven that its last browser process has stopped" until that program exited. A process from an earlier boot now counts as stopped; the browser still is not reopened while any process uses its profile.
