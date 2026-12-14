---
"@opengeni/desktop": minor
"@opengeni/api-router": patch
"@opengeni/contracts": patch
"@opengeni/sdk": patch
---

Desktop meeting cards wait for the person. The "Join and start recording" reminder now stays until 15 minutes after the meeting starts (or until it ends, if sooner) instead of 5, and its line keeps time ("Started 4 min ago"), growing the card if the line wraps. It is no longer lost when the active account switches and back, or when the previous call's "Meeting over?" question briefly takes its place; it comes back once that question is answered, unless a call has taken the microphone again. While it waits it follows the calendar: Join opens the meeting's current link, and a renamed meeting's card shows the new name. The card asks the system to keep it out of screen shares (some macOS capture apps still show it), and names a private meeting only "Private meeting". `listUpcomingMeetings` lists meetings that started up to 15 minutes ago (was 5), and with `complete: false` says which calendars couldn't be read in time (`unread`, matching each meeting's new `source`), so a moved meeting's old entry from a calendar that was read goes, even with two accounts on one service; a desktop app reading an older server still loses the card 5 minutes in, as before.

The app no longer asks "Meeting over?" from the calendar alone while the call still holds the microphone: it asks only once the calendar meeting has ended and nobody else has been heard on the computer's audio for 15 minutes (`QUIET_CALL_MS`), and takes the question back if someone is heard again. That silence is read through the new `MeetingDetection` option `audioQuietSince`: an app embedding `@opengeni/desktop` that doesn't pass it (or records no computer audio) never gets this calendar question. Asking when the call app lets go of the microphone, and the automatic stop after 10 minutes unanswered, are unchanged.
