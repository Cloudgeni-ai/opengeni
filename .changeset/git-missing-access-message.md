---
"@opengeni/runtime": patch
---

When Git in a managed sandbox needs credentials for a github.com repository the chat doesn't have, it prints a short plain message (the repository isn't attached to this chat, and how to attach it) instead of Git's "could not read Username" prompt failure.
