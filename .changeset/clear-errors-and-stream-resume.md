---
"@opengeni/sdk": patch
"@opengeni/contracts": patch
"@opengeni/core": patch
"@opengeni/db": patch
"@opengeni/observability": patch
"@opengeni/ogtool": patch
"@opengeni/react": patch
---

Bad input is a clear 4xx error instead of a server error: malformed URLs, numbers out of range, broken Unicode, empty JSON bodies, and names taken by a simultaneous request. A reconnecting event stream resumes from the last event it received even when its URL still carries an older `after`, and a stream whose catch-up callback fails closes its connection. Workspace event streams now call `onOpen`, as session streams do, and an invalid body on the API key and service account routes returns the standard error envelope (still a 400). In React, a goal pause, resume or clear that finishes after the person switched conversations no longer changes the goal shown for the new one.
