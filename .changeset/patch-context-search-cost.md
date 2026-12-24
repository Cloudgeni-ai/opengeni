---
"@opengeni/runtime": patch
---

When a patch's context lines do not match, finding the closest place in a long file no longer holds the event loop for seconds. The search counts each line's character pairs once instead of once per compared pair of lines, skips places whose line lengths already rule them out, and gives other work a turn between slices. The region it reports is unchanged. The event-loop block log now names this step ("patch context search").
