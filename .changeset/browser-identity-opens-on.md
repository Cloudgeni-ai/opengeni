---
"@opengeni/contracts": minor
"@opengeni/db": patch
"@opengeni/sdk": minor
"@opengeni/runtime": patch
"@opengeni/react": patch
---

A BrowserIdentity now says where its default saved browser opens, in a new `opensOn` field (`{ platform, architecture }`, or null before anything is saved). Chromium encrypts a profile's sign-ins for the operating system that saved it, so a profile saved on Linux x64 cannot open on a macOS arm64 machine. Agents see `opensOn` in `browser_identity` and in workspace-scope `interaction_discover`, so they can pick a matching placement before they try to open the identity.
