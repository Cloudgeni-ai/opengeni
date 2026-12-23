---
"@opengeni/db": patch
---

When a provider can't refresh a connected account's token in the last minute before it expires, the token is used until it really expires instead of failing the call and asking the person to sign in again.
