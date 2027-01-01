---
"@opengeni/config": minor
"@opengeni/contracts": minor
"@opengeni/core": minor
"@opengeni/db": minor
"@opengeni/react": minor
"@opengeni/runtime": minor
"@opengeni/sdk": minor
---

A person can connect one or more of their own Cursor accounts in Models settings and run chats on Cursor's Composer models. Opengeni picks among their accounts, and a chat waits or moves to another of their accounts when one reaches its limit. Models settings also show what is left of the month on each account, or "Unknown" when it can't be read. That number comes from an address Cursor doesn't document, so it never decides which account is used. Nobody else can use the accounts, and a Cursor chat never falls back to another provider. Off by default: it needs a private engine service that runs Cursor's own software.
