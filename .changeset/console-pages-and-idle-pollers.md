---
"@opengeni/api-router": patch
"@opengeni/db": patch
---

Console pages open with less code. A Console session, agent and the Members or Usage pages no longer download the chat's code on first load (4.7 MB, 6.0 MB and 6.0 MB raw before; 2.7 to 2.8 MB now): the conversation hooks, model marks and models UI live in small shared chunks, and the session transcript, agent editor and agent test chat load beside the page's data, behind the loading state it already shows. The Console overview and API keys pages no longer load the YAML parser; agent export loads it when used. The build's eager-graph check and the byte budget now cover these pages.

Idle delivery pumps cost the database less. The API's native push, Slack interaction and App Home, memory Slack and Temporal schedule cleanup pumps claimed every second on every replica. Inserts into their queues now hint on the API's existing LISTEN connection (migration 1709), so an idle pump backs off to one claim every 10 seconds and still starts new work as soon as it is queued; while the listener is down they claim every second as before. Retries that come due without a hint start up to 10 seconds later than before. The artifact materializer and outbox claims answer an empty queue from their claim indexes instead of planning the whole claim (migration 1710).
