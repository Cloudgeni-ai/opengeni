---
"@opengeni/contracts": minor
"@opengeni/sdk": minor
"@opengeni/react": minor
"@opengeni/desktop": patch
---

A meeting is named after a calendar event only when it is that meeting. A recording started before an event begins is named once it ends, after the event at least half of it fell in, so a quick call that ended before the next meeting keeps its own name while a meeting joined a few minutes early still gets its event's. A new optional `callApp` on create (`CreateRecordingRequest`, `createRecorder`, `useRecorder` and the desktop bridge's record request) names the app the call is in, such as "Slack"; a calendar event whose link joins another service then never names the meeting. The desktop app sends it for call apps, not browsers. Opengeni keeps it in the recording's `metadata.callApp`.
