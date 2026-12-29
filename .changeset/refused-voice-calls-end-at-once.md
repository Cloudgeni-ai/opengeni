---
"@opengeni/api-router": patch
"@opengeni/codex": patch
"@opengeni/sdk": patch
"@opengeni/react": patch
---

When the voice service refuses a GPT-Live call because of what it was sent, the call now ends at once and says so, instead of reconnecting for minutes: "Voice calls don't work in this chat right now. Write here instead, or call from a new chat." Hosts can word it with the new message `realtime.startFailure.refusedInThisChat`, shown for the failure code `invalid_request`. The server's log now names the reason, such as "Instructions must not exceed 16384 tokens", and never the provider's own text, which can quote the chat.
