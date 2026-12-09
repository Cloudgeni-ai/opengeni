---
"@opengeni/react-native": minor
---

`NativeInboxList` rows read more cleanly: a short time ("9m") sits beside the title so it is never cut off, the meta line drops the "Question", "Reply" and "Approval" words that the icon and section already show (VoiceOver still hears them), a reply titled like its chat no longer repeats the title, and the ⋯ button is gone. Long-press, swipe and the VoiceOver actions still open, snooze and remove an item.

`SessionHeaderTitle` takes an optional `frameInset`: the smallest side inset a header uses when its buttons come and go. The title view keeps that width and a wider `sideInset` narrows the title inside it, since iOS doesn't resize a custom title view once shown. The Opengeni app's chat header uses it now that its call button shows only during a call.
