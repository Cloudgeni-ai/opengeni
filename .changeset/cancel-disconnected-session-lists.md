---
"@opengeni/api-router": patch
---

Cancel in-flight database reads when the caller disconnects from a session list or replaces a session search, so superseded requests stop occupying database connections.
