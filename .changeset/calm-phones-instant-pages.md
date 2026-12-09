---
"@opengeni/contracts": patch
"@opengeni/react": patch
"@opengeni/react-native": patch
"@opengeni/runtime": patch
---

Calmer chats on phones and pages that open at once. On touch screens only the latest reply shows its copy, feedback and time row; tapping another message shows its row and tapping again hides it (web and the iOS app; with VoiceOver on, every row shows). Pages people move between load ahead of time in every browser, not only the desktop app, and a chat you have seen draws at once while it refreshes. A paste over 20 lines or 2,000 characters becomes a "Pasted text · N lines" attachment; tapping it puts the text back in the box to edit, and a paste whose upload fails goes back into the box on its own. Every model reads pasted text in full in the message, as long as it fits comfortably in what the model can take; a longer one stays a file the agent reads, and a briefly unreadable file retries the turn. The standalone composer's model picker (`Composer.ModelPicker`, and `ChatComposer`'s `models` prop) is now the same picker as the app's composer, in its model-only form; the select-style `ModelPicker` stays exported. On a phone's screen keyboard, Return adds a new line and the send button sends; Enter still sends with a hardware keyboard, including a tablet's keyboard case. `@opengeni/contracts` now exports `API_MAX_REQUEST_BODY_BYTES`, the API's request body ceiling, and `useFileAttachments` gains an optional `pastedTextFile` and a `draftKey` option that keeps a paste still uploading when its chat closes and brings it back when that chat opens again.
