---
"@opengeni/contracts": minor
"@opengeni/core": minor
"@opengeni/db": minor
"@opengeni/sdk": minor
"@opengeni/react": patch
"@opengeni/api-router": minor
---

Chats and schedules now follow what the person they work for may do in the workspace. A chat still keeps the tools and permissions it started with, but each call is checked against that person's access at that moment, so narrowing someone's access applies to the next call of their running chats and the next run of their schedules. Child chats and schedules an agent makes follow the person in the same way, also when access is given back. Someone who was removed from the workspace, or suspended or offboarded by the organization, holds nothing. A refused call does nothing and says that a workspace admin can change it. Turns that work for no person (API keys, services, unlinked Slack or Teams people, public Site visitors) keep the chat's own permissions, and so do external users who hold exactly one of the SDK's two default permission lists. Such a user can therefore still do whatever the chat's own permissions allow, for example change shared secrets in a chat that holds `secrets:write`. To limit them, give them a list of your own with `memberPermissions` or `updateExternalWorkspaceMember`.

A new permission, `secrets:personal`, lets a member save, change, move and delete their own Only me logins without being able to change shared ones; `secrets:write` includes it. `connections:personal` now also lets a person rename, renew and remove their own connections, and save their own OAuth connection through `POST /connections`. Custom member permissions may hold `secrets:use`, `secrets:personal` and `connections:personal`. Nobody's stored permissions change.

API keys, MCP connections and trusted issuers now store only the permissions that were chosen, without `connections:personal` or `secrets:personal` when a broader permission already includes them, and a permission name from a newer release is ignored when they are read. A key saved during a rollout therefore no longer breaks the key list of an older release.
