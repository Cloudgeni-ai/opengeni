---
"@opengeni/contracts": patch
"@opengeni/db": patch
---

An organization API key never gets a permission its creator doesn't hold. When an organization admin who isn't the owner, or an agent or personal key acting as a person, creates an organization key or changes its access, each permission must be one they could give in every shared workspace the key reaches; `secrets:read` and `members:manage` only where they hold them literally, organization powers only when held literally. The 403 names what was withheld. Renaming or narrowing a key still works, existing keys keep their access, and the owner and organization keys are unchanged. A change checked against a stale read of the key's access is refused with 409.
