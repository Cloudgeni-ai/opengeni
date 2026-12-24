---
"@opengeni/react": patch
---

A chat that takes its colors from a host page with its own background now uses them in three more places. In a host that compiles the package's source with Tailwind, the fade behind "show more" on a question and the short tint when finished steps fold kept the stock surface color and showed as a patch: darker on a dark page, whiter on a tinted light one. The plate behind a one-color logo kept the stock color on a tinted light page, and on a dark page without a theme marker when compiled with Tailwind. Chats that keep the stock surfaces look the same.
