---
"@opengeni/api-router": minor
"@opengeni/contracts": minor
"@opengeni/db": patch
"@opengeni/sdk": minor
---

The workspace list can be read in pages. `GET /v1/workspaces?view=page&limit=&cursor=` returns `{ workspaces, nextCursor }` with at most `limit` workspaces (default 100; a limit above 200 returns 200), newest first, and reads only that page's workspaces, so the request no longer grows with how many workspaces the caller has. A `limit` or `cursor` alone also selects the page view. Without any of them the route still returns the complete array.

- SDK: `listWorkspacesPage({ limit, cursor })` returns one page. `listWorkspaces()` now reads every page; against an older API (also one answering part way through a rolling deploy) it accepts the historical array as the whole list.
- `WorkspaceListPage` is exported from `@opengeni/contracts` and `@opengeni/sdk`.
- Database: rolling migrations 1893 (a concurrent index on workspaces by organization and creation time) and 1894 (`opengeni_private.list_organization_workspace_page_v1`, created without a runtime grant). Until a later release grants it, an organization key's pages each read the organization's workspace inventory.
