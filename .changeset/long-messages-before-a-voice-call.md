---
"@opengeni/api-router": patch
---

A voice call in a longer chat now also knows the beginning and end of a message that is too long to include whole, with a note between them that the middle is left out. Before, it knew only the end of the newest message and nothing of an older one, so after a very long answer and a short "Thanks!" the voice knew only the "Thanks!". With very little room left, the message is still left out.
