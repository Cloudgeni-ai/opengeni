---
"@opengeni/core": patch
"@opengeni/react": minor
"@opengeni/react-native": minor
---

Decision cards on the web and in the desktop app, shown where a workspace has them on. The Inbox is the person's stack: answer with a click, a key, a swipe on a touch screen or written or spoken words, with five seconds to undo. A chat's timeline now says which question the agent asked and which one a message answered; `DecisionCardLinkProvider` and `useOpenDecisionCard` in `@opengeni/react/timeline-model` let a host open the card from there. An empty stack no longer says all is done while an approval or question waits. Choices in a select menu are centred on touch screens.
