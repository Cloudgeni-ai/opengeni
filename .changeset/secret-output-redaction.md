---
"@opengeni/vaults": patch
"@opengeni/db": patch
"@opengeni/runtime": patch
"@opengeni/core": patch
"@opengeni/worker-bundle": patch
"@opengeni/api-router": patch
---

Saved secret values no longer come back to the agent in tool output. When a chat uses a saved secret, its exact value (and its JSON-escaped, URL-encoded and base64 forms) in command output, file reads, browser and connector results, Codemode results and tool errors is replaced with `[redacted secret: Item/field]` before the result is stored or sent to the model. Values shorter than 8 characters, usernames, URLs and one-time codes are left as they are, and `secret_get` still returns the value when asked for it.
