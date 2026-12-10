---
"@opengeni/react-native": patch
---

`NativeInboxList` rows read more cleanly: a short time ("9m") sits beside the title so it is never cut off, the meta line drops the "Question", "Reply" and "Approval" words that the icon and section already show (VoiceOver still hears them), a reply titled like its chat no longer repeats the title, and the ⋯ button is gone from view. Long-press, swipe and the VoiceOver actions still open, snooze and remove an item; on Android a keyboard or D-pad reaches the same actions through a button that shows only while it has focus.
