---
"@opengeni/api-router": patch
"@opengeni/db": patch
"@opengeni/react": patch
---

An organization whose Free credit an automatic signup check put on hold can now lift the hold itself: its owner enters the number of a credit or debit card, without a charge. Apple Pay, Google Pay and Link don't lift the hold. The setting is off until an operator turns it on with `promotion-decisions.ts --card-clears-holds on` (migration 2161). Each card and each person lifts the hold of one organization, and farm signals, denials and operator decisions still need a review. Adding a card is now limited to 15 started or declined attempts a day for an organization and for a person, and 60 declined cards a day from one network address. Subscribe the Stripe webhook endpoint to `setup_intent.setup_failed` so that declined cards count.
