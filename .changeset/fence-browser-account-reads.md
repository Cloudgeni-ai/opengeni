---
"@opengeni/react": patch
---

Stop outgoing account reads before a sign-out or account switch even in tabs with an older account list. Unmounting shared readers no longer starts a new request during teardown.
