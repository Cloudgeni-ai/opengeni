---
"@opengeni/worker-bundle": patch
---

A chat that moves from the Postgres engine back to Temporal no longer stays queued with nothing running it. A Temporal run that was ending because Postgres owned the chat ended even if the start for moving back reached it at that moment; it now looks again first. The same holds for the other places where a run ended without checking for a new signal. The Postgres engine now makes the same check at the same places.
