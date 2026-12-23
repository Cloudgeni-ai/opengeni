---
"@opengeni/api-router": patch
"@opengeni/core": patch
"@opengeni/react": patch
---

A schedule now keeps at most one run waiting when no model account or sandbox is free. A newer run takes the place of an older one that hasn't started, and the run history shows the older one as skipped. Runs that already started, event and manual runs, other schedules and ordinary chats are not affected. Stopping a reply that waits for capacity also removes its inbox notice that it will be answered later.

Migration: a schedule that relied on every occurrence running gets one catch-up run after such a wait. Approved exception, PR 9402 in `docs/design/api-compatibility-policy.md`.
