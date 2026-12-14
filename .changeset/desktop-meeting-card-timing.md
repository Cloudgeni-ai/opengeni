---
"@opengeni/desktop": minor
"@opengeni/api-router": patch
"@opengeni/contracts": patch
"@opengeni/sdk": patch
---

Desktop meeting cards wait for the person. The "Join and start recording" reminder now stays until 15 minutes after the meeting starts (or until it ends, if sooner) instead of 5, and its line keeps time ("Started 4 min ago"). It is no longer lost when the active account switches and back, or when the previous call's "Meeting over?" question briefly takes its place; it comes back once that question is answered. `listUpcomingMeetings` lists meetings that started up to 15 minutes ago (was 5). The app no longer asks "Meeting over?" from the calendar alone while the call still holds the microphone: it asks only once the calendar meeting has ended and nobody else has been heard on the computer's audio for 15 minutes (`QUIET_CALL_MS`), read through the new `audioQuietSince` option. Asking when the call app lets go of the microphone, and the automatic stop after 10 minutes unanswered, are unchanged.
