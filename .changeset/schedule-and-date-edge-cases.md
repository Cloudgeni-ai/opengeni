---
"@opengeni/api-router": patch
"@opengeni/core": patch
"@opengeni/orchestrator": patch
"@opengeni/react": patch
"@opengeni/react-native": patch
"@opengeni/sdk": patch
"@opengeni/worker-bundle": patch
---

When two people answer the same question in a chat, the one whose answer came too late is now told it wasn't sent and keeps what they typed. In `@opengeni/react`, `useHumanInputRequests().respond` then resolves to `null` and sets `mutationError`. In `@opengeni/sdk`, `chat.respond` still returns the agent's reply and sets the new optional `answerNotUsed` on it. Sending the same answer again still succeeds. An answered question in the timeline now reads "Answered" instead of "You answered", and "Left to the agent" instead of "You let the agent decide", since the event doesn't record which person it was.

Edge-case dates and cursors get a clear answer instead of a server error. On Temporal, a one-time schedule outside the years 2000 to 2100, which it can't take, answers 422 and says why; the Postgres scheduler still saves it. A `since` or `publishedAt` outside the years 1 to 9999 on social posts also answers 422. A very large cursor on an agent's revision list starts at the newest revision. The scheduled-task tools warn when a schedule has no run left. The automations panel keeps working for a stored time zone the browser doesn't know. A message whose file is no longer available to the chat now says what to do, and its failed turn records the code `file_unavailable`.
