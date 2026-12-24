---
"@opengeni/vaults": patch
"@opengeni/vaults-onepassword": patch
"@opengeni/vaults-protonpass": patch
"@opengeni/vaults-keeper": patch
"@opengeni/vaults-bitwarden": patch
"@opengeni/core": patch
---

Three fixes for connected and hosted vaults. One item with a long title that was cut through an emoji, or with text PostgreSQL cannot store, no longer stops its whole vault from syncing: names are cut on whole characters and the rest is replaced by `�`. Names already mirrored do not change. Saving a public key or fingerprint that does not belong to the private key of a 1Password or Proton Pass SSH key is now refused with the reason, where it used to report success without saving it; the public key of a passphrase-protected PEM key is refused there too, because it cannot be checked. A fingerprint sent together with its private key is still replaced by the key's real one. The web form does not ask for the public key there. And a change to a hosted item that names a field by its id always changes that field, where a field that merely had the given name could be changed instead. A save that renames or removes a field and gives its old name to a new one now keeps both values, where one could be lost while the save reported success; a connected vault refuses the rename case, and the removal case where its provider cannot do it in one save. Changing the `website` field of a Keeper item is now saved, where it reported success without changing anything.
