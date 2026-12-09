---
"@opengeni/react": minor
"@opengeni/react-native": minor
---

The phone app's chat search finds sub-agent chats, as ⌘K does on the web: matching sub-agent chats in this workspace list below the chats, each saying which chat it is in ("in Release lead"), and archived chats are found too. Opening a sub-agent chat shows a link back to the chat it belongs to.

- New `@opengeni/react/chat-search`: the chat search the web command menu and the phone app share. It has the server searches (`chatSearchRequests`, `useServerChatSearch`), the parent read (`chatParentPageOptions`) and the ranking (`scoreChatSearch`, `pickChatSearchResults`, `listsAsTopLevel`).
- `SessionRow` in `@opengeni/react-native/timeline` takes `parentTitle`, and `SessionRowList` takes `parentTitleOf`. An archived chat's row says "Archived" instead of when it last changed.
