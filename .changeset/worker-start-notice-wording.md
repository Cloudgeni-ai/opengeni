---
"@opengeni/db": patch
---

When a worker can't start because its message was refused, the notice to the chat that started it now says "the server refused its message" instead of naming Opengeni. Notices already stored keep their old words.
