---
"@opengeni/contracts": patch
"@opengeni/sdk": patch
"@opengeni/react": patch
"@opengeni/react-native": patch
"@opengeni/desktop": patch
---

The phone's Inbox now says who an action reaches before you approve it, as the web Inbox does: an email's recipients and subject, a meeting's guests, or the channel. When it can't say who, it offers opening the session instead of Approve. Desktop notifications and the phone's lock screen no longer approve an action that reaches people; they open the session, which shows who. On every device, a change to a meeting that may notify guests it doesn't name now opens the session too. The phone's approval card also shows an event's times as dates in the event's own time zone. In `NativeInboxList`, a `client` without `getToolActionReview` works as before.
