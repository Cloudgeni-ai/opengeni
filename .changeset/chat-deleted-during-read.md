---
"@opengeni/db": patch
---

Deleting a chat while a chat list, chat tree or agent overview is loading no longer makes that request fail. The deleted chat is left out of the list, and opening, pinning or marking it answers that it was not found. A chat that still exists but has damaged data still fails loudly, as before.
