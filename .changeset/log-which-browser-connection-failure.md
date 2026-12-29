---
"@opengeni/contracts": patch
"@opengeni/browserd": patch
"@opengeni/observability": patch
---

Server logs now say which browser connection failure a request met, such as "CDP connection closed" or the command Chrome refused and its error code. Page addresses and content stay out of them, and callers see the same error as before.
