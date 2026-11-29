---
"@opengeni/react-native": patch
---

The composer works at the largest accessibility text sizes. Its toolbar buttons (attach, dictate and any host `ToolbarButton`) have a whole 44 pt touch target around the same 36 pt circle, instead of a 36 pt button whose slop overlapped its neighbour's. On iOS an empty field now takes the lines its placeholder wraps to, so the whole prompt shows at large text sizes instead of its first line; at the default size a one-line placeholder keeps the field one line tall.
