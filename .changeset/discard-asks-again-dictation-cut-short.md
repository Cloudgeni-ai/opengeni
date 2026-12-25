---
"@opengeni/sdk": patch
"@opengeni/react": patch
"@opengeni/react-native": patch
"@opengeni/desktop": patch
---

Discarding a recording again after the server couldn't delete it asks the server again. Dictation into other apps says when the recording stopped early and some of the text may be missing. Voice input has `onCutShort`, called just before the text of such a dictation is inserted.
