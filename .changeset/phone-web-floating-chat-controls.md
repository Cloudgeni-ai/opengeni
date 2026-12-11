---
"@opengeni/react": patch
---

On phone web, the chat's jump buttons and Goal and Activity chips float over the conversation instead of taking their own rows, as in the mobile app. Back to your message and Jump to latest stack at the right edge, and the Goal and Activity chips sit at the bottom-left over the messages as their own pills. The wait, the queue, notices and panels stay in the status row, and desktop and wide layouts are unchanged. `MessageTimeline` adds `floatingControls` and `SessionChrome` adds `floatingSignals`; both are off by default.
