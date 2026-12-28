---
"@opengeni/contracts": patch
"@opengeni/api-router": patch
"@opengeni/db": patch
---

A voice call now knows when an answer has a link. It got only a link's label, so when someone asked for the link it could say that it had none although it was in the chat. A label is now followed by "(link)", "(file)" or "(chat)", which the voice doesn't say, and its instructions tell it to say that the link is in the chat when asked, and not to claim one when there is none. Addresses are still never read aloud, and stored messages are unchanged.
