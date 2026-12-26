---
"@opengeni/contracts": minor
"@opengeni/sdk": minor
"@opengeni/react": minor
"@opengeni/react-native": minor
---

Full access in a chat's own workspace can be given from the approval card with "Allow, and don't ask again in this workspace", or from the start to every chat a person starts in a workspace (`getSessionAccessDefault`, `updateSessionAccessDefault`). When full access with a time limit runs out, the chat says so to the person who gave it, and `getSessionAdminAccess` returns it as `ended`.
