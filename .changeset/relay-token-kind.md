---
"@opengeni/contracts": patch
---

Relay stream and producer tokens now carry their kind inside the signed payload, and each verifier accepts only its own kind. Tokens signed before this change stay valid until they expire.
