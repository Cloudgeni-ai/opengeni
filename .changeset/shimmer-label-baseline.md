---
"@opengeni/react": patch
---

Keep a running status label such as "Working" on the same baseline as the rest of its line in Safari and WebKit web views. The label's highlight sweep is now clipped with `clip-path` instead of `overflow: clip`, which made WebKit lift the label about 5px above the text after it.
