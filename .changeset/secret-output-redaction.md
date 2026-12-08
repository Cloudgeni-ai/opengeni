---
"@opengeni/vaults": patch
"@opengeni/config": patch
"@opengeni/db": patch
"@opengeni/runtime": patch
"@opengeni/core": patch
"@opengeni/worker-bundle": patch
"@opengeni/api-router": patch
---

Saved secret values no longer come back to the agent in tool output. When a chat uses a saved secret, its exact value (and its JSON-escaped, URL-encoded and base64 forms) in command output (including what a Codemode program prints), file reads, browser and connector results and tool errors is replaced with `[redacted secret: Item/field]` before the result is stored or sent to the model. Values shorter than 8 characters, usernames, URLs and one-time codes are left as they are, and `secret_get` still returns the value when asked for it. Redacting command output as it is stored for the timeline is off by default for this release; turn it on with `OPENGENI_STORED_COMMAND_OUTPUT_REDACTION_ENABLED=true` once no older release runs.
