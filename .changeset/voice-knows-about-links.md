---
"@opengeni/contracts": patch
"@opengeni/api-router": patch
"@opengeni/db": patch
---

A voice call now knows when an answer has a link. It got only a link's label, so when someone asked for the link it could say that it had none although it was in the chat. A label is now followed by "(link)", "(file)", "(image)" or "(chat)", which the voice doesn't say. That goes for files and images shown in the chat and for a site's front page too. The instructions tell the voice to say that something is in the chat when it is the point of the answer or the person asks for it, and otherwise not to claim it but to pass the request on. Addresses are still never read aloud, and stored messages are unchanged.
