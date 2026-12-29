---
"@opengeni/react": patch
---

Chats say up front, in one line, when someone may only read, and a refused new chat explains why once. An empty file is refused with a plain reason and no Retry. Retry links in the commands panel, usage meter and usage limit show that they are working; `UsageMeterView.onRetry` may return a promise. Adds `RetryButton` and `RetryLink` at `@opengeni/react/ui/retry-button`.
