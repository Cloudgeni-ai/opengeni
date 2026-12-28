---
"@opengeni/agent-host": patch
---

Quitting a desktop app on Windows now asks its agent to stop, and ends it only if it hasn't within two seconds. The agent can then tell the server it is leaving, so the computer is back sooner when the app is started again at once.
