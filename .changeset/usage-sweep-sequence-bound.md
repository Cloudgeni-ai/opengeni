---
"@opengeni/db": patch
---

The usage sweep at the end of a session's work no longer skips a model response at the start of its 24-hour window. An event's creation time can be earlier than that of an event with a lower sequence, so a sweep whose mark is before the window now starts at the window's lowest sequence, read by time, instead of the sequence of its earliest event.
