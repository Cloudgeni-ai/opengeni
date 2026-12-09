---
"@opengeni/contracts": patch
"@opengeni/react": patch
"@opengeni/react-native": patch
---

Calmer chats on phones and pages that open at once. On touch screens only the latest reply shows its copy, feedback and time row; tapping another message shows its row and tapping again hides it (web and the iOS app). Pages people move between load ahead of time in every browser, not only the desktop app, and a chat you have seen draws at once while it refreshes. A paste over 20 lines or 2,000 characters becomes a "Pasted text · N lines" attachment, which every model reads in full as text in the message, up to the same size a typed message can have; if the pasted file is briefly unreadable from storage, the turn retries instead of dropping it. On a phone's screen keyboard, Return adds a new line and the send button sends; Enter still sends with a hardware keyboard. `@opengeni/contracts` now exports `API_MAX_REQUEST_BODY_BYTES`, the API's request body ceiling.
