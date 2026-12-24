---
"@opengeni/vaults": patch
"@opengeni/vaults-onepassword": patch
"@opengeni/vaults-keeper": patch
"@opengeni/vaults-bitwarden": patch
"@opengeni/core": patch
---

A save to a connected 1Password, Keeper or Bitwarden vault now stores everything that was changed, or says what it cannot store and saves nothing. Renaming a field and changing its value in one save does both; before, the new name was dropped while the save reported success. The name of a built-in field, such as a login's password, belongs to the password manager, so renaming one is refused. In Keeper, an expiry month or year that would read back empty is refused, and so is taking away a website that a URL field with a name of its own holds. A new Keeper login or note keeps the names of its fields, and a note its websites. Changing one website or another field leaves the other websites, a Bitwarden address's match rule and a title Opengeni shows in cleaned form as they were. Connected vaults have no place for an expiry date or a chosen primary field, so setting one is refused with `vault_operation_unsupported`, and the web form no longer asks for the date there. Custom vault providers running in Opengeni's process: `renamed` on a field now also covers a change of letter case, and `unchanged` on an update names the parts the caller left alone; HTTP vault hosts are sent neither.
