---
"@opengeni/browserd": patch
---

Resuming a browser from its checkpoint no longer fails when a saved tab's website does not answer: the tab is kept on the browser's own timed-out error page with its URL, like a saved tab whose host is unreachable. Tabs the browser reopens from its last session are loaded on first use instead of being reported as crashed. Managed Chromium no longer reloads an error page by itself, which re-asked a silent website and held every read of the tab until the read timed out as "not responding".
