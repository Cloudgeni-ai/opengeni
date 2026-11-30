---
"@opengeni/react-native": patch
"@opengeni/react": patch
---

Fix the last layout problems at large text sizes in the native chat.

- A long sent message is no longer cut mid-word on its last visible line. The collapsed bubble's
  clip measured its text against the clip's height, so the text was laid out too short and drawn
  squeezed. The text now keeps its own height inside the clip, and the collapse is re-decided
  when the text size changes.
- A failed row's status dot grows with the text, and the chip's text wraps within the row instead
  of running past its edge.
- The model level marks are hidden when the chat is off the levels or only one level can be
  picked (native and web), where a lone grey mark read as a stray dot.
- A message's time is back where it was at the default size; the footer's wrapping line is
  centred in its 44 pt row.
