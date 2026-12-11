---
"@opengeni/contracts": minor
"@opengeni/sdk": minor
"@opengeni/react": minor
"@opengeni/desktop": patch
---

A meeting is named after a calendar event only when it is that meeting. A recording started before an event begins is named once it ends, after the event at least half of it fell in, so a quick call that ended before the next meeting keeps its own name while a meeting joined a few minutes early still gets its event's. A new optional `callApp` on create (`CreateRecordingRequest`, `createRecorder`, `useRecorder` and the desktop bridge's record request) names the app the call is in, such as "Slack"; a calendar event whose links all join other services then never names the meeting. The desktop app sends it for call apps, not browsers. A finalize without `endedAt` now records the end of the recording's audio as its `captureEndedAt`, instead of when the request arrived.
