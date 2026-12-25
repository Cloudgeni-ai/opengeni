---
"@opengeni/vaults": minor
"@opengeni/vaults-bitwarden": minor
"@opengeni/browserd": patch
"@opengeni/core": minor
"@opengeni/contracts": minor
"@opengeni/sdk": minor
---

New passkeys go to the connected vault you chose for new secrets. When a page in an agent's browser registers a passkey and that vault is Bitwarden or Vaultwarden, the passkey is saved on the matching login there, or on a new one, and also signs in from Bitwarden's own apps and extension. If the vault can't take it, the passkey is kept in Private, and the agent and the item's page say why. An existing passkey can be moved from an Opengeni vault to Bitwarden or Vaultwarden with the same credential, account and sign-in count.
