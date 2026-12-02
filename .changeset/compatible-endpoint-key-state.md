---
"@opengeni/contracts": minor
"@opengeni/sdk": minor
"@opengeni/db": patch
---

An organization's OpenAI-compatible endpoint now reports `hasKey`, false when it was connected without an API key. Its page offers Add key instead of Replace key for such an endpoint, and Remove key to stop sending a key (an empty `replaceOrganizationCompatibleEndpointKey`).
