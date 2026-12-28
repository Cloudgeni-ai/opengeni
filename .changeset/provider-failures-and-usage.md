---
"@opengeni/runtime": patch
"@opengeni/codex": patch
"@opengeni/xai-subscription": patch
"@opengeni/antigravity-subscription": patch
"@opengeni/api-router": patch
"@opengeni/worker-bundle": patch
---

Model requests that fail after the provider processed them now appear in usage records for Claude, Chat Completions, Codex and SuperGrok; nothing extra is charged. Streams cut off midway, full context windows and retry times are recognized for more providers, so a chat recovers or explains the failure instead of stopping with a generic error. The automatic top-up limit notice is sent only when the balance needs a top-up.
