---
"@opengeni/api-router": patch
"@opengeni/db": patch
"@opengeni/worker-bundle": patch
---

A turn reaches the model sooner. The Skill index, workspace governance and workspace layout are now frozen for the turn in one fenced transaction instead of three, with the same history items and turn receipts. The independent reads before the model request (Company Brain selection, the sandbox image and session MCP settings, hosted search records, the turn's system updates, and the optional sandbox recovery notices) now start together; each is still joined, and fails the turn, where it did before. Locally, with 2 ms between worker and database, a first turn reaches provider dispatch in 1,351 ms instead of 1,530 ms at the median, and a continuation in 1,503 ms instead of 1,668 ms.

In Chromium, deleting or otherwise changing something whose answer has no content (204) no longer shows as a failed request (`net::ERR_ABORTED`): the empty response is read to its end instead of cancelled. If an HTTP/2 server sends such an answer and never ends it, the browser stops waiting after about a second, so the request and account switching are not held up.

When several phone notifications in one batch must be retried, each is now retried when it comes due, instead of only the earliest one on time and the rest up to 10 seconds late.
