---
"@opengeni/core": patch
"@opengeni/react": patch
---

Agents see a meeting's images. `meeting_read` puts a line for each image at its moment in the transcript and counts them in the details; with `images: true` it also returns the pictures (at most 8 a call, shrunk to 1,568 pixels) with their window's text. The built-in meeting summary and the "Meeting notes" automation template read with `images: true`, so notes can use what was on screen.
