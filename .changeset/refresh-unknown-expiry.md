---
"@opengeni/db": patch
---

A connected account whose provider leaves out `expires_in` on refresh, or sends it as a string, is no longer treated as already expired. It refreshed again before every use and could be reported as needing a new sign-in. An impossibly long `expires_in` no longer loses the refreshed sign-in.
