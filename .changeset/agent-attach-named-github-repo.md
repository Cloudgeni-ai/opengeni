---
"@opengeni/runtime": patch
---

When a person asks an agent in a managed sandbox to change a GitHub repository that is not attached to the chat, the agent now asks to attach it before working on it. Before, it cloned the repository without credentials and the work ended as uncommitted files in the sandbox, with no pull request.
