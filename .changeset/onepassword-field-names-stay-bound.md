---
"@opengeni/vaults-onepassword": patch
---

1Password item and field names stay exactly as before, also for names that contain the control characters U+0080 to U+009F, so a saved reference keeps reading the same item and field.
