---
"@opengeni/desktop": patch
---

A recording started from the meeting-detection card, or without asking, is now named in the app's own words instead of always in English. A browser call is named with `untitledMeeting`. A call in a native app uses the new optional `callTitle` word (for example `"{app}-møte"`, where `{app}` is the call's app). An app whose words don't have `callTitle` yet gets its own `untitledMeeting`. With the English words, each app keeps its own name for its calls ("Zoom meeting", "Slack huddle").
