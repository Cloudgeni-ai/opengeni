---
"@opengeni/core": patch
---

Dictation and recordings transcribed with Azure Speech now keep swear words as they were said. Azure hides them behind asterisks unless a request says otherwise, so every Azure Speech transcription now asks for no profanity filtering. The other transcription providers already return words unmasked by default.
