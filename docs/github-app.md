# GitHub App workspace bindings

Opengeni uses a GitHub App for repository discovery and short-lived,
repository-scoped Git credentials. App server configuration and workspace
authority are separate facts: configured App credentials do not make a
workspace binding healthy.

This workspace-owned bot/install path is independent from the exact-user
personal OAuth path in [`personal-github.md`](personal-github.md). The personal
path uses a separate per-environment OAuth App, callback, encrypted Connection,
and GitHub user identity. Neither credential may satisfy the other's authority
checks.

## Status contract

`GET /v1/workspaces/:workspaceId/github/app` and the
`github_connect_link` MCP tool report one of:

- `disabled`: the server is missing required GitHub App credentials.
- `unbound`: the App is configured, but the workspace has no audited binding
  whose installation is currently verified active by GitHub.
- `bound`: at least one audited workspace binding is currently active.

The same response carries `mentionHandle`: what a pull request or issue
comment writes to mention the App (`@<slug>`), or null when the App is not
configured. It is public, so platform deployments return it while `appSlug`
stays null there. GitHub neither suggests nor links an App's handle, so the
agent pages show it wherever a trigger waits for a mention
([agents.md](agents.md)).

Stored rows remain visible for audit and unlink with lifecycle `active`,
`suspended`, `deleted`, or `unverified`. Only `active` rows can enumerate
repositories. Provider failure, malformed provider identity, or a legacy row
without an authority receipt is `unverified`, never healthy.

Chat setup uses the provider-neutral capability discovery and human authorization
card flow described in [MCP surfaces](mcp-surfaces.md). `github_connect_link`
remains a status/manager-link tool; reading status never posts a setup card.
It always returns `settingsUrl` when GitHub is configured: the console link to
the workspace's GitHub settings, where an admin chooses **Install on another
account**. The agent gives it when its own grant cannot mint `installUrl`.

`github_connect_link` also reports the caller's personal identity ("Your GitHub",
see [Personal GitHub connections](personal-github.md)) in a `personal` field:

```json
{
  "enabled": true,
  "connected": true,
  "status": "connected",
  "login": "octocat",
  "repositoryCount": 3,
  "connectUrl": null,
  "manageUrl": "https://app.example/workspaces/<id>/plugins?open=integration%3Agithub&github=personal",
  "workflowAccess": false,
  "workflowAccessUrl": "https://app.example/workspaces/<id>/plugins?open=integration%3Agithub&github=personal&githubAccess=workflow"
}
```

`status` is `disabled`, `not_connected` (a revoked connection counts as not
connected), `connected`, `needs_reconnect` or `unknown` (no initiating person,
no `connections:read`, or a failed read; `connected` is then `null`). For an
agent attempt the person is the attempt's initiating human (never the session
creator), with the permissions frozen when they sent the message, falling back
to their current workspace grant; service and API-key callers have no person.
`connectUrl` and `manageUrl` need `connections:write` and open the web console
(`OPENGENI_WEB_BASE_URL` when set); the App `installUrl`/`linkUrl` still need
`github:manage`. `workflowAccess` says whether pushes may change workflow
files; `workflowAccessUrl` (same permission, and only when the deployment asks
for `workflow`) opens the one reconnect that adds it. The field carries no token, and a failed personal read never
hides the App status. With personal sign-in disabled, the tool description and
setup guidance don't mention Your GitHub.

## Owner-authority flow

Creating the App and binding an installation are distinct operations. A caller
with `github:manage` receives a signed, ten-minute browser handoff and first
authorizes the App as a GitHub user. Opengeni discovers existing installations
visible to that user, but retains only exact personal-account ownership or live
active organization-owner membership. Any retained installation produces an
owner-only chooser that also offers installing the App on another account; none
enters GitHub's new installation UI directly. This lets an existing installation
connect without preventing the owner from adding a different personal account or
organization, and does not depend on GitHub's Configure page to return Opengeni
state.

In the native Connect dialog, **Continue** on an account selection opens the
next authorization stage directly in an isolated popup. A new installation's
callback redirects that same popup to the committed owner-authorization stage;
it does not require another **Authorize connection** click. The original dialog
polls the durable attempt and refreshes repository state only after completion.
Blocked popups leave the selection uncommitted so the user can retry.

