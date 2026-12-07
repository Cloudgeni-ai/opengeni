---
"@opengeni/contracts": patch
"@opengeni/core": patch
"@opengeni/db": patch
"@opengeni/sdk": patch
---

An organization API key never gets a permission its creator doesn't hold. When an organization admin who isn't the owner, or an agent or personal key acting as such a person, creates an organization key or changes its access, each permission must be one they could give wherever the key reaches. A key for every workspace also reaches workspaces created later, so it gets only what they can give in any workspace: `secrets:read` and `members:manage` need selected workspaces where they hold them, and an agent attempt token, which works in one workspace, can't mint keys for every workspace. Organization powers count only when held in their own organization grant, and an agent or personal key stays within its access setting. The 403 names what was withheld and what to do. Renaming or narrowing a key still works, existing keys keep their access, and the owner (including agents acting with the owner's administration) and organization keys are unchanged. A change checked against a stale read of the key's access, or after its service account became an admin, is refused with 409. The Create API key form shows what an admin can't give, and Full member access leaves it out. Recorded as a security exception in docs/design/api-compatibility-policy.md#exception-log.
