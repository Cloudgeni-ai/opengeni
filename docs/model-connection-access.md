# Model connection access

Model access is configured on each connected Codex or SuperGrok subscription,
or workspace/organization Gateway or OpenRouter connection. The connection's
nullable model allowlist uses exact public model IDs. `null` permits supported
current and future models; `[]` disables all turn models on that connection.
The existing workspace model policy remains an additional ceiling.

Organization administrators may assign each connection to all shared workspaces
or selected shared workspaces. Every organization connection, subscription or
API key, also has a separate Personal workspaces switch (API keys since
migration 1094, which also normalized their stored switch to the reach shown
before: on for every workspace, off for a selected list). Organization administration does not reveal individual
Personal workspaces or grant access to their contents. An organization gateway
key follows the same rules: it reaches a Personal workspace only through its
Personal workspaces switch. Existing connections default to their
previous reach and unrestricted models.

Migration `0424_model_connection_access.sql` adds policy columns to the existing
credential rows. Restrictive SELECT policies enforce organization workspace
assignment in addition to existing FORCE-RLS tenant and subject policies. The
update guard prevents a workspace caller from changing inherited policies.
Updates require an independent compare-and-set version and record the actor and
time without changing the token or API-key revision. Key replacement and
subscription reconnection retain the connection's policy. Organization subscription
policy writes enter through `updateModelConnectionAccess` in `packages/db/src/subscriptions/model-restrictions.ts`,
which preserves each provider's pool lock order and commits capacity-waiter wakes
with the policy update. Restoring shared or Personal-workspace access therefore
rechecks queued turns promptly; failed compare-and-set writes and rollbacks emit
no wake. The inventory and wake targets remain internal.

Canonical storage helpers are `packages/db/src/model-connection-access.ts` and
`packages/db/src/workspace-model-connection-access.ts`. The metadata-only
GET/PUT routes are `/v1/{organizations|workspaces}/:scopeId/model-connections/:kind/:connectionId/access`.
Organization administration requires the existing verified browser administrator;
private SuperGrok policy management requires its owning managed browser human.

A workspace's own Codex, SuperGrok or Claude subscription can also serve other
shared workspaces and stays that workspace's (D-52 in
`docs/subscription-accounts.md`). On its workspace route, `allowedWorkspaces`
lists every workspace it serves, its own always included, and `workspaces` offers
the shared workspaces the caller administers plus the ones it already serves.
Adding a workspace the caller doesn't administer is a 403; people, Personal
workspaces and `moveToOrganization` are a 422 there. On the organization route,
choosing every shared workspace, Personal workspaces or people for such an account
needs `moveToOrganization: true` (otherwise 422), which makes it the
organization's. `DELETE` on the workspace route removes another workspace's own
account from that workspace: 204 when removed, 404 when it isn't shared there.

The workspace catalog intersects connection model permissions with the workspace
policy. Rotation-off catalogs use the effective active subscription; rotating
pools combine permissions from eligible subscriptions. An assigned paused or
unhealthy default remains selected when rotation is off, so disabling rotation
never silently changes the billed account. Codex and SuperGrok allocation filter
accounts by the requested model. The workspace catalog and automatic new-session
defaults also intersect Codex definitions with live `/codex/models` support on
every permitted serving account. A successful catalog omitting a model makes that
choice unavailable; a catalog read failure never proves support. Catalog probes
use the shared refreshing token resolver and cache public model support briefly
per workspace and returned credential revision. The browser, automatic defaults,
and agent model list share these observations.
The worker checks the exact selected connection again before model execution,
including pins and recovered leases. Workspace Gateway and OpenRouter key loading
also checks the exact credential ID. Their catalog and startup checks follow the
same canonical connection order, so permissive legacy duplicates cannot widen
the selected connection’s policy. Restrictions apply at turn startup; they do
not cancel an already-running model call. Media, transcription, and realtime
capabilities retain their separate policies. A default outside a workspace's
assigned organization pool resolves to the first eligible assigned account,
without changing the organization default. Policy never authorizes a fallback
to a different provider or payment source.

In the web app every model setting lives on Organization settings > Models
(`apps/web/src/components/models/organization-models-section.tsx`); a
workspace's old Settings > Models URL opens that workspace's page there. The
page lists every account that pays (credits, the organization's accounts tagged
"Everyone in <organization>" or "Selected workspaces", and each workspace's own
accounts tagged "<workspace> only"), then every workspace with its default
model and Allowed models, each opening that workspace's model page, which lists
the accounts the workspace uses ("Shared by <organization>" when the viewer
can't read the policy, "Only you" for a private SuperGrok account). Owners and
admins see everything; a workspace admin who isn't one sees the workspaces they
administer and, read-only, the accounts those use; a member sees only their own
Personal workspace and, read-only, the accounts it can use. Only organization
owners and admins add accounts; they connect organization accounts:
the connect step asks which workspaces can use it, every workspace by default
or "Only selected workspaces" (shared workspaces plus one all-or-nothing
"Personal workspaces" choice), and saves that as the account's "Available in" right after connecting
(`apps/web/src/components/models/connect-audience.tsx`; the connect routes
take no policy, so it is a second request). Owning an account by one
workspace is not a choice on that step, because it would read the same as
"Only selected workspaces" with that workspace ticked; it is offered only where
it is needed, explained there: Codex Apps (they need an account owned by the
workspace), redeeming Codex usage limit resets, or an API key a team (or
one person, in their Personal workspace) pays for with its own key.
Anyone else who can change a workspace's own account may sign it in again or
replace its key, but not add one. Owners and admins also see the organization's accounts
that don't reach this workspace, muted with the reason. Each account's own
page carries "Available in" and "Models it can serve"
(`apps/web/src/components/connection-access-settings.tsx`), edited on a form
page. In a workspace the per-account model list shows only once an account is
limited; the workspace-wide "Allowed models" row (the workspace policy) is the
main control and lists ready models only.
