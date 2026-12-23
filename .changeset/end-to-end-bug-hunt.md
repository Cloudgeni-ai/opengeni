---
"@opengeni/api-router": patch
"@opengeni/contracts": patch
"@opengeni/db": patch
"@opengeni/documents": patch
---

Answering a question from the Inbox no longer loses the form when the list refreshes, settings links with an unknown section or cloud open a working page, and message previews no longer show encoded text. The API now refuses a message or first message that contains only spaces, since its turn could only fail, and answers malformed requests (null characters, ids and page cursors that aren't valid, browsers that are missing or not running) with a clear 4xx instead of a retryable 500.
