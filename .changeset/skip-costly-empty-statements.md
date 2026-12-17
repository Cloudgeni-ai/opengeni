---
"@opengeni/db": patch
---

Session lists and session reads no longer plan the sub-chat summary statement for chats without sub-chats, and session creation no longer plans the API integration lookup in workspaces with no plugin installed. Both statements cost far more to plan than to run, and a single-row index check now answers the empty case.
