---
"@opengeni/desktop": patch
"@opengeni/api-router": patch
---

Signing out of the desktop or phone app without a connection now ends the session on the server too, as soon as the server can be reached. Until then the app keeps that credential apart, in the system's secure storage, only to end the session; without secure storage nothing is kept, as before. The server also reports a sign-out it couldn't complete, and signs out people who have since lost access.
