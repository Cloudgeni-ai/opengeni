---
"@opengeni/contracts": patch
"@opengeni/sdk": patch
"@opengeni/react": patch
"@opengeni/react-native": patch
"@opengeni/desktop": patch
---

An action that reaches someone without the word "send" in its tool's name, such as `schedule_message`, `notify_user`, `make_call` or `text_customer`, is no longer approved from a notification; it opens the session. In the inbox, its row says who it reaches, or offers "Open session" when it can't.
