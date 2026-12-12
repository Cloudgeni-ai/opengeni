---
"@opengeni/browserd": patch
---

Typing with `mode: "keys"` now keeps its 15 ms spacing as the page sees it. Each key event starts 15 ms after the page finished handling the one before, instead of 15 ms after the one before was sent. On a busy machine a page could handle one event late and the next one on time, so a remote-desktop canvas got some keys only a few milliseconds apart and could drop them.
