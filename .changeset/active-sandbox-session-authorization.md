---
"@opengeni/api-router": patch
---

Moving a chat to another machine checks the caller's access to that chat for every caller, not only agents, so private Slack chats and the embedding product's session policy are respected.
