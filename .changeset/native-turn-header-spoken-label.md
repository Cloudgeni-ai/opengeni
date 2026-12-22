---
"@opengeni/react-native": patch
---

Screen readers now read a turn's header in the native timeline as one natural phrase, for example "Waiting, 2m" instead of "Waiting, · 2m 38s". The header gets its own accessibility label with the status, then how long it has lasted, then the rest of the row, joined by commas and without the visual "·" separators; paused, finished, failed and interrupted turns read the same way. The live time in the label moves on once a minute rather than every second, so a screen reader resting on the row is not prompted to re-read it. The row looks the same as before.
