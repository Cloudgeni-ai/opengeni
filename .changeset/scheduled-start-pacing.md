---
"@opengeni/worker-bundle": patch
"@opengeni/db": patch
"@opengeni/config": patch
"@opengeni/react": patch
"@opengeni/github": patch
---

Scheduled runs of one organization that are due at the same instant now start 2 seconds apart instead of all at once, and none waits more than 60 seconds. Each start reserves the organization's next free slot in one database statement; the first start after a quiet spell goes at once. Thirty-odd runs firing together at 08:00 UTC opened about a hundred fresh database connections in one second and made that minute use most of the production database's CPU. `OPENGENI_SCHEDULED_TASK_START_SPACING_MS` (default 2000, 0 turns it off) and `OPENGENI_SCHEDULED_TASK_START_MAX_DELAY_MS` (default 60000) tune it. Event, manual and retried runs are not paced.

The sandbox viewer names its viewer before attaching and always releases it when the panel closes or the chat changes, even if the attach never answered. The session header's last-turn policy no longer sends or keeps a model-account read whose request was cancelled. Listing a GitHub App's repositories reads its installations, and the pages after the first, concurrently, so large installations list in about two round trips instead of one per hundred repositories.
