---
"@opengeni/api-router": minor
"@opengeni/contracts": minor
"@opengeni/core": minor
"@opengeni/db": minor
"@opengeni/sdk": minor
---

Decision cards (still behind `decisionCardsEnabled`, off by default) are ordered by a priority from 5 (being lost right now) to 1 (good to know), then by nearest deadline, then by age. `client.updateDecisionCard()` takes `priority`, and the person's own choice stays. Agents see only the cards of their own workspace, and can change the priority of any of them for their person with a reason the card returns as `priorityReason`. A phone alerts for a decision with priority 5 or 4. `place` is deprecated and sets the priority it now means; the keeper in `decision-card-settings` is still stored but does nothing. Adds migration 2231.