Each owner sign-in in this dialog must finish in the browser that started it, or
in a browser signed in to Opengeni as the same person when it was started from
the desktop app or a native client (see "OAuth states are bound to the browser
that started them" in `docs/integrations-design.md`). Starts by API keys and
host products are not bound.

The selected installation then receives a second, exact fresh GitHub user
authorization immediately before binding. The second pass is deliberate: no
GitHub user token is persisted between discovery and selection, and authority is
revalidated near the durable commit. For a new installation, `install` and
`update` advance to this exact authorization. `setup_action=request` is only a
pending organization-policy request and never creates a binding. The exact
callback verifies:

1. the exact authenticated GitHub user, live App installation, installation
   account, suspension state, and current installation repositories;
2. one of the provider-supported authority cases below; organization ownership
   is queried again after repository enumeration, immediately before the proof
   is handed to the durable bind, and any revocation or unavailable recheck
   fails closed; and
3. the exact Opengeni account, workspace, managing subject, signed-state nonce,
   installation ID, immutable GitHub account ID, GitHub actor ID, and explicit
   repository IDs committed by one transaction.

The transaction accepts proof for at most ten minutes, checks the database clock
before and after all writes, and consumes the nonce globally once. Replays,
cross-workspace nonce reuse, and concurrent duplicate commits fail closed. One
GitHub installation may be deliberately bound to multiple Opengeni workspaces,
but every workspace requires its own owner proof and has its own binding, and
its repository allowlist follows the installation's selection on GitHub.

The proof expiry bounds the consent transaction; it is not an automatic expiry
of the resulting delegation. After a successful owner consent, the binding is a
durable workspace delegation until unlinked. A later human role change does not
silently rewrite that delegation. GitHub installation suspension, deletion, or
repository removal remains effective immediately through live listing and
installation-token APIs.

### Repairing an installation

A linked installation that isn't active offers one fix on the GitHub page.
**Reinstall** and **Authorize** start Connect for that installation
(`reconnectAccountId: "github-installation:<id>"`, see
`githubAppRepairNavigation` in `apps/api/src/integrations/github-app-connect.ts`).
Opengeni asks GitHub about only that installation: one GitHub reports gone
starts at installing the App again, and any other at its owner's sign-in. When
GitHub doesn't answer (network failure, timeout, rate limit or a GitHub 5xx),
no attempt starts: the API answers a retryable 503 `upstream_unavailable` with
`details.code: "provider_unreachable"`, and the dialog says GitHub couldn't be
reached and offers **Check again**, which retries the same repair. When the
installation can't be checked for another reason (a host GitHub App API without
`getInstallation`, an App configuration or authentication error, or any other
failure), checking again wouldn't help, so the account chooser opens instead.

A reinstall on the same GitHub account replaces the binding it repaired, in the
bind's transaction (`deleteGitHubInstallationBinding` with
`replacedByInstallationId`). The old installation's approval choices move to
the new one, never over a choice already made there, and keep who set them and
when. The old installation's choices are then removed. The removal is audited
like **Remove** (`connection.disconnected`, naming the replacement and the
removed choices), and each moved choice is audited under the person repairing.

### The allowlist follows GitHub

The owner's consent covers the repositories the installation shares, as GitHub
reports them, not a frozen list. After binding, every workspace bound to an
installation follows GitHub's selection for it without another proof:

- A repository added to the installation, including a new repository of an
  **All repositories** installation, becomes usable in each bound workspace.
- A repository GitHub reports removed from the installation (an
  `installation_repositories` removal or a `repository` deletion) stops being
  usable as soon as the webhook arrives. An uninstalled App empties every
  bound allowlist. A repository that leaves the installation without such a
  webhook (for example one transferred out of an **All repositories**
  installation) disappears at the next listing that reads GitHub.
- Opengeni only adds repositories GitHub lists for the installation, and the
  binding's owner proof and audit fields are unchanged. Only bindings with an
  owner-authority receipt take GitHub's later lists; GitHub's removals narrow
  every binding, including older ones without a receipt.

GitHub reports changes in two ways, and either repairs the other:

