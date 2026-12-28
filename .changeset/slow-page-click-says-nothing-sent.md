---
"@opengeni/browserd": patch
---

When a page is so slow that a click runs out of time while its target is being scrolled into view, the result now says nothing was sent and it is safe to try again. Before, it could say the input was sent and must not be repeated, although the click never happened.
