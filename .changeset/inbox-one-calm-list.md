---
"@opengeni/react": minor
---

The Inbox is one calm list. Repeated notes from the same chat show as one row with a count ("14 notes"), and dismissing or snoozing that row acts on all of its notes. Each note shows two lines, with the full text and its facts one tap away (More). The Inbox settings moved to Preferences, opened from one settings icon on the Inbox page, and the page subtitle is gone. The rail count is unchanged: it still counts each item that needs you, not rows.

- `groupInboxNotes` and `inboxNoteGroupKey` (`@opengeni/react/app/lib/inbox-groups`) group an Inbox list's notes by chat, sender, workspace and urgency, newest first. Questions, approvals, replies, chat-less notices and connection cards stay single rows.
- `PageHeader` has a new optional `actionsInline` prop that keeps its actions on the title row at every width.
