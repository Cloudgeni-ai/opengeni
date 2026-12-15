---
"@opengeni/runtime": patch
---

When Git in a managed sandbox needs credentials for a github.com repository the chat doesn't have, it prints a short plain message (the repository isn't attached to this chat, and how to attach it) instead of Git's "could not read Username" prompt failure.

The message prints only when nothing else can answer. When another credential helper, a terminal or a non-chat askpass is present, nothing is printed. When the chat's own askpass holds an older token, one line says that if Git is refused, the repository can be attached with `github_repository_attach`.
