---
"@opengeni/react-native": patch
---

The native timeline no longer scrolls when a row the reader touched changes its own height. Tapping inside a host-rendered card at the end of the conversation (which then shows a placeholder and its rows) used to follow the end on every content-size change, so the card jumped up under the top bar. The reader's place is now kept until something new arrives or they follow again; streaming, new messages and late layout nobody touched still follow as before.
