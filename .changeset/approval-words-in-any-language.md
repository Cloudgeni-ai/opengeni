---
"@opengeni/react": patch
"@opengeni/capabilities": patch
"@opengeni/runtime": patch
---

What a Gmail action is called ("Delete email draft", "Move 3 messages to Trash") can now be translated with the `toolActionReview.title.*` messages. They are used on the approval card, for the action's step in the chat and in the line after an answer, also in older chats. The item count when Details has several pages is translatable too, with `toolActionReview.itemsOfTotal`. A title a product gives its own words with `toolAction.<toolName>.title` still wins, and the English text is unchanged.

An approval card for an email with several senders now lists all their addresses, not only the first. Moving or copying an Outlook email with two destinations in one request no longer names only one of them: the card says that the folder couldn't be read.
