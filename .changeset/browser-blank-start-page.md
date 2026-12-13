---
"@opengeni/browserd": patch
---

A managed browser opened on about:blank now starts on a blank page. It used to stay on the browser's own new-tab page, which loads a search page and its network requests, although the caller had asked for an empty tab. Browsers opened without a URL or on any other URL are unchanged.
