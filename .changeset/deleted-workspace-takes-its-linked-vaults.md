---
"@opengeni/db": patch
---

A workspace can be deleted again when a member linked an Only me vault through a password manager connection they added there. The deletion now removes that connection, Opengeni's link to the vault and its copy of the item list (migration 2247). Nothing changes in the password manager, and Only me vaults stored in Opengeni stay. Before, the deletion failed.
