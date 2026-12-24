---
"@opengeni/api-router": minor
"@opengeni/contracts": minor
"@opengeni/core": minor
"@opengeni/db": minor
"@opengeni/sdk": minor
---

The stack of decision cards (still behind `decisionCardsEnabled`, off by default) can hold everything that waits on the person: questions a turn waits on, tool approvals, accounts to connect and paused goals. `listDecisionCards({ requests: true })` returns them among the cards in the same order, each with `card.request` set; without the option the list is as before. They are answered through their chat as always, and `updateDecisionCard` also puts one away or changes its priority. In workspaces with decision cards on, a question, an approval or an account to connect alerts phones at priority 4 and 5, and at 3 (the default) while the person has written, answered or approved something in that chat within 30 minutes. Adds migration 2234.
