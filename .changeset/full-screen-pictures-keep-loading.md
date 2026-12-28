---
"@opengeni/react-native": minor
"@opengeni/react": patch
---

Full-screen images in the phone kit no longer stop on a spinner when their signed link has run out. An image shown in a chat, on a decision card, in a meeting or as an agent's output is kept on the phone while the app runs, and the full-screen viewer and Share use that copy, so it opens at once. A link that ran out is replaced by a fresh one. An image that can't load says so and offers to try again. Every image of a message, card or meeting is in the viewer, also when its thumbnail hasn't loaded, so its number is right. Zoomed images are sharp, tall ones zoom until they fill the width, and the viewer turns with the phone. `NativeViewerImage` takes an optional `id` and `link`, `NativeZoomableImage` shows one image in a host's own screen, and `forgetPictures` (from `@opengeni/react-native/expo`) deletes the copies: call it when an account signs out and when the app starts.
