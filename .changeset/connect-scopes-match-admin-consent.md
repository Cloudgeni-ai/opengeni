---
"@opengeni/api-router": patch
---

A provider sign-in for a built-in integration now asks only for the permissions of the integration being connected and of the integrations already bound to that account (while the workspace still offers them), never for the account's leftover historical grants. Both the sign-in and the Microsoft administrator approval link are cut from the same set of offered integrations, so a sign-in after an administrator approved the link no longer lands on "Need admin approval" again. Microsoft and Google tokens keep reporting every permission the account still holds, so other integrations on the account keep their access.
