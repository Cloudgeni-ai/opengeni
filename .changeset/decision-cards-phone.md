---
"@opengeni/react": minor
"@opengeni/react-native": minor
---

Decision cards on the phone, shown where a workspace has them on. `@opengeni/react-native/decision-cards` draws the person's stack (`NativeDecisionDeck`): one card at a time, answered with a tap, a swipe or written or spoken words, five seconds to undo, and kept on the phone until it is sent. It needs the peer `react-native-gesture-handler`; other entry points don't. `@opengeni/react/decision-cards-model` holds the store and wording both platforms share, and `@opengeni/react/testing/decision-cards` a fixture for tests.
