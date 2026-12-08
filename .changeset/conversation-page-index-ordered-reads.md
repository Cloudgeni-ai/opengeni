---
"@opengeni/db": patch
"@opengeni/api-router": patch
---

Loading older history in a long chat is fast again. A conversation-first events page (step types excluded, presented tool calls kept) used to walk the session's sequence index backwards and fetch every skipped tool-call step from the table, so sessions with tens of thousands of steps took tens of seconds per page. The page now reads conversation rows from a small partial index, `session_events_conversation_page_idx` (migration 1931, built concurrently after release), and presented tool calls from the existing tool-name index, so a page costs about the rows it returns. The events route also cancels its database statement and answers 499 when the client disconnects.
