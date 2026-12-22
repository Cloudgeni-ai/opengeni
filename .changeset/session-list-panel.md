---
"@opengeni/react": minor
---

New entry `@opengeni/react/session-list` with `SessionListPanel`: the web app's chat list (search, projects, pins, unread and running state, rename, archive) for a page that shows its own conversation. The page decides what opening and starting a chat do (`onOpenSession`, `onNewSession`), and every call goes through the client of its `OpenGeniProvider`. Nothing changes for `SessionList`, `OpenGeniChat` or `SessionApp`.
