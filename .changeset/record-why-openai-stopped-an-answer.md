---
"@opengeni/codex": patch
---

When OpenAI ends a Codex answer with an error in the middle of the stream, the request's record now says what kind of error it was, the response's ID, and which of OpenAI's content filters stopped it, if OpenAI says so. It holds names and IDs only, never text from the chat.
