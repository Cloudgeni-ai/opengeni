---
"@opengeni/vaults": minor
"@opengeni/vaults-bitwarden": minor
"@opengeni/core": minor
---

A login that holds a passkey now moves to another Bitwarden or Vaultwarden vault together with its passkey, and the original is archived only after the passkey has been read back. Before, the passkey stayed behind on the archived original. A move to a vault that can't keep it is refused before anything is copied.
