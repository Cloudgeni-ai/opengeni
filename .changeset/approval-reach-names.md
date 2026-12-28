---
"@opengeni/contracts": patch
"@opengeni/sdk": patch
"@opengeni/react": patch
"@opengeni/react-native": patch
---

An approval whose conversation ID may be an email thread is opened in the chat instead of approved in one click, since the ID doesn't say who gets it. A send or reply is recognised also when its tool name is one word or names only the app, such as `sendemail` or `outlook_reply`.
