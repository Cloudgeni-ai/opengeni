---
"@opengeni/api-router": patch
"@opengeni/db": patch
---

An idle API replica no longer queries the database every few seconds for webhook deliveries, automation events, app syncs, event subscriptions, account deletions and scheduled-task lifecycle work. Each write that makes that work due now hints with when it is due (migration 1714), and each pump sleeps until then, backing off to at most 1 minute (5 minutes for account deletion and scheduled-task lifecycle) while nothing is due. Webhook deliveries and automation events still go out as soon as they are due, typically within 0.3 s instead of up to the old 2 s poll. Until migration 1714 has run, or while hints can't be heard, each pump keeps its old fixed interval. Measured against PostgreSQL, an idle replica's queries from these pumps fall from about 3.5 to 0.2 per second.
