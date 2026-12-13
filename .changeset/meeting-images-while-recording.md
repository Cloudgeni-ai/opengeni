---
"@opengeni/react": patch
"@opengeni/sdk": patch
"@opengeni/desktop": patch
---

Add pictures to a meeting from the Meetings list while it records, not only from the meeting's own page: the live recorder now has an Add image button, and pasting a screenshot works there too. In a desktop app, a line under the recording controls names the screenshot shortcut, or offers to turn it on, and Meetings settings has its switch. Any app that records meetings with these components now adds shortcut screenshots taken during a meeting to that meeting, also when the app has no chats; the desktop notification then only says where the screenshot went.
