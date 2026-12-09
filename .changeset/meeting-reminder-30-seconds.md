---
"@opengeni/desktop": patch
"@opengeni/sdk": patch
---

The desktop app's reminder to join a calendar meeting now shows 30 seconds before the meeting starts, instead of up to a minute early. It shows on time: a reminder due between the app's periodic checks gets its own timer, so it is never early or late by a check. It still stays up until five minutes after the start. Which meeting a recording belongs to, and how often the calendar is read just before a meeting, are unchanged.
