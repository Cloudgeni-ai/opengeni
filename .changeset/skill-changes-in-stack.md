---
"@opengeni/contracts": minor
"@opengeni/sdk": minor
"@opengeni/db": patch
"@opengeni/core": patch
"@opengeni/api-router": patch
"@opengeni/react": minor
"@opengeni/react-native": minor
---

With decision cards on, a Skill change an agent made for you, which waits for your approval, now stands in your stack beside questions and approvals. The card shows what changes, and one press saves or declines it there, in the chat or in Knowledge > Review. It is marked "No hurry" and sends no alert. `listDecisionCards({ requests: true, skillChanges: true })` returns them with `card.request.skill`; clients that don't ask get none.
