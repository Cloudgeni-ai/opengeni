---
"@opengeni/contracts": patch
---

Checking a delegated access token that has been checked before costs about a third of the CPU. An agent sends the same token, several kB of permissions and tool names, with every request of its turn, and each request checks it more than once. Its text is now read once and the signing key is imported once. The signature and the expiry are still checked every time.
