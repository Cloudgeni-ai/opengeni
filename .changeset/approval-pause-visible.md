---
"@opengeni/db": patch
"@opengeni/react": patch
---

A chat waiting on an approval or a question now says what it needs, from its card. `waitingOn.reason` carries the first waiting approval's card title (or the question's prompt), so the session list's hover card shows it. The composer status row leads with "Needs your approval" and that title; tapping it shows the card. `SessionChrome` takes an optional `needsYou` prop (`SessionChromeNeedsYou`). Each approval sends at most one phone push: pausing again for the same approvals no longer pushes them again.
