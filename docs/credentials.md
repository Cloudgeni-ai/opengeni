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
(off by default). Give the worker an AWS identity whose only extra permission
is assuming the agent roles you list by ARN. This policy is the guard that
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
  restores. The default `snapshot_directory` and `tar` modes save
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
- **Rotation.** The hook records which service principal and secret the
  directory is signed in with and signs in again when the configured one
  differs, so a rotated secret takes effect at the next turn on a box that was
  already signed in.
- **Connected Machines.** The hook never runs there and its commands never
  get the line, so the machine's own Azure CLI sign-in is untouched. On the `local` backend the hook's sign-in also goes to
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