1. The App's signed webhooks to `/v1/webhooks/github` (`installation_repositories`,
   `installation`, and `repository`; subscribe the App to **Repository** events
   so new repositories of an **All repositories** installation arrive at once).
   They apply whenever `OPENGENI_GITHUB_WEBHOOK_SECRET` is set, even with event
   triggers off, and after the delivery reaches the workspaces' GitHub event
   sources. Removals in the delivery apply before Opengeni answers. Each
   binding stores a removal marker in the database, so a list read within
   five minutes of the removal, on any API replica, does not add the
   repository back (GitHub's list can lag its webhook). When a list still
   names such a repository, the API replica that read it reads the
   installation again once the window ends (best effort), so a repository
   shared again shows up then; otherwise the next listing or webhook adds it.
   Additions are never taken from the body:
   Opengeni reads the installation's complete list from GitHub, one read per
   installation and API replica at a time. A new binding, or a re-bind, also
   reads it once committed; a re-bind keeps out repositories removed since
   its proof was read.
2. Every repository listing (the composer menu, the GitHub settings page, the
   `github_repositories_list` tool) already reads GitHub's list through the
   short-lived per-process cache. A list GitHub just returned is applied to the
   allowlist where it differs, so a missed webhook is repaired by the next
   listing. A passive listing that has a last good list waits at most three
   seconds for GitHub, then answers with that list and applies GitHub's answer
   when it arrives. A stale fallback list served during a GitHub outage is
   never applied.

The binding's `updated_at` orders these writes: a list read from GitHub before
the binding last changed is ignored, a removal always advances it (just past
the removal, so a list read in the same millisecond loses), a re-bind never
moves it back, and every API replica re-reads GitHub for a binding that changed
after its cached list. List times come from the API replica's clock (taken
before GitHub is asked) and removals use the webhook's receipt time, while a
bind stamps its proof time; the fence is sound while clock skew between API
replicas and the database stays far below GitHub's webhook latency, as it does
with ordinary NTP time sync.
Cross-workspace lookup by installation uses the read-only installation lane of
migration 1293 (`opengeni.github_installation_id`); each write runs in its
workspace's own RLS scope. Suspension needs no allowlist change: the live
lifecycle check makes the binding unusable while the installation is
suspended, and the allowlist is kept for when it returns.

An existing binding exposes a workspace-scoped **Change repositories** action
that opens a new tab and preserves the current chat. Opengeni
mints fresh signed browser state before opening GitHub's installation settings.
The setup callback accepts that state from GitHub or the same-site browser
cookie, then repeats exact OAuth authority proof before updating the binding.
This keeps repository reconfiguration working even if GitHub omits `state` from
its update redirect.

### Links are minted on click

The `installUrl`, `linkUrl`, and per-installation `configureUrl` values in the
status response carry that ten-minute signed state, so a copy captured when a
page loaded goes stale. The new-session and follow-up repository pickers treat
`installUrl` only as "this principal may connect": **Connect workspace App**
opens the same native Connect dialog as the Plugins page GitHub card, which
starts a durable attempt and mints the authorization link at that moment, and
**Repositories** fetches a fresh `configureUrl` before navigating. The dialog
host lives outside the repository menu, because the menu closes when the
authorization popup takes focus.

On a managed deployment, only the person who asked for a link can finish it. A
colleague who opens it gets a 403 page, and nothing is connected; they need to
start their own. When an agent posts the link, that person is whoever sent the
message the agent is working on. Links requested with an API key, by a service,
for an external user or by agent work that no person started (such as some
schedules) name no person, so whoever shares the link decides who may use it.

The browser-navigation routes (`/github/connect`, `/github/setup`,
`/github/install/callback`, `/github/oauth/callback`,
`/github/installations/select`, installation `configure`, and the manifest
callback) answer failures with a readable page and a **Back to Opengeni** link to
the workspace Plugins page, never a JSON body. The HTTP status is the one the API
error handler gives that failure. An expired or reused link, GitHub's **Cancel**
(`error=access_denied`), a non-owner's authority denial, a missing permission, an
organization integration policy that does not allow GitHub (403), and a
signed-out browser each get their own explanation. Any other failure, including
an unexpected server fault, shows a generic page without internal detail. The
native Connect callback also renders the expired page when its state is stale or
unreadable.

