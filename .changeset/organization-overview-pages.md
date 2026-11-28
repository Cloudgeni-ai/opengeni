---
"@opengeni/sdk": minor
"@opengeni/contracts": minor
"@opengeni/react": minor
---

The organization administration overview works for organizations of any size. `GET /v1/organizations/:organizationId/overview` now returns `workspaceCount` and one page of shared workspaces (at most 200, `nextCursor` for the next page, `query` to search by name, `limit: 0` for the summary only), each with `memberCount` and one page of its access roster (`memberLimit`, `membersNextCursor`). The new `GET /v1/organizations/:organizationId/workspaces/:workspaceId` (SDK `getOrganizationWorkspace`) reads one shared workspace and pages its roster. Members list entries add `sharedWorkspaceCount` and preview at most 50 workspaces. Previously an organization with more than 500 shared workspaces got a 500 from the overview and from every route that checks organization administration; a size refusal that remains is a classified 422. The Workspaces and People pages page through workspaces, search them on the server, and open any workspace by id. `deleteOrganizationWorkspaceWithReconciliation` now confirms a deletion by reading the workspace itself, so its client needs `getOrganizationWorkspace`.
