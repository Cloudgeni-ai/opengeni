---
"@opengeni/core": patch
"@opengeni/db": patch
"@opengeni/vaults": patch
"@opengeni/vaults-bitwarden": patch
"@opengeni/vaults-keeper": patch
"@opengeni/vaults-onepassword": patch
---

A connected vault's field keeps its name for as long as the password manager lists it and it is not renamed there, so a saved reference such as `Door/pin` keeps reading the same field when fields with the same name are reordered, deleted or added. Before, each sync numbered such fields by their position, and a reference could silently read another field of the item. A new field with a name already in use takes the next number above the ones in use, and a deleted field's name is not given to a remaining field: a reference to it fails as not found, and saving to it no longer changes another field. Names already stored do not change. This works through the provider's field ids, which 1Password has; Keeper, Proton Pass and Bitwarden have no ids for custom fields, so fields that share a label there are still told apart by their order. Same-named fields with very long titles (over about 110 characters) that contain five or more emoji, or accents stored as a letter plus a combining mark, can still trade names when reordered, and when a title that long ends in a number, a new field with the same title can take the name of any deleted one. Custom vault providers: a field in a write without `externalFieldId` is new and must not change a listed field of the same name. The name of an existing field can differ from the one you list in trailing numbers (`pin (2)` for a field you list as `pin`); do not rename the field for that, unless an in-process write sets `renamed` (HTTP vault hosts are not sent it).
