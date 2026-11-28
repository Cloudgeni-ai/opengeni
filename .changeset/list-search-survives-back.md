---
"@opengeni/react": patch
---

A list's search, filters and tab now survive opening something from its results and coming back. The new `app/lib/list-search` module keeps them in the address (typing replaces it, so it adds no history entries), remembers each list's last search for in-app back links (`returnToList`), and brings back the scroll position with it. Apps uses it, so Enable's "← Apps" returns to the search a ready-made app was set up from.
