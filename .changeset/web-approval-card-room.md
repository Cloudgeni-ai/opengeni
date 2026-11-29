---
"@opengeni/react": patch
---

An approval card in `SessionConversation` is now as tall as its review, up to all the room above the composer. Before, the approvals, questions and session chrome above the composer were capped at 40% of the conversation column and scrolled as one block, so on a laptop window a five-row card hid its buttons while the chat above it was nearly empty. Now the conversation gives way first. When the card still doesn't fit, only its facts scroll, and its title, buttons and the pager for several approvals stay in view. `ApprovalSurface` fits its card to the height its container gives it the same way.
