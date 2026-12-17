---
"@opengeni/react-native": patch
---

The timeline keeps the reader's place when a row they touched grows, even if session events that show nothing new arrive before it grows (for example, status updates while a host card loads more rows after a tap). Only a new row, more streamed text, or a step's changed status or output re-enables following the answer.
