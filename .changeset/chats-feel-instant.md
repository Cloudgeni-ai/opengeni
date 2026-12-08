---
"@opengeni/sdk": minor
"@opengeni/contracts": minor
"@opengeni/react": minor
"@opengeni/config": patch
---

Chats feel instant. The first message in a new chat shows as soon as it is sent, and the header no longer says "Done" while Pause still shows. Hovering a chat in the list prefetches its details and latest messages, so it opens faster. Uploads can record a pasted text's line count (`pastedText: { lines }`), which file reads return. GPT and Grok models no longer have a short label, so the model chip shows the full name instead of "6 Luna". `useFileAttachments().addFiles` accepts `{ pastedText }`. `productShortLabelForModelId` in `@opengeni/config` is deprecated; the catalog no longer uses it.
