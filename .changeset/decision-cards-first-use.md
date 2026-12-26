---
"@opengeni/contracts": minor
"@opengeni/react": patch
"@opengeni/react-native": minor
"@opengeni/sdk": minor
---

Decision cards after their first use (still behind `decisionCardsEnabled`, off by default). Picking a choice far down a question's card no longer makes the card jump and hide its buttons, and a scrolled question or approval ends at a line under the chat's name. A choice's `preview` stands in full on a card; in a chat it still scrolls in its own box. The button that answers with a choice says the choice's own words. A swipe to the right, or the arrow key, answers with a choice only once that choice has been on screen; until then it brings the choices into view. "Send answer" on a card stays off until something is picked or written. Where several may be picked and none has to be, it says "None of these" until then and sends that. The list shows a card's text without its heading and quote marks. An unread time-sensitive note shows its title above the cards instead of "New updates", through `inboxUrgentNote` in the SDK and `nativeInboxUrgentTitle` in the React Native timeline.
