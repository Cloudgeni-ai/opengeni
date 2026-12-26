---
"@opengeni/contracts": minor
"@opengeni/sdk": minor
"@opengeni/db": minor
"@opengeni/api-router": minor
"@opengeni/react": patch
---

A chat list can keep its totals up to date without counting every chat again. `listSessionEntries` (and `GET …/sessions` with `includeTotals`) takes `counts: "all"`, which answers with what each listed chat adds to the totals, and `counts: { after, changed, trees }`, which answers for the named chats alone. `SessionListCountState` from `@opengeni/sdk/session-list-counts` sums the project totals, the Site rows' status counts and each row's `treeStats` from those answers. `treeStats: "children"` leaves that summary off top-level rows, for clients that sum it. Without these options the answers are as before, and a server that doesn't know them answers with totals.

The packaged session list uses this. In a workspace with thousands of chats, a refresh now costs what the changed chats cost. The numbers on a chat with more than 1,000 sub-chats are exact there.
