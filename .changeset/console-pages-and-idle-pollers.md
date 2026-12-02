---
"@opengeni/api-router": patch
"@opengeni/db": patch
---

Console pages open with less code. A Console session, agent and the Members or Usage pages no longer download the chat's code on first load (4.7 MB, 6.0 MB and 6.0 MB raw before; 2.7 to 2.8 MB now): the conversation hooks, model marks and models UI live in small shared chunks. The agent page still shows once its editor's code is in (about 1.4 MB gzip in all, against 1.8 MB before, one round trip later). A session's transcript code (about 0.6 MB gzip) downloads only for full review, beside the transcript's events; with metadata-only review it never downloads. The agent test chat loads after the page shows. The Console overview and API keys pages no longer load the YAML parser; agent export loads it when used. The build's eager-graph check and the byte budget now cover these pages.

Idle delivery pumps cost the database less. The API's native push, Slack interaction and App Home, memory Slack and Temporal schedule cleanup pumps claimed every second on every replica. Inserts into their queues now hint on the API's existing LISTEN connection (migration 1709), so an idle pump backs off to one claim every 10 seconds and still starts new work as soon as it is queued, at most every 200 ms under a steady stream of hints. A retry a pump scheduled is claimed when it comes due. Slack thread answers keep their one-second claim while any Slack thread is open, since a chat's answer sends no hint; with no thread open that pump waits too, and a thread that opens hints it (migration 1711). While the listener is down pumps claim every second as before. The artifact materializer and outbox claims answer an empty queue from their claim indexes instead of planning the whole claim (migration 1710).

Self-hosting: apply migrations 1709 and 1711 before running this API. Without 1709 nothing hints, so an idle pump claims queued work up to 10 seconds late; without 1711 the Slack answer pump simply keeps claiming every second.
