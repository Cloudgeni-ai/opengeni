---
"@opengeni/react": patch
"@opengeni/react-native": patch
---

Decision cards on the phone can ask for a permission before an answer leaves (`permission` on the deck): Not now leaves the card and the person's words as they were, and allowing it sends the answer just as it was pressed (`hold` on the store settles it at the press). `onDecide`, `onApproveEdited` and a question card's `onSubmit` may resolve `false` for "nothing was sent", which keeps the card open. An approval the server refuses in a conversation now says why and waits for another press, instead of standing as approved.
