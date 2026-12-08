# Credential taxonomy

Audience: integrators and operators. One page for every credential the system
mints or accepts — what it is, who issues it, where it travels, and who may see
it. If you are deciding *which* credential to use: an external product backend
uses an **organization API key**; hosts acting on behalf of their own users use
a **delegated token**; everything else is machinery you receive from Opengeni
rather than choose. The canonical product boundary is in
[`product-integration.md`](product-integration.md).

| Credential | Prefix / transport | Issued by | Verified by | Lifetime | Intended holder |
| --- | --- | --- | --- | --- | --- |
| Deployment access key | `x-opengeni-access-key` header | Operator (env) | API perimeter middleware | Static | Ordinary callers and deployment-only surfaces of a key-gated deployment (coarse perimeter, not identity) |
| Organization API key | `ogk_…` bearer | Organization key administration via `POST /v1/organizations/:organizationId/api-keys` | Hash lookup (stored hashed, shown once) plus organization/workspace authorization | Until expiration or revocation | An external product backend calling organization-workspace routes; never a browser or Personal workspace |
| Personal API key | `ogp_…` bearer | The person, in Organization settings > Developer, via `POST /v1/organizations/:organizationId/personal-api-keys` | Hash lookup at request entry, then the person's live membership, role and workspace access, capped by the key's access setting | Until its expiry (30, 90 or 365 days, or none), revocation, or the person leaving the organization | A script or outside agent that should act as one person, shown as them |
| Workspace API key | `ogk_…` bearer | Authorized caller via `POST /v1/workspaces/:workspaceId/api-keys` | Hash lookup plus exact workspace authorization | Until expiration or revocation | A backend or automation constrained to one organization workspace |
| Delegated access token | `ogd_…` bearer; domain-bound `ogd2_…` when it asserts service provenance | Host with the deployment's delegation secret (HMAC) | HMAC + embedded workspace/account/permissions | Short (embedded expiry) | An embedding host acting as one of its users; also self-minted internally for first-party MCP |
| Managed web session | Better Auth cookie | Managed auth (email/password) | Better Auth session lookup | Session | Humans in the hosted web console |
| Browser session-set authority | Opaque 43-character `HttpOnly`, `SameSite=Lax` cookie; hash-only at rest | Session-set API | Hash lookup plus CSRF, generation, actor-epoch, and exact-origin admission | 30-day idle / 180-day absolute | One managed browser installation; never browser JavaScript |
| Isolated login transaction | Path-scoped `HttpOnly`, `SameSite=Strict` cookie; hash-only at rest | Session-set API after explicit add/re-auth | One-use transaction plus exact expected slot/identity/binding revisions | 10 minutes | The same-origin credential popup only |
| Stream token | `ogs_…` (query/header) | API, on viewer/stream mint | HMAC, scope+TTL embedded | Minutes | Browsers attaching to desktop/terminal streams |
| Machine enrollment bearer | `oge_…` | Enrollment flow (click-Grant or device flow) | HMAC + active enrollment row + exact credential generation | 30 days; generation-rotated on every re-enrollment | A self-hosted/connected machine agent |
| Headless enrollment token | `oget_…` | Operator via enrollment API | One-time exchange for `oge_…` | Single use | Provisioning scripts for headless machines |
| Relay producer token | `ogr_…` | API for self-hosted relay producers | HMAC | Short | The relay forwarding desktop frames |
| NATS user JWT / callout | NATS credentials | API auth-callout service | NATS server (callout account) | Connection | Machine agents and internal services on the message bus |
| Session MCP headers | Arbitrary headers, authenticated-encrypted at rest | Embedding host per session (`mcpServers` on create; rotatable per user turn) | Worker-side decrypt for execution; ordinary projections are metadata-only. Dedicated tenant-scoped `secrets:read` with metadata-only audit is an approved release-held follow-up, not part of the current emergency head | Host-defined; version-bumped on rotation | Host's own MCP server called from a session |
| Capability MCP headers | Arbitrary headers, authenticated-encrypted at rest | Workspace admin when configuring a capability | Worker-side decrypt for execution; ordinary projections are metadata-only. Dedicated tenant-scoped `secrets:read` with metadata-only audit is an approved release-held follow-up, not part of the current emergency head | Until reconfigured | Third-party MCP servers enabled workspace-wide |
| Codex subscription tokens | ChatGPT access/refresh/id tokens, encrypted | Device-code login flow in Workspace or Organization settings | OpenAI; Opengeni stores encrypted, never returns them | Provider-defined, auto-refreshed | One workspace pool, or one organization pool inherited by current and future shared workspaces; personal workspaces remain local |
| Organization Vercel AI Gateway / OpenRouter / Opper keys | Provider API key, encrypted | Organization settings → Models, connected by owners and admins and available in every shared workspace or the ones they choose | Organization provider account; Opengeni never returns the key | Until rotated or disconnected | One organization connection per provider inherited by current/future workspaces, Personal workspaces included (never another organization's); workspace-only connections remain independent |
| Git credential-binding secret | Contained GitHub/GitLab/Azure DevOps provider token, or host smart-Git broker bearer | Opengeni or embedding host per repository binding | Git provider or host HTTPS smart-Git broker | Provider/host-defined, independently renewed during active managed-sandbox turns | Sandbox git operations; direct provider tokens may also reach the matching provider CLI, while broker bearers are Git-only (delivered via hashed binding files, never baked into manifests/config/remote URIs) |
| Personal GitHub Git broker bearer | Encrypted opaque `oggh1.…` password used only by Git smart HTTP | Opengeni worker from an exact accepted personal repository snapshot | Opengeni API broker plus live connection/repository/provider revalidation | Five minutes, proactively renewed without changing routes | One active managed-sandbox attempt; delivered through private editor/file ingress, never provider CLIs, Connected Machines, model context, manifests, remotes, argv, logs, events, or audit text |
| Host run credentials | Provider-neutral environment values and credential files | Embedding host through `ConnectionCredentialsPort.runCredentials`, or a standalone product through the workspace credential provider (`docs/workspace-integrations.md`) | Upstream cloud/service CLIs and SDKs | Host-defined, proactively renewed during the active attempt | Agent commands and session-scoped Channel-A terminal processes; never the box-global shared `ttyd` process |
| Credential profile variables | Environment variables (for example `GH_TOKEN`, `AZURE_CLIENT_SECRET`) mapped to vault references by an opt-in workspace or chat profile | Workspace admins or a chat's controllers ([`secrets.md`](secrets.md#credential-profiles)); values come from vaults | Upstream CLIs and SDKs (`gh`, `az`, git through the optional helper) | Resolved again for every command | One agent command's process environment, on Connected Machines and managed sandboxes; never command text, stored arguments, config or files |
| Sandbox Codemode bearer | Narrow `ogd_…`; protected attempt file via `OPENGENI_CODEMODE_TOKEN_FILE` on managed boxes, direct `OPENGENI_CODEMODE_TOKEN` only in an exact Connected Machine child exec | Opengeni worker from first-party signing authority | Exact-attempt Codemode API | One hour per bearer, proactively renewed during the active attempt | `@opengeni/codemode`/`ogtool` on managed sandboxes; native `opengeni-agent codemode` or an installed client in Connected Machine commands. Group-global ttyd and stable machine state receive no bearer |
| Sandbox Azure service principal | `ARM_*`/`AZURE_*` client ID, secret and tenant in the sandbox environment; the Azure CLI's sign-in files in `/tmp/opengeni-azure-cli` on the box ([below](#azure-cli-sign-in-in-sandboxes)) | Operator, through the `azure` sandbox preparation profile | Microsoft Entra ID | Until the operator rotates it | Every command in every managed sandbox of the deployment; never Connected Machines |
| Signed storage URLs | Time-limited URL | API via object storage | Storage provider | Minutes | File upload/download without exposing storage credentials |

Rules that hold across the table:

- **Organization keys stay on the product server.** List, create, and revoke
  them through the organization API-key control plane. The create response
  shows the token once. An organization API key may be used only with
  organization workspaces (wire `kind: "shared"`) authorized by its grant;
  Personal workspaces are excluded. Store the token in a secret manager, map
  product tenants to opaque workspace ids, and proxy browser operations through
  the product backend. See [`product-integration.md`](product-integration.md).

- **Personal keys act as the person.** A personal API key carries no grant of
  its own: each request verifies the key (`stampPersonalApiKeyRequest` in
  `@opengeni/core`) and resolves through the same path as an agent acting as
  the person, so it reaches exactly what they can do now in that organization,
  capped by the key's access setting, and everything it does is attributed to
  them. A changed role applies on the next request, suspension pauses the key,
  and leaving the organization revokes it for good. Only the person can create
  one (in the browser, or through an agent or key with their Full access, so a
  limited key never mints a broader one); they see and revoke their own, and
  owners and admins see and revoke everyone's, except that only an owner
  revokes an owner's (each listed key carries `canRevoke`). A personal key is never combined
  with external-user or service headers. It works on every route the person
  can use, including the organization MCP server (`/v1/mcp`). Stored rows keep
  the legacy `permissions` column empty, so an older API instance in a rolling
  deploy reads the key as having no access. Migration `0722` is rolling.

- **Ambiguous legacy account keys are revoked on upgrade.** Migration 0382
  marks historical null-workspace keys without explicit organization provenance
  as `legacy_account` and revokes them so a pre-change API instance cannot keep
  accepting them during a rolling deployment. Reissue the integration through
  the organization API-key control plane; do not reuse a legacy token.

- **Managed browser slots do not expose provider credentials.** In `dual` and
  `broker`, a safe browser projection names bounded slot display metadata and one
  selected actor. Unselected Better Auth sessions remain server-side; add/re-auth
  strips ambient cookies before provider authentication; the opener receives only
  a transaction UUID and rereads authority. See
  [`browser-login-session-sets.md`](browser-login-session-sets.md).

- **Configured-secret authority is explicit.** Secret values are authenticated-
  encrypted at rest and never appear in unrelated list/detail/event/log/span
  projections. The approved release-held follow-up adds dedicated
  tenant-scoped `secrets:list|read|write` operations (plus the owning resource
  permission) and metadata-only access audit records containing reference/name,
  actor, session context, action, and timestamp, never the value. Those exact-
  value endpoints are not implemented in the current emergency head. Provider-
  owned token types without a product contract remain non-readable rather than
  being folded into a generic secret dump.
- **Rotation over longevity.** Rotating credentials are never stored in
  long-lived artifacts such as sandbox manifests. Git provider tokens and
  smart-Git broker bearers are delivered at setup and proactively re-minted by
  the worker throughout an active managed-sandbox turn, independently per
  binding. Host run credentials are replaced by immutable
  generations and renewed throughout the exact active attempt. The active and
  immediately previous host generation are retained for one-rotation process
  overlap; new processes always source the active pointer. Session MCP bearers
  are resolved at request time. Sandbox Codemode bearers are re-signed with the
  same frozen session/run authority. Managed sandboxes atomically replace the
  stable token file; Connected Machines update only the worker's in-memory cell,
  so the next child exec receives the new value while an existing process keeps
  its launch value.
- **Sandbox git auth is pointer-based and binding-scoped.** The manifest carries stable paths such
  as `OPENGENI_GIT_CREDENTIALS_DIR` and `OPENGENI_GIT_TOKEN_FILE`, while the
  worker/runtime seed current token values into files inside the sandbox.
  Binding ids are SHA-256-derived before entering filenames. Git selects by
  protocol + host + path. A host smart-Git transport rewrites only its exact
  selected remotes through a credential-free HTTPS broker URI; the bearer never
  enters Git configuration or repository metadata. `gh`, `glab`, and `az`
  select direct provider credentials by an explicit binding, current `origin`,
  or an unambiguous sole binding. They never receive a smart-Git broker bearer
  and instead direct the agent to configured provider MCP tools. The exception
  is `gh` on repositories mounted as the person (and outside any checkout in
  such a session): it reaches GitHub through the personal GitHub gateway on
  the API, which adds the person's token there; the sandbox keeps only the
  bearer, read per request by a short-lived local proxy and never placed in
  `gh`'s environment, config or arguments (see
  [personal GitHub](personal-github.md#gh-in-managed-sandboxes)). Provider
  aliases exist only for a single direct binding. Renewal atomically replaces
  each binding file, so a multi-day turn sees current credentials without model
  action or manifest mutation and a failed sibling refresh cannot overwrite it;
  broker route changes require a newer admitted turn.
- **Credential profiles are per command and opt-in.** A profile stores names
  and vault references only. Each command's variables are resolved through the
  attempt's secret resolver (vault policy, per-use approval and audit apply)
  and added to that command's environment below anything the command sets
  itself. Connected Machines receive them in `ExecRequest.env`; managed
  sandboxes source and delete a 0600 env file in the same command. The optional
  git helper uses per-command `GIT_CONFIG_*` variables for `https://github.com`
  and writes no git config. On managed sandboxes the binding files still give
  git, `gh`, `glab` and `az` their credentials, but for a variable a profile
  delivers the profile wins: the git helper replaces the binding helper for
  `github.com`, and the provider CLI wrappers keep the profile's token. Host
  run credentials are applied after the profile and win for the same names.
  An entry that cannot be resolved is skipped with a note; it never fails the
  command. A command that prints a profile value shows it in its output like any
  other output ([`secrets.md`](secrets.md#agent-visible-content)).
- **The perimeter is not identity.** The deployment access key admits ordinary
  callers and deployment-only surfaces. A cryptographically valid first-party
  delegated bearer may instead enter `/v1`; the normal access resolver still
  enforces its account, workspace, subject, permission, and live-attempt scope.
  Perimeter admission never grants workspace authority.
- **Machine revocation is bounded, not a claimed synchronous disconnect.** A DB
  revoke immediately denies the next NATS authorization/reconnect. A connection
  that already holds a callout-minted user JWT may remain live until that JWT
  expires; the control plane caps that residual interval at five minutes. A
  healthy agent treats that expiry as scheduled credential rotation and
  reconnects immediately with its durable enrollment bearer; it does not add
  outage backoff or stop established op-stream commands. A
  re-enrollment atomically advances the row's credential generation, so the old
  `oge_` bearer can neither authenticate nor self-revoke the new generation.

## Azure CLI sign-in in sandboxes

The `azure` sandbox preparation profile (`OPENGENI_SANDBOX_PREPARATION_PROFILES`)
gives every managed sandbox the deployment's Azure service principal: the
allowlisted `ARM_*`/`AZURE_*` variables are part of the sandbox environment,
and the `azure-cli-login` hook runs `az login --service-principal` before the
agent starts. It is one long-lived secret for the whole deployment, readable by
every command in every sandbox, so give that identity only the roles agents
need.

On Linux the Azure CLI stores a sign-in as plain files in its configuration
directory: the service principal secret (`service_principal_entries.json`) and
the token cache (`msal_token_cache.json`). The directory defaults to
`$HOME/.azure`, and a managed sandbox's home directory is its workspace, which
workspace archives and snapshots save. So the hook keeps the sign-in elsewhere
(`packages/runtime/src/sandbox/azure-cli-config.ts`):

- **Where.** `/tmp/opengeni-azure-cli`, created with mode 0700 by the user
  that runs the hook. The hook refuses a path that is a link or belongs to
  another user. It is on the box's own disk, outside the workspace: a box that
  replaces this one, or a workspace restored from an archive, starts without
  it, and the hook signs in again at the start of the next turn.
- **How commands find it.** `AZURE_CONFIG_DIR` is not part of the sandbox
  manifest, because a live box rejects a changed manifest environment. The hook
  sets it for its own sign-in. Every command Opengeni runs for the agent
  selects the directory when the hook created it on that box, and the hook
  installs the same line in `/etc/profile.d` for login shells such as a
  person's terminal. `az`, and tools that call it (Terraform's Azure CLI
  authentication, the Azure SDKs' CLI credential), then use the hook's
  sign-in. An `AZURE_CONFIG_DIR` that is already set wins: in the box's
  environment through `OPENGENI_SANDBOX_ENV_ALLOWLIST` (the hook then signs in
  there, so leave it unset unless you mean to choose the location), or in a
  command the agent writes. The hook refuses one inside the workspace, which
  would put the sign-in back into archives, and fails visibly instead.
  Commands on a managed box select the directory even when the turn started on
  a Connected Machine and moved.
- **What else lives there.** Everything the Azure CLI keeps in its
  configuration directory: settings from `az config set`, and extensions when
  the image does not set `AZURE_EXTENSION_DIR`. They no longer survive a
  replaced box. The stock sandbox image keeps extensions in
  `/opt/az/extensions`.
- **Rotation.** The hook records which service principal and secret the
  directory is signed in with and signs in again when the configured one
  differs, so a rotated secret takes effect at the next turn on a box that was
  already signed in.
- **Connected Machines.** The hook never runs there and the directory does not
  exist, so nothing is selected and the machine's own Azure CLI sign-in is
  untouched. On the `local` backend the hook's sign-in also goes to
  `/tmp/opengeni-azure-cli`, not to the developer's own `~/.azure`, and the
  hook installs nothing in that machine's `/etc/profile.d`.

Releases before this change signed in under `.azure` in the workspace, and
that copy was saved with the workspace. At the start of a turn the hook removes
it when the home directory is the workspace and the service principal store
there names the service principal the deployment signs in with (in
`service_principal_entries.json`, or `accessTokens.json` from Azure CLI
releases before 2.30): it deletes the CLI's sign-in files in that directory
(`service_principal_entries.json`, `accessTokens.json`,
`msal_token_cache.json`, `msal_http_cache.bin`, `azureProfile.json`) and
nothing else. If it cannot delete them, the hook fails visibly rather than
leaving the secret in the workspace unnoticed. Settings, extensions and every other file stay, and a `.azure`
directory without that service principal is not touched. Another account that
was signed in under the same directory shares its token cache and has to sign
in again. Workspace archives and snapshots taken before the upgrade still
contain the old copy, and a workspace whose sandbox does not run again is not
cleaned, so rotate the service principal secret after upgrading.

Two limits remain. Modal's opt-in `snapshot_filesystem` persistence
(`OPENGENI_MODAL_WORKSPACE_PERSISTENCE`) saves the whole machine, `/tmp`
included; the default `snapshot_directory` and `tar` modes save only the
workspace. And the secret is still an environment variable of the sandbox, so
a command that prints it puts it in the session's history.
