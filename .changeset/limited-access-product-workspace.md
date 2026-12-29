---
"@opengeni/api-router": patch
---

Asking for a product's workspace by its external ID with a personal key or connected agent limited to selected workspaces now returns it only when it is one of them, as organization keys already do. Creating a workspace is unchanged, but repeating the call for a workspace the credential created itself now answers 403, because the new workspace isn't one of the selected ones. Use a credential for every workspace if you repeat these calls.
