---
"@opengeni/react-native": patch
"@opengeni/react": patch
---

`NativeInboxList` rows read more cleanly: a short time ("9m") sits beside the title so it is never cut off, the meta line drops the "Question", "Reply" and "Approval" words that the icon and section already show (VoiceOver still hears them), a reply titled like its chat no longer repeats the title, and the ⋯ button is gone. Long-press, swipe and the VoiceOver actions still open, snooze and remove an item.

The English catalog drops `native.timeline.inbox.moreActionsForTitle`, which only that ⋯ button used.
