---
"@opengeni/contracts": minor
"@opengeni/react": patch
"@opengeni/react-native": patch
"@opengeni/sdk": minor
---

A decision card can ask for the person's own words alone (still behind `decisionCardsEnabled`, off by default). Its agent posts `yesLabel: null`, and the card has no yes button, takes no swipe to the right and leads with the field for an answer. Such a card carries `wordsOnly: true`; `yesLabel` stays a string, and a yes to it is refused with 422. A card that asks to connect an account says the reason the agent gave, and no longer that the agent is waiting when it may have finished.
