---
"@opengeni/api-router": patch
---

Changing settings that hold in every workspace (Microsoft single sign-on, the integration policy, EU-only, the privacy settings and how long chats are kept) needs a credential for every workspace: an API key, personal key or connected agent limited to selected workspaces gets 403, also with organization administration. It can still read what it could read before. Signed-in people and credentials for every workspace are unchanged.