### Using a repository from the conversation card

When an agent calls `capability_authorization_request` for `api:github-app`, the
conversation shows the GitHub App card. Connecting binds the workspace, as
above; it does not give the chat a repository. Once the workspace is bound, the
same card lists the repositories the binding shares. **Use** (**Use in this
chat** when only one is shared) sends an ordinary human message
(`Use owner/repo`) carrying the same repository resource the composer picker
builds, through the same Send endpoint, with the composer's model, control and
connection-account choices. The server validates it as any other Send
(`sessions:control`, the workspace allowlist). On a running or paused chat it
queues like Send; on a chat waiting for a human answer the card first confirms,
because the Send replaces that request; an ended chat explains instead. Clone,
push, and the `github_app` pull-request tools are available from the next turn. The agent
cannot attach a repository itself: the card only offers the human action.

The card updates in place when GitHub status changes, including after a
connection finished in another tab (it refreshes when the tab regains focus).
It marks repositories already in the chat, keeps one GitHub App token per chat
(another account's repositories need a new chat, as in the composer), shows a
mounted repository whose GitHub access was removed, and explains who can act
when the deployment has no GitHub App, the viewer cannot connect it, or the
viewer cannot message the chat. **Choose repositories on GitHub** mints a fresh
installation settings link in a new tab.

## Supported authority matrix

| GitHub case | Self-service binding | Evidence / result |
| --- | --- | --- |
| Personal-account installation owner | Supported | Fresh authorized user ID must equal the installation account ID. |
| Active organization owner | Supported when GitHub exposes it | The authenticated membership endpoint must return the exact organization ID, `state=active`, and `role=admin`. The App requests **Members: read**; existing installations must approve that permission. |
| Organization member requests the App | Pending only | GitHub's native **Request** flow returns `setup_action=request`. Opengeni shows a calm pending page that returns to the originating chat with `github=requested`; the web GitHub card then shows "Waiting for your GitHub organization owner" (a browser-local display hint, never authority) and the Connect dialog shows the same state. No binding is created. When an owner approves, GitHub redirects the **owner** to the setup URL with `setup_action=install` and no Opengeni state; that renders an explanatory page and connects nothing, because the redirect cannot name a workspace. An organization owner then connects it from Opengeni through the normal owner-proof flow, and the requester's card picks it up through its ordinary status refresh. An approved installation is never linked to the requester's workspace automatically: the App is shared across tenants, so an installation is not consent for any particular workspace. |
| Non-owner repository administrator | Denied | Repository `admin` or `maintain` permission is not installation/configuration authority. |
| Ordinary collaborator | Denied | Repository visibility and collaboration do not confer installation authority. |
| GitHub App Manager without organization ownership | Unsupported / denied | GitHub exposes no equivalent current-authority receipt accepted by this flow. |
| Membership hidden by policy, missing permission, or provider API failure | Unsupported / unverified | Opengeni cannot prove ownership and fails closed. |
| Pending or stale organization membership | Denied | Membership must be active at authorization time. |
| Suspended or deleted installation | Denied / unbound | It cannot be newly bound, enumerate repositories, or mint a usable token. |

Opengeni never infers installation or configuration authority from
`GET /user/installations`, setup callback IDs, App Manager metadata, repository
permission bits, or repository administration. A human-managed token injected
into an agent sandbox is also not a product binding mechanism.

The App uses one GitHub registration with two credential paths:

- App ID + private key mint short-lived installation tokens for repository work.
- Client ID + client secret perform human OAuth for identity and ownership proof.

An installation is an instance of that same App on a personal account or
organization. It is not a second App and has no second private key.

## Repository and token scope

Audited bindings always use `repository_scope='selected'` and persist the set of
GitHub repository IDs the installation shares, as last reported by GitHub. A
binding GitHub has left with no repositories is unusable until GitHub shares
some again. Repository listing intersects live provider output with that exact
workspace allowlist. Session admission and every direct or
brokered token-mint boundary recheck the current workspace allowlist. The
exported GitHub installation-token mint refuses empty, duplicate, invalid, or
omitted repository ID lists and sends the explicit allowlist to GitHub.

Rows created before owner-authority receipts remain visible as `unverified` so
operators can unlink them, but they cannot enumerate repositories, authorize a
session resource, or mint an installation token. The legacy PR #518 chooser
endpoint remains `410 Gone`; it is not an alternate binding path.

### Bound repositories receive a scoped token, public or private

Repository visibility is not the credential decision; the workspace allowlist
is. Every repository in a bound installation's allowlist receives a short-lived
installation token scoped to exactly that repository, whether the repository is
public or private, so the sandbox can push and use `gh` against it (`gh` on
repositories mounted as the person goes through the
[personal GitHub gateway](personal-github.md#gh-in-managed-sandboxes) instead). A
repository that is not in any of the workspace's allowlists (for example a
public upstream project) is cloned anonymously and is read-only: no token is
minted for it.

The web composer and the first-party `github_repositories_list` MCP tool stamp
`githubInstallationId`/`githubRepositoryId` on every allowlisted selection. For
a bare `https://github.com/<owner>/<repo>` resource that reached a session
without those ids (an API caller, a session created before bound public
repositories carried ids, or an agent-spawned child inheriting its parent's
resources), the turn worker resolves the binding before minting: the owner
login selects the workspace's auditable installation(s) from Postgres, one
server-side metadata-read (a `permissions: { metadata: read }` installation
token that never reaches the sandbox, bounded to 10 seconds) supplies GitHub's
repository id, and the resource is stamped for that turn only when exactly one
allowlist holds that id. The allowlist, `github_installation_repositories`,
stores repository ids rather than names, so this resolution cannot be completed
from Postgres alone and is therefore performed where Opengeni already talks to
GitHub rather than at session create. Results (positive and negative) are
memoized per worker process for ten minutes keyed by workspace, installation,
and `owner/name`, so recovered attempts and sibling children do not re-read
GitHub; failures are not memoized. A bound owner whose allowlist does not hold
the repository, an ambiguous match across two bindings, or a suspended/deleted
installation leaves the resource bare and posts a visible
`credential.auth_needed` warning for `github.com` once per session and URI
within that window; resolution never fails the turn or the session, and a
GitHub outage proceeds bare after the bound timeout.

Connected Machines do not receive Opengeni GitHub App credentials and continue
to use their machine's ambient Git authentication.

## An agent asking for a repository

An agent that needs a repository its chat does not have can ask for one with
the first-party `github_repository_attach` tool (`repository` as `owner/name`
from `github_repositories_list`, and an optional `ref`). The tool is offered on
a chat's own signed attempts with `github:use`; open Slack agent chats do not
get it.

Every call waits for a person's approval through the ordinary tool approval
card, in the app and in the Slack thread of a chat started from Slack. The card
is titled `Attach owner/name to this chat` and names the repository, the branch
(`Default branch` when none was given) and the access (`Workspace GitHub App`).
When a person removed the repository from the chat earlier, the card also says
`Removed from this chat earlier`, and approving attaches it again. Anyone who
can control the chat can approve, as for other tool approvals. Where nobody can
answer (a scheduled or unattended run, or a worker of one) the call is refused.

The API attaches only a call a person (or an API caller acting for the
workspace) approved for exactly that repository and branch and that the same
attempt is running; an agent's decision, or a call that reached the tool any
other way, attaches nothing. The repository must be one the workspace GitHub
App offers now, the same catalog and permission as the repository picker, and
neither archived nor empty. Empty means GitHub lists no branch for it; GitHub's
repository `size` is not used, because GitHub computes it lazily and it stays 0
for a while after the first push. When the branch list cannot be read, the
repository is attached anyway. It is attached to the chat's own repositories as
`optional` on the requested branch or its default branch, with a
`session.resources.added` event, and from the next turn it is one of the
chat's repositories, handled like the others: a managed sandbox clones it at
`repos/github.com/<owner>/<name>`. A turn already running keeps the
credentials it started with. Asking for a repository the chat already has
changes nothing, and the result names the branch the chat has.

## Operational notes

- Signed setup state (GitHub App setup, Codex sign-in and similar round trips)
  must verify on every API replica. `OPENGENI_GITHUB_APP_MANIFEST_STATE_SECRET`
  is used when set; otherwise the key is derived from
  `OPENGENI_INTEGRATIONS_STATE_SECRET`, `OPENGENI_BETTER_AUTH_SECRET` or
  `OPENGENI_ENVIRONMENTS_ENCRYPTION_KEY`, in that order. Only a deployment with
  none of these uses a per-process key, which works for a single API process
  only and is logged as a warning at startup.
- GitHub Enterprise hosts are not supported; provider URLs currently target
  github.com and api.github.com.
- A generated App on a public https deployment sends its webhooks to
  `/v1/webhooks/github`, which keeps workspace allowlists in line with GitHub
  (see [The allowlist follows GitHub](#the-allowlist-follows-github)). Live
  installation and repository reads plus short-lived installation tokens still
  enforce provider state.
- A manifest with a setup URL sets `request_oauth_on_install=false`; GitHub does
  not support requesting OAuth-on-install together with a setup URL.
- Managed deployments expose only install/connect UI and keep App registration
  identifiers and operator manifest creation server-side. Configured/local
  deployments retain the operator setup flow.
- Workspace unlink deletes only that Opengeni binding. It does not uninstall the
  App from GitHub or change another workspace's independent binding.

## Operator setup

The GitHub App integration is optional, but it is the recommended way to give
agents scoped repository access. It lets the UI list installed repositories and
lets the worker mint short-lived installation tokens only for repositories
selected for a session. Each workspace has its own binding and owner proof; its
repository allowlist follows the installation's selection on GitHub, and the
binding can be unlinked without uninstalling the App from GitHub.

From the web app (configured/local deployments):

1. Open the repository picker in the composer.
2. Expand **GitHub App**.
3. Optionally enter an organization login if the app should be created under an organization instead of your personal account.
4. Click **Create app**. The web app submits a GitHub App manifest to GitHub, and GitHub opens a prefilled app form.
5. Create the app in GitHub. The callback page prints `OPENGENI_GITHUB_APP_*` lines and includes a copy button.
6. Copy those lines into `.env`.
7. Restart the API and worker, or restart everything with `bun run dev`.
8. Reopen the repository picker and click **Connect GitHub**. Complete GitHub's installation/configuration screen and fresh user authorization as the personal-account owner or an active organization owner.

Opengeni reports App server configuration and workspace binding separately as
`disabled`, `unbound`, or `bound` (see [Status contract](#status-contract)). It
binds only after fresh GitHub authorization proves exact personal ownership or
active organization ownership and then atomically stores the Opengeni
account/workspace/subject, GitHub actor/account/installation, one-time proof,
and explicit repository IDs. An organization approval request remains pending
and unbound.

For local development, the manifest callback can use the API origin from the
running request. If you run behind a tunnel or deployed URL, set:

```bash
OPENGENI_GITHUB_APP_MANIFEST_BASE_URL=https://YOUR_DOMAIN
OPENGENI_GITHUB_APP_MANIFEST_STATE_SECRET=change-me
```

The generated App configures `<baseUrl>/v1/github/oauth/callback` and requests
**Members: read** so GitHub can expose active organization-owner membership.
Its webhook goes to `<OPENGENI_WEBHOOK_BASE_URL>/v1/webhooks/github` when that
is set (a console reachable only on a private network), else to
`<baseUrl>/v1/webhooks/github`.
Existing organization installations must approve the added permission before
organization-owner self-service can succeed; unavailable proof fails closed.

Existing database rows created without an owner-authority receipt remain
visible for audit/unlink as `unverified`, but they cannot enumerate
repositories, authorize session resources, or mint installation tokens. Session
creation, repository listing, and GitHub-authenticated worker turn startup
recheck the workspace binding, so unlinking or narrowing it revokes queued and
scheduled use before a new token is minted. Installation tokens remain
host-owned run material: the worker writes and renews them through the sandbox
credential-file boundary, and no model-visible MCP/API/SDK tool returns one.

The generated GitHub URL is only the manifest form target. Opening or copying
that URL by itself only sends `state`, so GitHub shows an empty app form instead
of the prefilled manifest.
