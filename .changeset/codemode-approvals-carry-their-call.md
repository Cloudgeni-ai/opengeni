---
"@opengeni/react": patch
"@opengeni/react-native": patch
---

A Code Mode call waiting for approval now reaches clients with the call it asks about, like a function call's approval: its `session.requiresAction` entry (and so `projectPendingApprovals`) carries the stored call's `arguments` and the `display` its tool row was created with. A host's `loadReview` can describe the call whichever way the agent made it, and the inbox, notifications and approval cards name the action and its connector instead of the bare tool name. Together the inline arguments of one pause stay within 256 KiB; a call past that keeps `arguments: null` and is described by its saved review, as before.
