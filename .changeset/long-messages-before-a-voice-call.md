---
"@opengeni/api-router": patch
---

A voice call in a longer chat now also knows the beginning and end of an older message that is too long to include whole, with a note between them that the middle is left out. Before, such a message was left out entirely, so after a very long answer and a short "Thanks!" the voice knew only the "Thanks!". With very little room left, the message is still left out.
