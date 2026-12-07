---
"@opengeni/browserd": patch
---

A browser opened on a first page whose server never answers (for example a sign-in redirect whose next hop hangs) now opens on the browser's timed-out error page, with the notice "initialUrl did not load (net::ERR_TIMED_OUT)", instead of failing to start after 20 seconds. The tab can be used, navigated or closed at once, as when the first page fails to load for any other reason.
