---
"@opengeni/core": patch
---

`secret_delete` and `secret_move` now accept a passkey item by its name alone. Before, they refused it with `no_primary_field` unless the reference named one of its fields.
