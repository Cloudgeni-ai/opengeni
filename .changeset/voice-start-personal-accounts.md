---
"@opengeni/contracts": patch
"@opengeni/core": patch
"@opengeni/db": patch
---

Starting a voice conversation from the new-chat composer works again when a Your GitHub repository is selected. A realtime session create now accepts the person's connection-account picks instead of failing with "connectionAccounts failed schema validation". They are checked exactly as on a typed create, kept on the session, and used by the creator's first voice call before the chat's first turn, so the repository mounts with that person's GitHub identity. A pick that can no longer be used is left out with its connector, as on a follow-up turn, and never stops the call. A personal-resource attachment still needs a typed first turn.
