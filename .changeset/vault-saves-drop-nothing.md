---
"@opengeni/vaults": patch
"@opengeni/vaults-onepassword": patch
"@opengeni/vaults-keeper": patch
"@opengeni/vaults-bitwarden": patch
"@opengeni/core": patch
---

A save to a connected 1Password, Keeper or Bitwarden vault now stores everything that was changed, or says what it cannot store and saves nothing. Renaming a field and changing its value in one save does both; before, the new name was dropped while the save reported success. When one save changes a field more than once, the last change counts. The name of a built-in field, such as a login's password, belongs to the password manager, so renaming one is refused. A replaced file keeps its name in the password manager, whatever the uploaded file is called. In Keeper, an expiry month that is not 1 to 12 or a year that is not two or four digits is refused, and so is taking away a website that a URL field with a name of its own holds, or an order of websites Keeper would not keep. When the same save adds or removes a website, Keeper can list them in another order. A new Keeper login or note keeps the names of its fields, also of one called like an empty built-in field, and a note its websites. Changing one website or another field leaves the other websites, a Bitwarden address's match rule and a title Opengeni shows in cleaned form as they were. Connected vaults have no place for an expiry date or a chosen primary field, so setting one is refused with `vault_operation_unsupported`, and the web form no longer asks for the date there. Custom vault providers running in Opengeni's process: `renamed` on a field now also covers a change of letter case, and `unchanged` on an update names the parts the caller left alone; HTTP vault hosts are sent neither.
