---
"@opengeni/api-router": patch
"@opengeni/contracts": minor
"@opengeni/db": patch
"@opengeni/runtime": patch
---

A person's own Chrome no longer reads as connected after its computer has gone away, and an agent that can't reach it, or a computer listed on the Connected Machine card, now gets the way to fix it or reach it.

- A Chrome profile is connected only while the computer it is on is connected. A computer that stopped without saying goodbye (turned off, reinstalled, its connection lost) used to leave its profiles "connected" with their tabs, for days, in discovery and in `GET /v1/attached-browsers`. They now read disconnected from when its connection ended, and connected again as soon as it is back; nothing is rewritten. Its bridge shows offline as before.
- A person's own computer that is set up again (a reinstall, or its agent enrolled anew) gets a new enrollment while the old one stays, offline, until they remove it. Its Chrome profile keeps its id, but when it announced itself to the new enrollment it was refused as "already owned by another active enrollment", so it stayed on the old, unreachable machine. It now moves to the new enrollment when the old one is offline and both are the same person's own machines (personal scope, same organization membership). A connected machine, or anyone else's or a workspace machine, keeps its profiles as before. Migration 1886 widens the database guard on that move to match.
- Opening or using a person's Chrome whose profile is disconnected or whose computer is offline now refuses with HTTP 409 and the new error code `attached_browser_unavailable` (added to `ErrorCode` in `@opengeni/contracts`), with a message that says the person reconnects it on that computer. An agent's tool that gets it posts the Chrome setup card and tells the agent so, as it already did when no profile was connected at all. Before, it was a bare `conflict`: "Attached browser machine is unavailable".
- The Connected Machine card's result tells the agent, for each listed computer it can reach now, the placement that opens it (`computer_open` or `browser_open` with `{"kind":"connected_machine","sandboxId":...}`), and that this chat then runs there. A computer set up again under the same name leaves an older entry offline; the result names each such name once, so the agent no longer sees the same computer twice.
