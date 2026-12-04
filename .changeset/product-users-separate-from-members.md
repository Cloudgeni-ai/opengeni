---
"@opengeni/api-router": minor
"@opengeni/contracts": minor
"@opengeni/db": minor
"@opengeni/sdk": minor
"@opengeni/react": patch
---

A product's end users are no longer listed as organization members. The users an embedding product manages through the API (`external_user:` subjects from `asUser` or an external member add) keep their organization membership for their workspaces and lifecycle, but `GET /v1/organizations/:organizationId/members` now leaves them out (migration 1716), so the People and Console Members pages show only people and invitations, and its 1000-member bound no longer counts them. Seats, member names and people pickers already counted people only; the workspace access picker, the machine owner picker and the inbox's shared-workspace check now do too.

Owners and admins find them on a new Product users tab, shown once the organization has any: one page at a time from `GET /v1/organizations/:organizationId/product-users` (`listOrganizationProductUsers` in the SDK), ordered by the product's source and then name, with search over name, email, the product's id and source. Each row shows the name the product sent, else its email or id, the product's source and the user's shared workspaces, and can be suspended, restored or removed through the existing member update. A user whose label write failed is still named by their identity. Existing memberships need no backfill: the subject decides.
