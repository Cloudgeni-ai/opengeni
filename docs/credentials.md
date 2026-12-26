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
| Personal GitHub Git broker bearer | Encrypted opaque `oggh1.…` password used by Git smart HTTP and, on Connected Machines, as the bearer of the machine agent's per-command gh gateway proxy | Opengeni worker from an exact accepted personal repository snapshot | Opengeni API broker and personal GitHub gateway, plus live connection/repository/provider revalidation | Five minutes, proactively renewed without changing routes | One active attempt; on managed sandboxes through private editor/file ingress, on Connected Machines only in an exact child exec's `OPENGENI_PERSONAL_GIT_PASS_<n>` (agent-turn commands and exact-attempt `run_on` execs; [personal-github.md](personal-github.md#git-on-connected-machines)), which the machine agent's gh proxy for that command holds in memory ([gh on Connected Machines](personal-github.md#gh-on-connected-machines)); never handed to provider CLIs, model context, manifests, remotes, argv, files on a Connected Machine, logs, events, or audit text |
| Host run credentials | Provider-neutral environment values and credential files | Embedding host through `ConnectionCredentialsPort.runCredentials`, or a standalone product through the workspace credential provider (`docs/workspace-integrations.md`) | Upstream cloud/service CLIs and SDKs | Host-defined, proactively renewed during the active attempt | Agent commands and session-scoped Channel-A terminal processes; never the box-global shared `ttyd` process |
| Workspace AWS role keys | `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_SESSION_TOKEN` (and `AWS_REGION` when set) delivered as host run credentials | AWS STS `AssumeRole`, signed by the worker's own AWS identity, for the role a workspace admin configured ([below](#aws-iam-roles)) | AWS | `durationSeconds`, one hour by default (up to the role's maximum session duration); renewed during the active attempt at least every 30 minutes and five minutes before expiry | Agent commands on managed sandboxes; never Connected Machines, manifests, model context or the database |
| Credential profile variables | Environment variables (for example `GH_TOKEN`, `AZURE_CLIENT_SECRET`) mapped to vault references by an opt-in workspace or chat profile | Workspace admins or a chat's controllers ([`secrets.md`](secrets.md#credential-profiles)); values come from vaults | Upstream CLIs and SDKs (`gh`, `az`, git through the optional helper) | Resolved again for every command | One agent command's process environment, on Connected Machines and managed sandboxes; never command text, stored arguments, config or files |
| Sandbox Codemode bearer | Narrow `ogd_…`; protected attempt file via `OPENGENI_CODEMODE_TOKEN_FILE` on managed boxes (in `/tmp/opengeni-credentials`, outside the workspace: [below](#platform-credential-files-in-sandboxes)), direct `OPENGENI_CODEMODE_TOKEN` only in an exact Connected Machine child exec | Opengeni worker from first-party signing authority | Exact-attempt Codemode API | One hour per bearer, proactively renewed during the active attempt | `@opengeni/codemode`/`ogtool` on managed sandboxes; native `opengeni-agent codemode` or an installed client in Connected Machine commands. Group-global ttyd and stable machine state receive no bearer |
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
  worker/runtime seed current token values into files inside the sandbox,
  outside its workspace ([below](#platform-credential-files-in-sandboxes)).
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
  glab 1.126 and later send a token only to a host they are told about. On the
  stock images, `glab` (`docker/opengeni-glab`) sets `GITLAB_HOST` to the host
  the command names, else to the `origin` remote's host, and only when Git
  already uses the same token for that host. Anywhere else, for example with
  a profile's own `GITLAB_TOKEN` for a self-managed GitLab, set `GITLAB_HOST`
  yourself, and set `GITLAB_SUBFOLDER` for a GitLab under a subpath.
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

## Cloud identities

Agents can work in AWS, Azure and Google Cloud as a workspace's own cloud
identity, with no long-lived keys anywhere. Opengeni is an OpenID Connect
issuer for each organization. For every agent turn it signs a short-lived
token for the workspace, and the customer's cloud trusts that token for that
workspace only:

| | Value |
|---|---|
| Issuer | `<OPENGENI_PUBLIC_BASE_URL origin>/v1/organizations/<organization id>/identity`, or under `OPENGENI_IDENTITY_ISSUER_URL` on a [private install](#private-installs-a-static-issuer) |
| Discovery and keys | `<issuer>/.well-known/openid-configuration`, `<issuer>/jwks.json` (public) |
| Subject (`sub`) | `workspace:<workspace id>` |
| Audience (`aud`) | AWS `sts.amazonaws.com`; Azure `api://AzureADTokenExchange`; GCP `//iam.googleapis.com/<workload identity provider>` |
| Lifetime | One hour, RS256; also `account_id`, `workspace_id` and `session_id` claims |

Workspace admins set up each cloud in the web app under Settings > Cloud
identities: it shows the issuer, subject and audience to paste into the cloud,
saves the cloud's settings and verifies them. A `PUT` that leaves out
`enabled` (or an AWS role's `durationSeconds`) keeps the saved value, and one
with `expectedUpdatedAt` writes only if the saved identity's `updatedAt` is
still that (otherwise 409; it never creates one). Through the API,
`GET /v1/workspaces/<id>/cloud-identities` returns the issuer, subject and
audiences to paste into the cloud, and each cloud's settings. Workspace
admins set a cloud with `PUT …/cloud-identities/aws|azure|gcp`, remove it
with `DELETE`, and test it with `POST …/cloud-identities/<cloud>/verify`,
which makes the same exchange agent commands make and answers with what to
fix (`message`; `brief` says the same without the values the settings page
shows). For Azure with a subscription it also checks the identity can read
that subscription, as `az account set` needs. Agent turns cannot change them; admins change them in the web app, the API,
the SDK or app actions. The SDK has `getWorkspaceCloudIdentities`,
`putWorkspaceCloudIdentity`, `deleteWorkspaceCloudIdentity` and
`verifyWorkspaceCloudIdentity` in `@opengeni/sdk/workspace-integrations`;
the same calls are app actions. The first save in an organization creates
its signing key and takes an organization owner or admin; later saves take a
workspace admin. A workspace whose identity an organization's
[cloud secret store](external-vaults.md#cloud-secret-stores) reads with needs
an organization owner or admin to change or remove that cloud's identity,
because every workspace the store is linked into reads through it.

### More than one identity per cloud

A workspace can have several identities of one cloud, such as "Azure
read-only" and "Azure admin". Each has a name, and one per cloud is the
cloud's default: ordinary chats and automations without an agent use it, and
an [agent can choose another](agents.md#starts-when-can-use-memory-and-skills)
in its Can use. A chat uses exactly one identity per cloud. All of them trust
the same subject (`workspace:<workspace id>`), so the values to paste into the
cloud are the same for each; only what the cloud grants each identity
differs. This is not a security boundary: any chat or agent in the workspace
may use any of its identities. Use a separate workspace to keep an identity
from others.

`GET …/cloud-identities` keeps returning each cloud's default as `aws`,
`azure` and `gcp`, and adds `identities`: every identity (`id`, `cloud`,
`name`, `named`, `default`, and the cloud's fields), each cloud's default
first. An identity saved without a name has the cloud's own name as `name`
and `named: false`. No two identities of a cloud show as the same name
(ignoring case): a save that would is refused with 409. The
per-cloud routes (`PUT`, `DELETE` and `POST …/verify` on
`…/cloud-identities/<cloud>`) act on the default, as before; the `PUT` also
takes an optional `name`, so a first setup with `expectedUpdatedAt: null` can
name the identity it creates. Per identity:

- `POST …/cloud-identities/<cloud>` adds one (`name`, the cloud's fields, and
  `default: true` to make it the default) and returns its `identityId`. A
  cloud's first identity is its default; `expectedUpdatedAt: null` adds it
  only while the cloud has none (409 otherwise). AWS roles added this way use
  the workspace token unless the body says `"federation": "external_id"`.
- `PUT …/cloud-identities/<cloud>/<identityId>` changes what the body names
  (`name`, any of the cloud's fields, `enabled`, `default: true`), with
  `expectedUpdatedAt` as above.
- `DELETE …/cloud-identities/<cloud>/<identityId>` removes one. The default
  can't be removed while its cloud has another identity (409): make another
  the default first.
- `POST …/cloud-identities/<cloud>/<identityId>/verify` checks one.

The SDK adds `createWorkspaceCloudIdentity`, `updateWorkspaceCloudIdentity`
and `removeWorkspaceCloudIdentity`, and `verifyWorkspaceCloudIdentity` takes an
optional identity id. A turn, and the background commands still running after
it, stay on the identity they started with: a changed default or agent choice
applies from the chat's next turn, and pausing or removing the identity
withdraws it at the next renewal. The database keeps
one default per cloud with `workspace_cloud_identities_default_uq` and
`workspace_aws_roles_default_uq` (migrations `2005` to `2007`); migration
`2008` drops the older one-identity-per-cloud indexes, so a cloud can have
more than one identity.

The deployment needs only `OPENGENI_PUBLIC_BASE_URL` (and the credential
encryption key every deployment has). AWS and Azure fetch the discovery
document and keys from the internet, so those two paths must be reachable from
outside; the rest of Opengeni can stay private behind a proxy that forwards
only them. Google Cloud can instead take the keys uploaded once (`gcloud iam
workload-identity-pools providers update-oidc … --jwk-json-path`), for an
issuer nobody outside can reach. The same setup works for hosted Opengeni and
self-hosted installs; a self-hosted install in AWS can also keep using
[AWS IAM roles](#aws-iam-roles) with an external ID and the worker's own AWS
identity. An install with no public address at all publishes the two
documents to a public bucket instead:
[private installs](#private-installs-a-static-issuer).

Commands get each cloud's standard variables and files, delivered and renewed
like the AWS role keys below (never through the sandbox manifest or a
metadata service), on every managed-sandbox turn in the workspace:

- **AWS** (`"federation": "web_identity"`): the worker calls
  `AssumeRoleWithWebIdentity` and commands get `AWS_ACCESS_KEY_ID`,
  `AWS_SECRET_ACCESS_KEY`, `AWS_SESSION_TOKEN` and the region, exactly as with
  an external ID. It needs no AWS identity on the worker and no
  `OPENGENI_AWS_ROLE_CREDENTIALS_ENABLED`.
- **Azure**: `AZURE_TENANT_ID`, `AZURE_CLIENT_ID`, `AZURE_FEDERATED_TOKEN_FILE`
  (the Opengeni token, as on AKS workload identity), `AZURE_AUTHORITY_HOST`,
  `ARM_TENANT_ID`, `ARM_CLIENT_ID`, `ARM_USE_OIDC=true`,
  `ARM_OIDC_TOKEN_FILE_PATH` and, when set, `AZURE_SUBSCRIPTION_ID` and
  `ARM_SUBSCRIPTION_ID`. Azure SDKs (`DefaultAzureCredential`) and Terraform's
  azurerm provider use them as they are. The Azure CLI signs in by itself:
  `az` first runs `az login --service-principal --federated-token
  @"$AZURE_FEDERATED_TOKEN_FILE"` (and `az account set` to the subscription,
  when set) whenever the token file holds a token it has not signed in with,
  so it keeps working as the worker renews the token. If Azure refuses the
  sign-in, the command still runs, with Azure's reason on stderr, and that
  token is tried again after a minute; a subscription the identity cannot use
  leaves the CLI signed out, never on another subscription. The sign-in is
  made in a separate directory and replaces the CLI's files only once it
  holds the subscription. Each identity (tenant, client and subscription) has
  its own CLI directory, so a command never uses a sign-in for another
  identity, and all of them go with the credentials. The whole sign-in gives up after 45 seconds, and the command runs
  then. Azure DevOps
  (`az repos`, `az pipelines` and the like) and local commands (`az
  extension`, `az bicep`, `az config`) skip the sign-in. Its sign-in state is
  in `AZURE_CONFIG_DIR`, under the chat's run-credential directory in `/tmp`,
  outside the workspace (not in workspace archives or directory snapshots;
  see [platform credential files](#platform-credential-files-in-sandboxes) for full-filesystem snapshots), and
  goes with the credentials, or when the workspace's Azure identity is
  removed. The secret-free wrapper sits beside it, or under
  `$HOME/.opengeni/run-credential-bin/` on a box that mounts `/tmp` noexec. A
  command that sets its own `AZURE_CONFIG_DIR`, or a person's own `az login`
  as another identity or `az logout`, keeps its own sign-in. A box whose
  image has no Azure CLI (the desktop image) gets it on the first `az`
  command: the wrapper installs a pinned `azure-cli` from PyPI with the box's
  `uv` (or `pip`) into `/var/cache/opengeni/azure-cli` (or a private
  directory under `/var/tmp` for a non-root user), outside the workspace,
  once per box, and puts it last on `PATH` so the box's CLI wrapper still
  runs first. The install gives up after 180 seconds with the reason on
  stderr, and a failure is retried after a minute. Implementation:
  `packages/runtime/src/sandbox/azure-cli-sign-in.ts`.
- **GCP**: `GOOGLE_APPLICATION_CREDENTIALS` and
  `CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE` name a workload identity federation
  configuration (`external_account`) that reads the token file, and
  `GOOGLE_CLOUD_PROJECT` and `CLOUDSDK_CORE_PROJECT` the project when set.
  Google client libraries, `gcloud` and Terraform's google provider exchange
  the token themselves, with no `gcloud auth login`. The runtime also puts a
  secret-free `gcloud` wrapper first on `PATH` (beside the `az` one). It runs
  the box's own `gcloud` when there is one. A box without it gets the CLI on
  the first `gcloud` command: the wrapper downloads the pinned
  `google-cloud-cli` release archive from Google, checks its SHA-256, and
  unpacks only the core CLI (no `gsutil`, `bq` or bundled Python when the
  box's `python3` is one gcloud supports) into
  `/var/cache/opengeni/google-cloud-cli` (or a private directory under
  `/var/tmp`), outside the workspace, once per box. The install gives up
  after 180 seconds with the reason on stderr, and a failure is retried after
  a minute. The wrapper goes with the GCP identity. Implementation:
  `packages/runtime/src/sandbox/google-cloud-cli.ts`.

Before delivering a token the worker exchanges it once, so a wrong trust
reaches the agent as a notice that names the cloud's error and the exact
issuer, subject and audience to trust, and the turn continues without that
cloud. Renewal, keeping material through a failed renewal and withdrawing it
one minute before it expires work as described for AWS roles below; each
cloud renews on its own schedule. Disabling or deleting an identity stops new
tokens at the next renewal; tokens already exchanged stay valid until they
expire (at most an hour).

A background command (`exec_command` with `background: true`) that is still
running when its turn ends keeps the Azure and GCP identity files. At turn end
the worker leaves only those files on the box (new commands get no
credentials) and starts a renewal on the control worker's
`-background-credentials-v1` queue
(`apps/worker/src/workflows/background-command-credentials.ts`). It checks at
least every two minutes whether a background command of the chat still runs on
that exact box and whether its identities are still usable, renews the files
when due, and removes them once none runs or the identity is disabled, deleted
or edited to another principal. Each cloud's files have their own cutoff: when
one cloud's identity goes, or its files reach their cutoff, while the other
cloud's renewal fails, only the first cloud's files are removed; the other's
stay while they are usable. It never starts or replaces a box, and stops when the
chat moves to another box or a later turn writes its own credentials. Each
identity's files have their own path, named by the identity and the principal
it points at (Azure tenant and client, GCP provider and service account), so a
later turn with the same identity keeps an older command's files fresh, and one
with another identity of that cloud, or after that principal was edited,
withdraws them. A later turn with the same identity whose exchange fails keeps
the files already on the box for those commands while at least six minutes
are left before their token expires (an `expires-at` file next to them holds
that time; the box's clock decides), and hands them over again at its own turn
end. A later turn whose selection has no usable Azure or GCP
identity (for example the agent switched to a paused one) removes them when it
sets up the box, even while a command still runs: a chat holds one identity per cloud at a time, and a command
never switches to another. Nothing on the box is written or removed while it is
being captured or rotated. Each write or removal holds the box's lease row
shared (`withSandboxLeaseWriteFence`), so a capture or rotation can't start
during it, and one that started first is seen and waited for; it advances no
workspace generation. The box kills each of these commands after 60 seconds
(`timeout`; a box without it runs none of them, so its turn removes the files
at turn end instead of handing them over), and when a command fails or its answer is
lost the lease stays held until that deadline has passed. A box whose provider
snapshots the whole machine, `/tmp` included (Modal `snapshot_filesystem`, E2B
`snapshot`), gets no handoff: its turn removes the files at turn end as before.
An Opengeni compute sandbox gets no handoff either. The handoff looks for
background commands held as retained processes on the box, and a compute
sandbox holds its commands through its own agent instead; keeping the files
fresh would also mean sending that agent requests on a timer, and every request
wakes a sleeping sandbox ([compute backend](compute-backend.md)). So on compute
the turn removes the files at turn end: a background command keeps running and
can use access tokens it already obtained until they expire, but it can no
longer refresh its Azure or GCP sign-in. Do cloud work that needs the identity
inside the turn.
AWS keys are not renewed after the turn: a background process keeps the keys it
started with until they expire.

A turn removes its own credential files when it ends. If that fails, because
the sandbox did not answer or the worker was lost, the chat's next turn
removes them: a turn with credentials with its first write, and a turn without
credentials the first time it uses the sandbox, before sandbox setup and any
other command (`earlier-run-credentials.ts` in
`apps/worker/src/activities/agent-turn/`). That turn sends one read-only
command to look for files and writes only when it finds some; a turn that uses
no sandbox starts none for this. When files are there and the sandbox refuses to
remove them after three tries, the turn runs no command and stops with
`run_credential_files_not_removed`. When the check itself keeps failing, the
code is `run_credential_files_not_checked`. The next message tries again, and a
new chat gets its own sandbox by default. A sandbox that doesn't answer keeps
its ordinary recovery. `opengeni_run_credential_leftover_removals_total` counts
the outcomes (`removed`, `kept_for_command`, `refused`, `check_failed`).

A sandbox can also be replaced during a turn. When the provider restores the
whole machine from an image, the image brings its own copies of these files.
Before the turn uses the replacement, it removes this chat's Git and run
credential files and writes the newest Git, Codemode and run credentials it
holds. A Git token about to expire is renewed first, and renewals continue there
(`replaced-sandbox-run-files.ts`, same directory). If a step fails, the
replacement is not used: that operation fails, and the next one tries again.
Backends that restore only the workspace skip this step. E2B set to `snapshot`
takes it too, which is harmless: Opengeni restores only the workspace there.

With lazy sandbox start, a first use by the patch or image tool gets the error
as its result; the turn stops at its first shell command. Nothing runs in the
sandbox in between.

While a command of the chat still runs in the sandbox, the turn keeps only what
a normal turn end hands over to it, and checks again each time it prepares the
sandbox. A command on Opengeni compute keeps no files after its turn, here as at
a normal turn end. Chats that share a sandbox clean up only their own files. The
check needs `OPENGENI_SANDBOX_OWNERSHIP_ENABLED`.

### AWS

1. Add an IAM OIDC identity provider: provider URL = the issuer, audience
   `sts.amazonaws.com`.
2. Create the role with this trust policy (`<issuer host and path>` is the
   issuer without `https://`):

   ```json
   {
     "Version": "2012-10-17",
     "Statement": [{
       "Effect": "Allow",
       "Principal": { "Federated": "arn:aws:iam::<account id>:oidc-provider/<issuer host and path>" },
       "Action": "sts:AssumeRoleWithWebIdentity",
       "Condition": { "StringEquals": {
         "<issuer host and path>:aud": "sts.amazonaws.com",
         "<issuer host and path>:sub": "workspace:<workspace id>"
       } }
     }]
   }
   ```

   Attach the permissions agents need (for example the read-only policies in
   [step 3 below](#3-customer-create-the-role)).
3. `PUT …/cloud-identities/aws` with
   `{"roleArn":"arn:aws:iam::<account id>:role/<name>","region":"<region>","federation":"web_identity"}`.
   A role saved earlier through `…/aws-role` keeps its external ID and keeps
   working; saving it here with `web_identity` switches it.

### Azure

1. Create an app registration (or a user-assigned managed identity) in the
   tenant.
2. Add a federated credential to it: issuer = the issuer, subject
   `workspace:<workspace id>`, audience `api://AzureADTokenExchange`
   (Entra's "Other issuer" scenario, or
   `az ad app federated-credential create` /
   `az identity federated-credential create`).
3. Grant it Azure RBAC roles on exactly what agents may use, for example
   Reader on a resource group, or Key Vault Secrets User on one key vault.
4. `PUT …/cloud-identities/azure` with
   `{"tenantId":"<tenant id>","clientId":"<application or managed identity client id>","subscriptionId":"<optional>"}`.

### Google Cloud

1. Create a workload identity pool and an OIDC provider in it: issuer URI =
   the issuer, allowed audiences left at the default (the provider's own
   name), attribute mapping `google.subject=assertion.sub`, and an attribute
   condition that accepts only the workspaces you mean, such as
   `assertion.sub == 'workspace:<workspace id>'`. Without a condition the
   pool accepts every workspace in the organization, so never grant a
   `principalSet://…/*` of such a pool; grant the single `principal://…`
   below.
2. Either grant roles directly to
   `principal://iam.googleapis.com/projects/<project number>/locations/global/workloadIdentityPools/<pool>/subject/workspace:<workspace id>`,
   or create a service account, grant it the roles, and grant that principal
   Workload Identity User (`roles/iam.workloadIdentityUser`) on it.
3. `PUT …/cloud-identities/gcp` with
   `{"workloadIdentityProvider":"projects/<project number>/locations/global/workloadIdentityPools/<pool>/providers/<provider>","serviceAccountEmail":"<optional>","projectId":"<optional>"}`.

Each workspace has its own subject, so a trust written for one workspace never
accepts another's token, even inside the same organization. Opengeni's own
platform identities (an instance's managed identity, a GKE service account)
are never handed to workspaces: one platform identity serves every
workspace, so a per-workspace subject is the only boundary a cloud can check.

### Private installs: a static issuer

AWS and Azure fetch the issuer's discovery document and keys from the
internet. An install on a private network publishes those two documents to a
public bucket (S3, Azure Blob Storage or Google Cloud Storage) and names that
bucket as its issuer. Only public keys go there; the signing key stays in
Opengeni's database, encrypted.

1. Create a bucket (or Blob container) that anyone can read, for example
   `gcloud storage buckets add-iam-policy-binding gs://<bucket>
   --member=allUsers --role=roles/storage.objectViewer`, an S3 bucket policy
   allowing `s3:GetObject` to `*`, or a container with blob-level public
   access. Only the issuer documents go in it.
2. Give Opengeni's file storage identity (the one `OPENGENI_OBJECT_STORAGE_*`
   configures; it must be the same backend) permission to write objects in
   that bucket. If Opengeni's file storage is elsewhere, skip this and leave
   `OPENGENI_IDENTITY_ISSUER_BUCKET` unset: copy the documents yourself (step 4).
3. Set, on the API:

   ```bash
   OPENGENI_IDENTITY_ISSUER_URL=https://storage.googleapis.com/<bucket>   # or https://<bucket>.s3.<region>.amazonaws.com, https://<account>.blob.core.windows.net/<container>
   OPENGENI_IDENTITY_ISSUER_BUCKET=<bucket or container>
   ```

   and the same `OPENGENI_IDENTITY_ISSUER_URL` on the worker, which names the
   issuer in its tokens and messages.
4. Without a bucket setting, copy the documents by hand after the first save
   and before each rotation: fetch this deployment's own
   `/v1/organizations/<organization id>/identity/jwks.json` and
   `…/identity/.well-known/openid-configuration` and upload them to the same
   paths under `OPENGENI_IDENTITY_ISSUER_URL`. Rotation refuses until the
   public `jwks.json` lists the next key, then waits a day.

The issuer is then `<OPENGENI_IDENTITY_ISSUER_URL>/v1/organizations/<organization id>/identity`,
and Opengeni writes `…/jwks.json`, `…/.well-known/openid-configuration` and
`…/.well-known/oauth-authorization-server` under it whenever a workspace
cloud identity is saved and whenever the key rotates. `GET …/cloud-identities`
shows the issuer to trust. If a write fails the save still succeeds and the
API logs why; `POST /v1/organizations/<id>/identity/publish` (organization
owners and admins; `publishOrganizationIdentityIssuer` in the SDK) writes the
documents again and answers with what to fix. Outside apps trusting
[auto-connect](mcp-surfaces.md) tokens use the same issuer.

Changing `OPENGENI_IDENTITY_ISSUER_URL` changes every organization's issuer,
so every cloud trust must be updated; set it before the first trust.

### Rotating the signing key

`POST /v1/organizations/<id>/identity/rotate` (organization owners and admins,
with a credential for every workspace; `rotateOrganizationIdentityIssuer` in
the SDK) rotates without a moment when a
cloud lacks a key: the issuer always publishes the next key ahead of time, so
rotation makes it the signing key, keeps the old one published as the
previous key (tokens it signed stay valid for their hour), adds a new next
key and publishes the documents again. An issuer created before rotation
existed has no next key yet: its first rotation only publishes one
(`"promoted": false`); rotate again after clouds have refetched the keys.

Clouds and bucket caches keep fetched keys for a while, so the next key
starts signing only a day after it was published: a rotate before then
answers 409 with the time to rotate after, so a repeated or retried rotate
never signs with a key a cloud has not fetched. With
`OPENGENI_IDENTITY_ISSUER_URL`, the next key counts as published once the
public `jwks.json` there lists it: rotate checks that copy first, writes the
current keys when Opengeni has the bucket (refusing if the write fails),
and starts the day again if the copy had lost the next key or could not be
read. Every write (rotate, publish, a save) does the same, and a partial
write leaves the next key unpublished until a complete one. Without a
bucket the operator copies the documents, and rotate says which key is
missing until they do; a copy restored later starts its day again only if a
rotate saw it missing, so after restoring one wait a day before rotating.
Google Cloud providers that were given uploaded keys
(`--jwk-json-path`) need the new `jwks.json` uploaded after each rotation and
before the next one; providers that fetch the issuer need nothing.

## AWS IAM roles

Agents can work in AWS through an IAM role in the customer's account, with no
long-lived keys anywhere. The Opengeni worker uses its own AWS identity (the
AWS SDK default chain: EC2 instance profile, EKS IRSA or Pod Identity, ECS
task role, or environment credentials) to call `sts:AssumeRole` on the role a
workspace admin configured, with an external ID that Opengeni generated for
that workspace. Agent commands receive `AWS_ACCESS_KEY_ID`,
`AWS_SECRET_ACCESS_KEY`, `AWS_SESSION_TOKEN` and, when a region is set,
`AWS_REGION` and `AWS_DEFAULT_REGION`. They arrive through the host
run-credential path above, so they are renewed before they expire during long
turns and never enter the sandbox manifest. Sandboxes never use the cloud
metadata service for these keys; Opengeni compute sandboxes cannot reach it at
all.

The keys are added to whatever the workspace credential provider or the
embedding host supplies, and win for the same variable names. They are given
to every agent turn in the workspace on a managed sandbox, whoever or whatever
started it (members, schedules, event triggers), and any command in the turn
can read them; scope the role's permissions to what every such turn may do.
Turns on a Connected Machine do not get them. The AWS CLI is not preinstalled
in the sandbox image. To have it in every new chat, create a
[sandbox environment](rigs.md) with the setup script
`pip install --no-cache-dir awscli` and make it the workspace default;
otherwise an agent installs it when needed or uses an SDK.

### 1. Operator: turn it on and give the worker an identity

Set `OPENGENI_AWS_ROLE_CREDENTIALS_ENABLED=true` on the API and the worker
(off by default). It turns on only roles with an external ID; web identity
roles ([Cloud identities](#cloud-identities)) never need it, and do nothing
until a customer's AWS account trusts the issuer. Give the worker an AWS
identity whose only extra permission is assuming the agent roles you list by
ARN. The API needs the same permission when it reads
[AWS Secrets Manager](external-vaults.md#cloud-secret-stores) through an
external-ID role or checks a role with `…/verify`. This policy is the guard that
limits which roles a workspace admin can point Opengeni at: AWS ignores the
external ID when a role's trust policy does not require it, so never allow
`sts:AssumeRole` on a wildcard.

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Action": "sts:AssumeRole",
      "Resource": "arn:aws:iam::<customer account id>:role/opengeni-agent"
    }
  ]
}
```

Use AWS roles on deployments that serve one customer, or one AWS
organization, per worker identity. A deployment shared by unrelated customers
cannot yet tie a role to the workspace allowed to use it: any of its workspace
admins could name any role the worker policy allows, and a role whose trust
policy omits the external ID would accept it. Session names start with
`ogws-`, so a Bedrock attribution role that trusts `og-*` session names
([`amazon-bedrock.md`](amazon-bedrock.md)) never matches.

On EC2 that is the instance profile's role. When the worker runs in a
container on EC2, set the instance metadata hop limit to 2 so the container
reaches IMDSv2 (`aws ec2 modify-instance-metadata-options --instance-id <id>
--http-put-response-hop-limit 2 --http-tokens required`). On EKS use IRSA or
Pod Identity ([`amazon-bedrock.md`](amazon-bedrock.md#aws-identity-on-eks)).
A hop limit of 2 also lets other containers on the instance reach the instance
profile; that is fine when sandboxes run on Opengeni compute, which blocks
link-local addresses, but not with sandboxes as local containers on the same
instance.
The worker calls the regional STS endpoint (`sts.<region>.amazonaws.com`), so
private subnets need a NAT gateway or an STS interface VPC endpoint;
`AWS_ENDPOINT_URL_STS` overrides the endpoint.

The role's trust policy (step 3) names the worker identity's role ARN,
`arn:aws:iam::<account id>:role/<role name>`. On EC2, `aws sts
get-caller-identity` on the instance prints
`arn:aws:sts::<account id>:assumed-role/<role name>/i-…`; use the role name
from it, or the instance profile's role in the IAM console.

### 2. Workspace admin: set the role and get the external ID

```bash
curl -X PUT "$OPENGENI_URL/v1/workspaces/$WORKSPACE_ID/aws-role" \
  -H "authorization: Bearer $OPENGENI_API_KEY" -H "content-type: application/json" \
  -d '{"roleArn":"arn:aws:iam::<customer account id>:role/opengeni-agent","region":"eu-north-1"}'
```

The response's `awsRole.externalId` (`opengeni-<32 hex>`) is generated on the
first save and kept when the role, region or duration changes; deleting the
role (`DELETE …/aws-role`) and saving again issues a new one. `GET …/aws-role`
shows the current settings and whether the deployment turned the feature on.
`PUT` replaces all settings, so send every field you want to keep (to pause
it, send the same body with `"enabled": false`).
The SDK has `getWorkspaceAwsRole`, `putWorkspaceAwsRole` and
`deleteWorkspaceAwsRole` in `@opengeni/sdk/workspace-integrations`. Only
workspace admins can change it; agents cannot. Optional fields:
`region` (the STS region and the agents' `AWS_REGION`; without it the worker's
own `AWS_REGION` is used for STS and agents get no region, and with neither the
agent and the person see that a region is missing), `durationSeconds`
(900–43200, default 3600; above one hour the role's maximum
session duration must allow it, and AWS refuses more than one hour when the
worker's own identity is itself an assumed role, as with IRSA or Pod Identity,
though not with an EC2 instance profile) and `enabled` (`false` pauses it).
Keys are renewed automatically, so the default suits long turns. Changes apply
at the next turn or renewal. Disabling or deleting the role stops new keys but
does not revoke keys already issued, which stay valid until they expire; to
cut them off at once, use **Revoke active sessions** on the role in the IAM
console.

### 3. Customer: create the role

Trust policy, naming the worker's identity and the external ID from step 2.
For a self-hosted deployment in the customer's own account, both account ids
are that account:

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Principal": { "AWS": "arn:aws:iam::<account id where the worker runs>:role/<worker role>" },
      "Action": "sts:AssumeRole",
      "Condition": { "StringEquals": { "sts:ExternalId": "opengeni-<32 hex>" } }
    }
  ]
}
```

For read-only cost work, attach the AWS managed policies `ViewOnlyAccess`
(`arn:aws:iam::aws:policy/job-function/ViewOnlyAccess`) and
`AWSBillingReadOnlyAccess` (`arn:aws:iam::aws:policy/AWSBillingReadOnlyAccess`),
plus this inline policy:

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "CostOptimizationReads",
      "Effect": "Allow",
      "Action": [
        "cloudwatch:GetMetricData",
        "cloudwatch:GetMetricStatistics",
        "cloudwatch:ListMetrics",
        "compute-optimizer:Get*",
        "compute-optimizer:Describe*",
        "pi:GetResourceMetrics",
        "pi:DescribeDimensionKeys"
      ],
      "Resource": "*"
    }
  ]
}
```

Compute Optimizer recommendations need the account opted in to Compute
Optimizer. In an AWS Organizations member account, Cost Explorer data also
needs the management account to allow member accounts access to it.

CloudTrail records each session as `ogws-<first 8 characters of the workspace
id>-<chat id>`.

### When it fails

A turn never waits for or fails on the role. If `AssumeRole` fails when a turn
starts, the agent gets a notice that names the role and what to check: for
`AccessDenied`, STS's own message (which names the worker's identity, with
account ids other than the role's own left out) and the exact
`sts:ExternalId` the trust policy must require; for `ValidationError`, the ARN
and session duration; a missing region, a missing worker identity or an
unreachable STS endpoint are named as such. The chat shows a generic
credential card; the agent relays the details. The turn continues without AWS
keys, and Opengeni tries again after 30 seconds, backing off to every five
minutes. A failed renewal keeps the current keys until one minute before they
expire and retries with backoff; then they are withdrawn with the notice, so
commands never see expired keys. The workspace credential provider and the
AWS role renew on their own schedules, so a failure of one never holds back
the other. Keys are only kept for the same role settings: after the role
changes, commands get the new role's keys or none.

To check the setup, start a chat in the workspace and ask the agent to run
`aws sts get-caller-identity`: it prints the role's assumed-role ARN.

## Platform credential files in sandboxes

On a managed sandbox the platform keeps a few credentials as files that tools
read when they run: the Git provider tokens (`OPENGENI_GIT_TOKEN_FILE` and the
provider files in `OPENGENI_GIT_CREDENTIALS_DIR`), each chat's binding tokens
and personal GitHub broker passes (`<credentials dir>/sessions/<key>/`), and
the Codemode bearer (`OPENGENI_CODEMODE_TOKEN_FILE`, one file per turn attempt
in `codemode-tokens/` beside it; [below](#codemode-bearer-files-belong-to-one-attempt)).
Earlier releases kept them under
`$HOME/.opengeni`, and a managed sandbox's home directory is its workspace,
which workspace archives and snapshots save and later boxes restore. So they
now live elsewhere (`packages/runtime/src/sandbox/platform-credentials.ts`):

- **Where.** `/tmp/opengeni-credentials`, created with mode 0700 by the user
  that runs the setup command. A command that writes a credential refuses a
  path that is a link or belongs to another user. It is on the box's own disk,
  outside the workspace: a box that replaces this one, or a workspace restored
  from an archive, starts without it, and the next turn's setup and renewal
  write the files again.
- **How tools find it.** The manifest names the new paths, so a box created
  after this change sees them everywhere, terminals included. A box that was
  already running keeps the manifest it was created with, because a live box
  rejects a changed manifest environment, and that manifest names the old
  paths. Every command Opengeni runs, and every helper it installs (askpass,
  the Git credential helper, the `git`, `gh`, `glab` and `az` wrappers),
  therefore first replaces exactly the old default value with the new path. A
  path set to anything else is used as given. The wrappers themselves hold no
  credential and stay in `$HOME/.opengeni/bin`; so do the askpass script, the
  secret-free `git-bindings.json` inventory and the cached setup programs.
  The Git credential helpers, the per-chat broker routes and the per-chat CLI
  selection live beside the tokens, in the private directory. A box may mount
  `/tmp` noexec, so Git runs the helpers through `/bin/sh`
  (`credential.helper = !/bin/sh '<path>'`) and the shell reads the rest; none
  of them needs an exec bit.
- **Callers that name no file.** A caller of `@opengeni/runtime` whose sandbox
  environment leaves `OPENGENI_CODEMODE_TOKEN_FILE` unset gets the private
  directory on a managed backend too; on `local` and Connected Machines the
  default stays under HOME.
- **Connected Machines.** Untouched: the platform writes no credential files
  there, the variables are not set there, and the per-command line then
  changes nothing. On the `local` backend the files also go to
  `/tmp/opengeni-credentials` on the host.

Releases before this change wrote the files into the workspace, and those
copies were saved with it. Git setup and renewal, and the Codemode bearer seed
(which runs every turn, so a restored workspace without repositories is cleaned
too), remove the old copies once the command's paths no longer point there, but
only when HOME is the directory the command runs in (the workspace; never a
developer's home on the `local` backend) and `$HOME/.opengeni` is a real
directory: `git-token`, `codemode-token`, the provider and binding token files
in `git-credentials` and its chat directories, the per-chat files in
`codemode-tokens`, and their `.tmp.*` leftovers. Only regular files with those
names go, and only once nothing has written them for 65 minutes: during a
rolling upgrade a worker of the earlier release can still be serving a chat on
the same box and renewing its files there (Codemode every 30 minutes, Git
tokens before they expire within the hour), so its copies stay until it stops
and a later setup removes them. Links are never followed or removed, and every
other file stays, including the old helpers and broker routes, which hold no
credential.

How long an old copy stays usable, as of this change (none of these is revoked
at the provider when a turn ends; renewal stops and the file stays until it
expires or the next setup replaces it):

- **GitHub App installation tokens** (`git-token`, `github-token`, binding
  tokens of App repositories): one hour from minting, set by GitHub.
- **Codemode bearer**: one hour from minting, and the API refuses it as soon
  as its turn attempt is no longer the live one.
- **Personal GitHub broker pass**: five minutes, and the broker refuses it once
  its turn attempt is no longer current.
- **GitLab, Azure DevOps and other host-provided binding tokens**: whatever the
  embedding host issues. Opengeni sets no lifetime; a host that hands out a
  long-lived token should rotate it.

Archives taken before the upgrade still contain the copies that were present
when they were taken, and a workspace whose sandbox never runs again is not
cleaned. Limits that remain:

- Modal's opt-in `snapshot_filesystem` persistence
  (`OPENGENI_MODAL_WORKSPACE_PERSISTENCE`) saves the whole machine, `/tmp`
  included, and a session already saved in that mode can keep it across
  restores. That includes run credentials and the Azure CLI's sign-in taken
  while a turn runs (short-lived tokens, which expire within the hour). The default `snapshot_directory` and `tar` modes save
  only the workspace.
- A personal GitHub broker pass is still staged for a moment in
  `/workspace/.opengeni/git-broker-seeds/` (the sandbox file editor writes only
  inside the workspace). The setup command moves it into the private directory
  and deletes the staged file in the same command, and a failed setup deletes it
  too. A worker that stops in between leaves the staged file; every later setup
  and Codemode seed removes staged files older than ten minutes.
- During a rolling upgrade a turn served by an older worker still writes the
  old paths in the workspace, so workspace captures taken while it runs, and
  for 65 minutes after its last write, can contain those copies.

### Codemode bearer files belong to one attempt

On a managed sandbox every command Opengeni runs for a turn exports
`OPENGENI_CODEMODE_TOKEN_FILE` naming that turn attempt's own file
(`codemode-tokens/attempt-<hash of chat and attempt>`,
`packages/runtime/src/sandbox/codemode-token.ts`). The attempt seeds and
renews only that file. A process the command leaves running (a background
poller, a preview server) keeps reading it after the attempt ends, so it keeps
that attempt's bearer, which the API then refuses as a stale caller
(`agent_attempt_caller_stale`). A later turn in the same chat writes a
different file, so an older process never reads a later attempt's bearer. Connected Machines
already behave this way: each command receives its own attempt's bearer in
its environment.

A file stays until nothing has written it for 65 minutes (its bearer has
expired by then), so an older process gets the explicit refusal rather than a
missing file; each seed and renewal then removes such expired attempt files.
The sweep matches only the `attempt-` names: the earlier release's per-chat
files (the bare hash) are left alone, because a worker of that release may
replace one at any moment during a rolling upgrade.
Commands a person runs through the app (terminal, file and Git operations)
name no bearer file (`/dev/null`), like the box's terminal server.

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
  another user. A directory that was already there is set to mode 0700, and a
  link left there under one of the sign-in file names is removed before a new
  sign-in, never written through. It is on the box's own
  disk, outside the workspace: a box that
  replaces this one, or a workspace restored from an archive, starts without
  it, and the hook signs in again at the start of the next turn.
- **How commands find it.** `AZURE_CONFIG_DIR` is not part of the sandbox
  manifest, because a live box rejects a changed manifest environment. The hook
  sets it for its own sign-in. Every command Opengeni runs for the agent
  selects the directory when the hook created it on that box, and the hook
  installs the same line in `/etc/profile.d` for login shells such as a
  person's terminal. It can do that only where it may write `/etc/profile.d`,
  which needs root, as the Git CLI wrapper's line does. In a sandbox whose
  commands run as another user, a login shell does not get the line: `az` in
  a person's terminal is then not signed in, and signing in there by hand
  would save the sign-in in the workspace. Run
  `export AZURE_CONFIG_DIR=/tmp/opengeni-azure-cli` in that terminal instead.
  `az`, and tools that call it (Terraform's Azure CLI
  authentication, the Azure SDKs' CLI credential), then use the hook's
  sign-in. An `AZURE_CONFIG_DIR` that is already set wins: in the box's
  environment through `OPENGENI_SANDBOX_ENV_ALLOWLIST` (the hook then signs in
  there, so leave it unset unless you mean to choose the location), or in a
  command the agent writes. The hook refuses one from the box's environment
  that would put the sign-in back into archives: a directory inside the
  workspace once links and `..` are resolved (whatever HOME is), a path that
  is not absolute, and a path it cannot check.
- **When the hook refuses.** A refusal (that `AZURE_CONFIG_DIR`, a
  `/tmp/opengeni-azure-cli` that is a link or another user's, or an earlier
  sign-in in the workspace that cannot be removed) does not fail the turn. The
  turn starts without the sign-in, and the agent gets a setup notice that says
  what is wrong and not to run `az login` itself, because its own sign-in
  would then be saved in the workspace. The hook runs again at the start of
  the next turn.
  When a turn moves between a managed box and a Connected Machine, the routing
  session adds the line only to the commands it sends to the managed box
  (`managedBackendCommandPrefix` in
  `packages/runtime/src/sandbox/routing/routing-session.ts`), whichever one the
  turn started on.
- **What else lives there.** Everything the Azure CLI keeps in its
  configuration directory: settings from `az config set`, and extensions when
  the image does not set `AZURE_EXTENSION_DIR`. They no longer survive a
  replaced box. The stock sandbox image keeps extensions in
  `/opt/az/extensions`.
- **Rotation.** A new secret reaches new sandboxes only. A sandbox that is
  already running keeps the environment it was created with, like every
  deployment variable, so the hook and the agent's commands there keep the old
  secret until that sandbox is replaced by a new one. When you rotate, add the
  new secret and keep the old one valid until the running sandboxes have been
  replaced; once the old one is revoked, `az` fails on a sandbox that still
  has it. The hook also records which service principal and secret the
  directory is signed in with, and signs in again when the sandbox's
  environment has a different one. That covers a directory that outlived its
  environment, for example a sandbox created from a whole-machine snapshot.
- **Connected Machines.** The hook never runs there and its commands never
  get the line, so the machine's own Azure CLI sign-in is untouched. On the `local` backend the hook's sign-in also goes to
  `/tmp/opengeni-azure-cli`, not to the developer's own `~/.azure`, and the
  hook installs nothing in that machine's `/etc/profile.d`.

Releases before this change signed in under `.azure` in the workspace, and
that copy was saved with the workspace. At the start of a turn the hook removes
it when the home directory is the workspace and the service principal store
there has an entry for both the service principal and the tenant the
deployment signs in with (in
`service_principal_entries.json`, or `accessTokens.json` from Azure CLI
releases before 2.30): it deletes the CLI's sign-in files in that directory
(`service_principal_entries.json`, `accessTokens.json`,
`msal_token_cache.json`, `msal_http_cache.bin`, `azureProfile.json`) and
nothing else. It waits until none of those files was written for 95 minutes:
during a rolling upgrade a worker of the earlier release can still be using
that sign-in on the same box, and the Azure CLI rewrites its token cache when
it gets a new access token, which Microsoft Entra ID issues for 60 to 90
minutes. A later turn then removes them. If it cannot delete them, the hook
stops and the agent is told, rather than leaving the secret in the workspace
unnoticed. Settings, extensions and every other file stay, and a `.azure`
directory without that service principal is not touched. Another account that
was signed in under the same directory shares its token cache and has to sign
in again. Workspace archives and snapshots taken before the upgrade still
contain the old copy, and a workspace whose sandbox does not run again is not
cleaned, so rotate the service principal secret after upgrading.

Two limits remain. Two kinds of copy save the whole machine, `/tmp` included.
Modal's opt-in `snapshot_filesystem` persistence
(`OPENGENI_MODAL_WORKSPACE_PERSISTENCE`) does; the default
`snapshot_directory` and `tar` modes save only the workspace. And Opengeni
compute (`OPENGENI_SANDBOX_BACKEND=compute`) saves a sleeping sandbox's
memory and whole disk in its archive storage
([`compute-backend.md`](compute-backend.md)). That copy wakes the same
sandbox, not later ones, but the sign-in is in it, so rotating the secret
matters there too. And the secret is still an environment variable of the
sandbox, so a command that prints it puts it in the session's history.
