---
"@opengeni/api-router": minor
"@opengeni/observability": patch
"@opengeni/runtime": patch
---

In a private chat with full access, an agent can go through its person's whole stack of decision cards: `decision_card` takes `workspaceId` to list the cards in their other workspaces, or all of them in one order, change a priority there and pass on an answer they gave. It reaches only what that person can open. Decision cards are still off by default, and without `workspaceId` the tool works as before.
