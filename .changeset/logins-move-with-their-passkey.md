---
"@opengeni/vaults": minor
"@opengeni/vaults-bitwarden": minor
"@opengeni/core": minor
"@opengeni/api-router": patch
---

A login that holds a passkey now moves to another Bitwarden or Vaultwarden vault together with its passkey, and the original is archived only after the passkey has been read back. Before, the passkey stayed behind on the archived original. A move to a vault that can't keep it is refused before anything is copied.

An agent browser that finds a new passkey both in Private and in the password manager now archives the Private copy, after reading the other one back and giving it the higher sign-in count.
