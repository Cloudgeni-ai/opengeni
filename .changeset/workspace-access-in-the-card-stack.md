---
"@opengeni/contracts": patch
"@opengeni/sdk": patch
"@opengeni/react": patch
"@opengeni/react-native": patch
---

A card in the inbox that asks to allow a change now also offers "Allow, and don't ask again in this chat", as the card in the chat does. Undo leaves neither the approval nor the access. Both cards now send one request that does both or neither: `approveWithWorkspaceAccess` in the SDK. The choice shows only when the server offers it, with `workspaceAccess.withApproval`.
