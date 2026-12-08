---
"@opengeni/api-router": minor
"@opengeni/contracts": minor
"@opengeni/db": patch
"@opengeni/sdk": minor
---

The workspace list can be read in pages. `GET /v1/workspaces?view=page&limit=&cursor=` returns `{ workspaces, nextCursor }` with at most `limit` workspaces (1 to 200, default 100), newest first, and reads only that page's workspaces, so the request no longer grows with how many workspaces the caller has. Without `view=page` the route still returns the complete array.

- SDK: `listWorkspacesPage({ limit, cursor })` returns one page. `listWorkspaces()` now reads every page; against an older API it accepts the historical array as the whole list.
- `WorkspaceListPage` is exported from `@opengeni/contracts` and `@opengeni/sdk`.
