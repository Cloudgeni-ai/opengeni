---
"@opengeni/db": patch
"@opengeni/react": minor
"@opengeni/react-native": minor
---

When OpenAI blocks an answer part-way, Opengeni now says so, instead of saying that the model is temporarily unavailable. It tries again as before. Products that embed the chat keep the general text unless they turn on `nameProviderBlocks`.
