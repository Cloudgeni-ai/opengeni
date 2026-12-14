---
"@opengeni/db": patch
"@opengeni/react": patch
---

A chat waiting on an approval or a question now says what it needs, from its card. `waitingOn.reason` carries the first waiting approval's card title (or the question's prompt), so the session list's hover card shows it. While the card is scrolled out of view, the composer status row leads with "Needs your approval" and that title; tapping it shows the card. `SessionChrome` takes an optional `needsYou` prop (`SessionChromeNeedsYou`). A pause's approvals carry their card's title in `display.title`, so the inbox item and phone push say what the card asks. Each approval sends at most one phone push: pausing again for the same approvals no longer pushes them again.
