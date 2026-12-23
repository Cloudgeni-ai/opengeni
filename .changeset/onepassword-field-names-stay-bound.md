---
"@opengeni/vaults-onepassword": patch
---

1Password field names stay as earlier versions listed them, so a saved reference to a field keeps reading that field. This undoes the renaming of fields whose names contain the control characters U+0080 to U+009F.
