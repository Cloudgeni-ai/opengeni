# Local development

How to run Opengeni from a checkout, configure it, and verify a change. For
production deployment see [`deployment.md`](deployment.md); for the launcher's
internals (worktree isolation, port selection, native infrastructure, artifact
kernel) see [`deployment.md` § Local Development Stack](deployment.md#local-development-stack).

## Prerequisites

- Linux or macOS; on Windows, run the full stack inside WSL2. Keep the checkout and executable tools in the same environment. An agent's isolated sandbox is not automatically your physical computer.
- Bun at the exact version in `.bun-version`, plus Git, Bash and curl.
- Docker, for local Postgres, NATS, Temporal, and Garage when the daemon is up. The agent sandbox defaults to `local` (this machine). Set `OPENGENI_SANDBOX_BACKEND=docker` to run the agent in the local sandbox image instead.
- rustup and a C compiler only when a matching verified artifact-runtime prebuilt is unavailable or when the optional relay needs a source build. The artifact kernel uses its checked-in exact Rust toolchain.
- Model credentials for real agent runs. They are not required to start the app; use Organization settings → Models afterward. The `OPENGENI_OPENAI_API_KEY` example is commented out and empty.

The `local` agent sandbox needs Node and either `setsid` or Python 3 for
isolated shell process groups (macOS uses Python 3). If Node is installed through
NVM or another custom executable directory, add `PATH` to
`OPENGENI_SANDBOX_ENV_ALLOWLIST` in `.env` and restart the stack so the sandbox
can find it.

Run `bun run dev:check` to collect missing prerequisites without starting services.
`bun run dev`, `dev:check` and `dev:tools` work straight after `git clone`,
before `node_modules` exists: the launcher checks prerequisites using only Bun
built-ins, then `bun run dev` runs `bun install --frozen-lockfile` on every start.
Keep that pre-install code free of package imports; the
`scripts/check-development-bootstrap.ts` CI guard enforces it.
A cold first start can take a few minutes while services compile for the first
time. The launcher reports which services it is still waiting for every 30
seconds and stops after `OPENGENI_DEV_READINESS_TIMEOUT_SECONDS` (default 600),
listing the services that never answered; a service that exits stops it at once.
The native infrastructure path additionally needs PostgreSQL server/client tools
(`pg_config`, `psql`, `pg_isready`, `initdb`, `pg_ctl`) with `pgcrypto` and
`vector` extensions, NATS server, Temporal CLI and the selected object-storage
server. The Docker path needs a responding daemon and Compose; an installed
Docker CLI alone is not enough. Follow the checker diagnostics for your host,
rather than copying Linux package commands to macOS or Windows. Native process
supervision is supported on Linux/WSL2; use a running Docker daemon on macOS.
`bun run dev:tools` prints the project-local tool installation plan without
changing the machine. `bun run dev:tools -- --install` explicitly installs its
supported pinned binaries; it does not install OS packages or Rust, and does not
modify your shell profile. The launcher adds the exact tool directory to its
own `PATH`.

## Start the full stack

```bash
bun run dev
```

`bun run dev` installs dependencies, creates `.env` from `.env.example` when
missing, runs migrations, and starts the API, both workers (control and turn),
artifact services and web app. Connected Machines is optional and off in a fresh
checkout; set `OPENGENI_SANDBOX_SELFHOSTED_ENABLED=true` to prepare and start its
relay. Existing explicit values are preserved. With
`OPENGENI_DEV_BACKEND=auto` (the default), it uses Docker when the daemon is
reachable and otherwise starts PostgreSQL, NATS, Temporal, and Garage as native
processes. Set the backend explicitly to `docker` or `native` when required.
An invocation's `OPENGENI_DEV_BACKEND` takes precedence over `.env`; when unset,
the file's setting remains effective. An explicit `docker` request fails if the
daemon is unavailable instead of silently starting native infrastructure.

The development web server forwards `/v1` requests to `VITE_API_BASE_URL`
(the API port selected by the launcher), matching production ingress routing.
OAuth callbacks can therefore return to the public web origin without landing
on the application's "Page not found" screen.

The native infrastructure path is intended for Linux/WSL2 hosts without Docker.
It changes a copied `OPENGENI_SANDBOX_BACKEND=docker` default to
the in-process `local` sandbox provider, while preserving explicit remote
providers such as Modal or OpenSandbox. Fresh storage uses Garage; existing
native MinIO state is preserved, and incompatible provider changes fail with a
diagnostic rather than silently using empty storage. MinIO remains an explicit
compatibility option (`OPENGENI_OBJECT_STORAGE_FIXTURE=minio`). Switching an
existing project requires a deliberate backup/migration; selecting Garage is
not a migration command. `bun run dev:down` stops this worktree's selected
infrastructure; `bun run dev:clean -- --yes` also removes its data and
`.env.runtime` without touching another worktree or unrelated Docker state.

The first development start also prepares the current-host editable-artifact
kernel. It reuses only a source-matched verified installation or prebuilt;
unavailable downloads fall back to an explicit source build. Published native
runtime releases are immutable and bound to the exact source commit and target;
setup verifies release provenance, archive digests and kernel receipts before
use. Anonymous release downloads are preferred, with authenticated exact-source
Actions artifacts as a fallback. CI publishes a complete native matrix only
after successful canonical main CI; a just-merged or modified checkout may need
a source build until matching assets exist. Download-cache reuse rechecks provider
metadata; already prepared installations can be reused offline without Rust.
No unrelated latest binary is substituted. For a source build,
Opengeni reads `packages/artifact-tool/kernel/rust-toolchain.toml` and
invokes Cargo and rustc through `rustup run <exact-pin>`; unrelated Homebrew or
system Rust binaries earlier on `PATH` are ignored. Cargo is also bound to the
pinned toolchain's absolute compiler path, so ambient compiler/wrapper variables
and user Cargo configuration cannot substitute another rustc. Missing pinned
toolchains and declared targets are installed without changing the rustup
default or the shell `PATH`. Set `RUSTUP_AUTO_INSTALL=0` to forbid that setup
and receive the exact manual install command instead.

The artifact kernel and Connected Machines relay are separate dependencies.
Turning off Connected Machines does not turn off editable artifacts. An opted-in
relay is built before application startup, so its cold compilation does not
compete with readiness checks on a small host.

Local desktop and terminal viewers initialize their own persistent stream-signing
secret even when Connected Machines are disabled. The launcher preserves supplied
stream or delegation secrets; generated local/test secrets stay in the worktree's
mode-0600 `.env` and remain stable across restarts.

`bun run dev` isolates each checkout/worktree (project from the directory name,
free host ports, loopback URL rewrite including `nats://`, `.env.runtime`
overlay for `dev:*`/`db:*`). Copied `.env` host-port pins are ignored unless
`OPENGENI_PIN_PORTS=1`. Native and Docker warm restarts reuse only a healthy
recorded stack's generated ports.

The API, the web app, and the published Docker infrastructure ports bind
`127.0.0.1`, because the API runs in `local` access mode without authentication
and the default `local` sandbox runs agent commands directly on this computer. A
copied `OPENGENI_API_HOST` does not change that. Loopback keeps other devices
out; it does not authenticate programs on this computer, so treat the local API
like any other unauthenticated local service. Set `OPENGENI_DEV_BIND_HOST=0.0.0.0`
only when you deliberately want other devices, for example on a private tailnet,
to reach the stack; it exposes all of those services on every interface.

A web page open in your browser can also reach a loopback port, so the local API
(`local` access mode in the `local` environment) guards browser access itself
(`apps/api/src/http/local-browser-boundary.ts`):

- It answers only requests whose `Host` names this computer, in two classes.
  Browser addresses are `127.0.0.1`, `localhost`, `[::1]`, a specific
  `OPENGENI_API_HOST`, and the hosts of `OPENGENI_WEB_BASE_URL`,
  `OPENGENI_PUBLIC_BASE_URL`, `OPENGENI_GITHUB_APP_MANIFEST_BASE_URL`, and
  `OPENGENI_LOCAL_ALLOWED_ORIGINS`. Sandbox addresses are
  `host.docker.internal` (only with `OPENGENI_SANDBOX_BACKEND=docker`) and the
  hosts of `OPENGENI_MCP_URL` and `OPENGENI_MCP_INTERNAL_URL`, such as the
  Docker sandbox route below or a Modal tunnel. A sandbox address serves only
  the Codemode, first-party MCP, and Git broker routes, and refuses any request
  that carries an `Origin` or `Sec-Fetch-Site` header. Every other `Host` gets
  403, so a tunnel reaches the API only when one of these settings names it.
  This blocks DNS rebinding, where a site makes its own name resolve to
  `127.0.0.1`: the site's name is none of these, and a page served under a
  sandbox name (for example `host.docker.internal` from a hostile resolver)
  reaches only the sandbox routes, never with its own `Origin`.
- A request that carries an `Origin` must come from this stack's web app
  (`OPENGENI_WEB_BASE_URL`, default `http://127.0.0.1:3000`, or
  `OPENGENI_PUBLIC_BASE_URL`, under any loopback name), from the API's own
  address on a browser address, or from an exact origin listed in
  `OPENGENI_LOCAL_ALLOWED_ORIGINS` (comma-separated, for example
  `http://127.0.0.1:5173`). Other origins, including other local ports and
  `null`, get 403 before any route runs, and the local API never answers with
  wildcard CORS. `OPENGENI_CORS_ALLOW_ORIGIN_REGEX` does not apply here. The
  launcher always adds its printed `http://127.0.0.1:<web port>` URL.

A refused browser request usually shows up in the browser only as a CORS error,
so the API logs a warning naming each distinct refused `Host` or `Origin` once,
with the setting to change. The SDK, curl, host-app servers such as the
examples, and sandbox callbacks send no `Origin` and are unaffected. With
`OPENGENI_DEV_BIND_HOST=0.0.0.0`, set `OPENGENI_WEB_BASE_URL` and
`VITE_API_BASE_URL` to the address other devices use (for example
`http://homeserver:3000` and `http://homeserver:8000`) so the API admits it.
Managed and configured access modes, and deployments that set another
`OPENGENI_ENVIRONMENT` such as the Helm examples, keep their CORS policy.

Docker sandboxes call the API for Codemode, first-party MCP, and the personal
Git broker. Docker Desktop (macOS, Windows) forwards `host.docker.internal` to
the loopback API. A Linux Docker Engine container, including WSL2 without
Docker Desktop, reaches the host only through its network's bridge gateway, so
with `OPENGENI_SANDBOX_BACKEND=docker` on Linux the launcher runs
`scripts/dev-sandbox-bridge.ts`: a forwarder bound to the gateway address of this
worktree's Compose network (which every sandbox joins) on the API port. It
relays only the Codemode, MCP, and Git broker routes, refuses peers outside that
network's subnet (only its content-free health probe answers any peer, because
hosts that source-NAT loopback-routed traffic make the launcher's own probe
arrive from a LAN address), and sets `OPENGENI_MCP_URL` (also written to `.env.runtime`)
so sandboxes use it. With `OPENGENI_DEV_BIND_HOST=0.0.0.0` the API already
listens there, so the launcher only sets `OPENGENI_MCP_URL`. An explicit
non-loopback `OPENGENI_MCP_URL` is kept. Rootless Docker keeps its gateway in a
separate network namespace, so no route is published; set `OPENGENI_MCP_URL` to
a sandbox-reachable address there. A host firewall such as ufw must allow the
Compose bridge to reach the API port. The route narrows exposure but does not
authenticate: like `host.docker.internal` under Docker Desktop, any container on
this worktree's Compose network can call those routes as the local user.

Wait for the aggregate readiness message, then open the printed web URL and
check that the app renders. If a model is connected, verify an assistant reply
and a harmless command in the default sandbox; a sandbox-free model response
does not test agent compute. Otherwise verify the model-connection screen and
complete that step when credentials are available. Keep the exact foreground
launcher running; Ctrl-C stops its application processes, and `dev:down` stops
this project's infrastructure. Do not kill processes by name or delete data as
a restart workaround.

Default URLs:

- Web app: `http://127.0.0.1:3000`
- API health: `http://127.0.0.1:8000/healthz`
- NATS monitor: `http://127.0.0.1:8222`
- Object storage: Garage `http://127.0.0.1:3900` for fresh Docker/native projects,
  or MinIO `http://127.0.0.1:9000` for existing/explicit MinIO projects
- Temporal gRPC: `127.0.0.1:7233`
- Native Temporal UI: `http://127.0.0.1:8233`

## Manual startup

Use this when you want separate terminals for each long-running process:

```bash
bun install
docker compose up -d postgres nats temporal garage
bun scripts/dev-native-storage.ts provision .
bun run db:migrate
docker build -f docker/sandbox.Dockerfile -t opengeni-sandbox:local .
bun run dev:api
bun run dev:worker:control
bun run dev:worker:turn
bun run dev:web
```

The control and turn workers poll separate Temporal task queues, so both must run.
A stack with only the control worker serves the API and web app normally but never
executes an agent turn.

## Configuration

Copy `.env.example` to `.env` and configure at least:

- `OPENGENI_DATABASE_URL`
- `OPENGENI_NATS_URL`
- `OPENGENI_TEMPORAL_HOST`
- `OPENGENI_TEMPORAL_API_KEY` when using Temporal Cloud (enables TLS automatically)
- `OPENGENI_STARTUP_DEPENDENCY_RETRY_*` if dependencies need longer startup windows
- `OPENGENI_DEV_BACKEND` when automatic Docker/native selection is not desired
- `OPENGENI_OPENAI_PROVIDER`
- OpenAI or Azure OpenAI credentials
- Extra OpenAI-compatible servers, AI Gateway, OpenRouter, Codex, and SuperGrok: see
  [Configuring inference](model-providers.md#configuring-inference)
- `OPENGENI_SANDBOX_BACKEND`
- `OPENGENI_SANDBOX_PREPARATION_PROFILES` when sandbox credentials or lifecycle hooks are needed

If you are migrating from the pre-Opengeni codebase, move the old `.env` aside
and create a fresh one from `.env.example`; old `INFRA_AGENT_*` names are no
longer read.

Sandbox preparation profiles are explicit. Model provider credentials are not
automatically exposed inside sandboxes unless configured. Sandbox preparation
profiles and env allowlists can make host credentials available to agent
sandboxes, so review `.env` before running live sessions.

### Access modes

There are three product access modes, selected by `OPENGENI_PRODUCT_ACCESS_MODE`:

- `local`: local development bootstrap account/workspace, subject `dev`, broad permissions.
- `configured`: self-hosted or embedded deployments using configured deployment keys or delegated bearer tokens from a parent product.
- `managed`: Opengeni owns email/password sign-up through Better Auth, workspaces, organization and workspace API keys, prepaid Stripe credits, usage, and limits.

The optional deployment shared-key boundary is still available for infra smoke
tests and simple self-hosting. Ordinary clients send it as
`x-opengeni-access-key`; organization API keys and delegated tokens use
`Authorization: Bearer ...`. Valid first-party delegated bearers can enter the
`/v1` API without copying the static deployment key, then remain constrained by
normal route authorization. See
[`deployment.md` § Security Boundary](deployment.md#security-boundary).

### Object storage

For local Garage, keep S3-compatible storage and both object-storage endpoints:

```bash
OPENGENI_OBJECT_STORAGE_BACKEND=s3-compatible
OPENGENI_OBJECT_STORAGE_ENDPOINT=http://127.0.0.1:3900
OPENGENI_OBJECT_STORAGE_INTERNAL_ENDPOINT=http://garage:3900
OPENGENI_OBJECT_STORAGE_SANDBOX_ENDPOINT=http://garage:3900
# Prefer unset: `bun run dev` sets OPENGENI_DOCKER_NETWORK=${COMPOSE_PROJECT_NAME}_default
```

For private remote browser access, set the public endpoint to the reachable
HTTPS storage origin and keep `OPENGENI_OBJECT_STORAGE_INTERNAL_ENDPOINT` on
loopback. The local artifact materializer validates the internal endpoint used
for server-side storage requests (falling back to the public endpoint if unset).

The public endpoint is embedded in browser-facing signed URLs. The internal
endpoint is used by API and worker storage requests, while the sandbox endpoint
is supplied to Docker agent containers. The two private endpoints may share the
same address when those processes use one Docker network. Presigned URLs
generated for one host are not safely interchangeable with another because the
host is part of the S3 signature.

For production deployments, use the native provider object store instead of
running Garage or MinIO manually:

```bash
OPENGENI_OBJECT_STORAGE_BACKEND=azure-blob
OPENGENI_OBJECT_STORAGE_BUCKET=opengeni-files
OPENGENI_OBJECT_STORAGE_AZURE_CONNECTION_STRING=...
```

`OPENGENI_OBJECT_STORAGE_BUCKET` maps to the Azure Blob container. The API uses
SAS URLs for browser upload/download and server-side reads for document
indexing. Sandboxes receive attached Azure Blob files through sandbox file
materialization before the agent starts. To run without a storage key (Shared
Key turned off on the account), set
`OPENGENI_OBJECT_STORAGE_AZURE_AUTH=deployment_identity` or `managed_identity`
with `OPENGENI_OBJECT_STORAGE_AZURE_ACCOUNT_NAME` instead of the connection
string; see "Azure Blob without Shared Key" in
[deployment.md](deployment.md#azure-blob-without-shared-key).

AWS S3 uses `OPENGENI_OBJECT_STORAGE_BACKEND=aws-s3` plus
`OPENGENI_OBJECT_STORAGE_REGION`; prefer IRSA/EKS Pod Identity over static keys.
GCS uses `OPENGENI_OBJECT_STORAGE_BACKEND=gcs` plus
`OPENGENI_OBJECT_STORAGE_GCS_PROJECT_ID`; prefer GKE Workload Identity over
service-account JSON. For AWS S3 and GCS file resources, Opengeni materializes
attached files in sandboxes through short-lived signed downloads.

Docker sandbox file resources from local S3-compatible storage are materialized
into the sandbox before the run. Attach file resources before the first run when
using the Docker backend.

### Modal sandboxes

For Modal runs, configure the Modal sandbox variables in `.env.example`. Private
registry images use `OPENGENI_MODAL_IMAGE_REGISTRY_SECRET`; the global
`OPENGENI_MODAL_IMAGE_REF` is warmed at worker boot and remains the logical base
image identity for every Sandbox Environment. Optional `OPENGENI_MODAL_SANDBOX_CPU` and
`OPENGENI_MODAL_SANDBOX_MEMORY_MIB` values reserve physical CPU cores and MiB of
memory for every new box and remain stable through resume and replacement.
Every new box also carries hard ceilings (`OPENGENI_MODAL_SANDBOX_CPU_LIMIT`,
`OPENGENI_MODAL_SANDBOX_MEMORY_LIMIT_MIB`, and the `OPENGENI_MODAL_UNPAID_*`
values for unpaid organizations; see [deployment](deployment.md), "Free
compute bounds").
Optional `OPENGENI_MODAL_REGIONS` (comma-separated, for example `eu`) pins every
new box, including snapshot restores, to Modal regions near the workers. Every
setup step and tool call is a worker-to-box round trip, so distance shows up in
every command; Modal bills region selection as a compute multiplier.
A verified Sandbox Environment provider image may accelerate physical cold create,
but never replaces that logical lease identity. Explicit Sandbox Environment image overrides
are disabled. The registry
Secret lookup uses the configured `OPENGENI_MODAL_TOKEN_ID` /
`OPENGENI_MODAL_TOKEN_SECRET` client, so embedded hosts do not need to also set
standard `MODAL_TOKEN_ID` / `MODAL_TOKEN_SECRET` env vars or provide a
`~/.modal.toml` profile.

Keep `OPENGENI_MODAL_IMAGE_REF` aligned with the API release's browser controller.
The default uses the verified digest from the official desktop image publication;
Helm's `desktop.imageRef` uses the same pin. An older controller can still speak
protocol v1 while lacking newer actions or focused DOM reads. Those exact schema
or route mismatches report an unsupported-controller error with an image-update
instruction, without retrying actions or restarting a live browser. After updating
the deployment setting, use a fresh sandbox to verify the new image; existing
sandbox leases retain their image and open tabs.

### OpenSandbox

For OpenSandbox runs, set `OPENGENI_SANDBOX_BACKEND=opensandbox`, a private
`OPENGENI_OPENSANDBOX_BASE_URL`, `OPENGENI_OPENSANDBOX_API_KEY`, an
immutable `OPENGENI_OPENSANDBOX_IMAGE` digest, and configured object storage.
Kubernetes deployments can use the optional pinned upstream platform wrapper
under `deploy/stacks`; it keeps the lifecycle service private and its lifecycle
routes Secret-backed. Exec and files stay on that ClusterIP server-proxy.
Channel B uses signed URI-mode ingress when
`OPENGENI_OPENSANDBOX_SIGNED_ENDPOINTS=true` (default off: lifecycle proxy,
in-box curl, and API frame-proxy). OpenSandbox v1 uses exact ID-addressed
attach, renewable provider TTL, and portable `/workspace` tar archives in
object storage. A desktop-class image advertises ttyd PTY and
desktop/recording; native OpenSandbox snapshots and `runAs` stay unavailable.
See [`deployment.md` § Optional OpenSandbox Kubernetes provider](deployment.md#optional-opensandbox-kubernetes-provider).

### boxd

For [boxd](https://boxd.sh/?ref=opengeni) runs, set `OPENGENI_SANDBOX_BACKEND=boxd`
and `OPENGENI_BOXD_API_KEY` (create one with `boxd auth keys create <name>`).
Each sandbox is one isolated boxd machine, a Linux microVM with a persistent
disk; the API key never enters it. Optional settings:

| Variable | Meaning |
| --- | --- |
| `OPENGENI_BOXD_ORG` | The org that owns the machines. Unset: the API key's org. |
| `OPENGENI_BOXD_REGION` | `fra` or `nyc`. Unset: the boxd default. |
| `OPENGENI_BOXD_VCPU` | Machine size: `1`, `2`, `4` or `8` vCPUs, with 4 GiB of memory per vCPU. Unset: the org's default size. |
| `OPENGENI_BOXD_SNAPSHOT` | Start every machine from this boxd snapshot, for example one with your tools installed. The machine keeps the snapshot's size, so this cannot be set together with `OPENGENI_BOXD_VCPU`. |
| `OPENGENI_BOXD_NAME_PREFIX` | Machine names are this prefix plus 12 hex characters. Default `opengeni-`. |

Commands run to completion with plain pipes (no PTY, so no `write_stdin`), as
the machine's user with passwordless `sudo`, and the session environment goes
with every command. Relative paths stay in `/workspace`; absolute paths reach
the whole machine. Files move through the boxd file API, and `{{secretfile:…}}`
files are written with mode 0600 through it, never in a command. A stopped or
hibernated machine is started or woken on the next call. The workspace
checkpoint is Opengeni's portable `/workspace` tar archive, and an idle drain
deletes the machine as with other managed backends. Ports are published on
demand through a named HTTPS proxy per port, `p<port>` on a subdomain of the
machine's URL, which is public. `runAs`, manifest mounts and the desktop are
unavailable.
`packages/runtime/test/boxd-lifecycle-live.test.ts` runs the adapter against
real boxd when `OPENGENI_LIVE_BOXD=1` and `OPENGENI_BOXD_API_KEY` are set.

### Document indexing

Document indexing depends on:

- `OPENGENI_DOCUMENT_PARSER`
- `OPENGENI_DOCUMENT_EMBEDDING_PROVIDER`
- `OPENGENI_DOCUMENT_EMBEDDING_MODEL`
- `OPENGENI_DOCUMENT_EMBEDDING_DIMENSIONS`

For an Azure OpenAI resource with key sign-in turned off, set
`OPENGENI_DOCUMENT_EMBEDDING_BASE_URL` to its
`https://<resource>.openai.azure.com/openai/v1` URL, the model to the
embedding deployment's name, and `OPENGENI_DOCUMENT_EMBEDDING_AUTH=deployment_identity`.
Requests are then signed with a cached Microsoft Entra token for the deployment's
own identity (`AZURE_TENANT_ID` and `AZURE_CLIENT_ID` with
`AZURE_FEDERATED_TOKEN_FILE` or `AZURE_CLIENT_SECRET`), which needs an Azure OpenAI
user role on the resource. Without that identity or base URL, embeddings report
themselves unavailable and no other key is tried. Curation inherits the token
only when it uses the same base URL.

[Document embeddings](deployment.md#document-embeddings) lists which endpoint
and credential each configuration uses, and what a deployment without an
embedding credential does.

Typical uploads include PDF, Word, PowerPoint, Excel, OpenDocument,
plain-text/structured-text, email, and common image formats. The standalone API
queues parsing to the existing control worker through Temporal. Only the worker
image includes LiteParse's native parser, headless LibreOffice for Office
conversion and local English OCR data. The API keeps FFmpeg for voice transcription
and fonts for native artifact rendering; artifact import/export does not use
LibreOffice. Desktop recording runs FFmpeg inside the desktop sandbox, while
worker-side video validation uses
FFprobe from the worker's FFmpeg package.

Native source runs and embedded API compositions using the inline indexing
fallback require LibreOffice and OCR data on the host that parses documents.
The parser uses built-in image conversion and native Tesseract OCR, not the
Tesseract CLI. Missing converters or OCR data persist an explicit indexing
failure rather than a ready document with empty text. Failed documents can be
retried from the UI after the dependency issue is fixed. See
[`knowledge.md`](knowledge.md) for how indexed content is retrieved.

After changing workload converter ownership, build the API and worker targets
and run the Linux Docker image integration gate:

```bash
OPENGENI_CONVERTER_API_IMAGE=opengeni-api:local \
OPENGENI_CONVERTER_WORKER_IMAGE=opengeni-worker:local \
bun test ./test/integration/workload-converters.integration.ts
```

It starts isolated PostgreSQL, NATS, object storage and Temporal fixtures; uploads
DOCX, XLSX, PPTX, image-only PDF and PNG through the built API; verifies text
prepared by the worker and retrieved by vector search; and checks missing-converter
errors and voice decoding. Embeddings use the built-in deterministic test provider
and remote transcription uses a local stub; FFmpeg and document converters run
from the actual workload images.

## Using the web app

1. Start the stack with `bun run dev`.
2. Open `http://127.0.0.1:3000`.
3. Choose model and reasoning settings.
4. Answer **Where should this run?** — pick **Managed Sandbox** (a fresh box, set up for you) or **Connected Machine** (run on your own computer). Machine is offered only when the feature is enabled and you have at least one enrolled machine.
5. For a Connected Machine, pick the machine and its **Project / folder** — the per-session working directory the agent runs under (the machine root / its launch directory, or a subdirectory). A managed sandbox needs no folder choice.
6. Optionally attach repositories, files, or document search.
7. Send the first task.
8. Watch messages, tool calls, approvals, sandbox output, and final status. The session header's **Run on** control shows the active target and, when machines are enabled, lets you swap targets mid-session.
9. Send follow-ups, approve or reject tool requests, or interrupt the session.

Sessions are durable. Reloading the browser or opening the session URL later
replays event history from Postgres and reconnects to live events.

### Connecting a machine

When Connected Machines are enabled, connect one from the workspace **Machines**
dashboard (or from the composer's machine picker):

1. Click **Connect a machine** and run the printed one-liner on the computer you want to connect. The same command installs or updates the agent and adds this workspace without replacing any existing Opengeni connections on that computer.
2. Approve the machine. Two paths exist:
   - **Device flow (consent):** the agent prints a short code and a verification link; you open it and click **Grant** in the workspace to approve that specific machine. Approval is the loud, explicit consent step, and it records who approved.
   - **Zero-click enroll token:** mint a short-lived enroll token in the workspace ahead of time; the agent redeems it headlessly (the token is the grant, no per-machine click) — the path for scripted or fleet enrollment.
3. The machine appears in the dashboard with its status, OS/arch, and whether it offers a screen. You can revoke it at any time. Screen control is a separate opt-in granted at approval.

The agent dials **out** to the control plane, so the machine needs no inbound
network exposure. The local stack binds loopback, so a machine on this computer
connects as is. A machine on another computer must reach this stack's API, NATS,
and relay, so it also needs the stack started with `OPENGENI_DEV_BIND_HOST=0.0.0.0`
(read [Start the full stack](#start-the-full-stack) first) and
`OPENGENI_PUBLIC_BASE_URL`, `OPENGENI_SELFHOSTED_NATS_URL`, and
`OPENGENI_SELFHOSTED_RELAY_URL` (with `OPENGENI_RELAY_BIND` for the local relay)
pointing at an address it can reach, such as a tailnet address. The local API
answers only the addresses it is configured with, so the machine must use the
`OPENGENI_PUBLIC_BASE_URL` address. Operators enable the feature as described in
[`deployment.md` § Connected Machines](deployment.md#connected-machines);
the SDK-level contract is in [`connected-machines.md`](connected-machines.md).

### GitHub App

Give agents scoped repository access by creating and connecting a GitHub App
from the composer's repository picker. See
[`github-app.md` § Operator setup](github-app.md#operator-setup).

## Testing

Fast checks do not require Temporal, NATS, Postgres, a sandbox backend, or live
model credentials:

```bash
bun run typecheck
bun test
```

Broader checks:

```bash
bun run test:integration
bun run test:e2e
bun run test:live
bun run check
bun run check:full
```

Integration and E2E tests use Bun's test runner. Deterministic SDK-level tests
use a scripted model so they can exercise the real worker, Temporal workflow,
NATS/SSE path, Postgres, and sandbox plumbing without depending on live model
output. See [`CONTRIBUTING.md`](../CONTRIBUTING.md) for which checks a pull
request needs.

## Development notes

- Public clients should treat the API as the source of truth.
- Browser streaming uses `GET /v1/workspaces/:workspaceId/sessions/:id/events/stream`.
- The console uses finite event batches until HTTP/2 or HTTP/3 is observed. Cross-origin APIs can hide the protocol from ResourceTiming, so missing timing information retains the bounded fallback and prevents several local tabs from exhausting HTTP/1 connections needed by browser controls.
- Agent activities are side-effectful. Do not add automatic Temporal retries around full agent turns unless each model, tool, and sandbox boundary has been made idempotent.
- Read [`../AGENTS.md`](../AGENTS.md) before changing the session workflow, the agent turn activity, or memory; [`run-lifecycle.md`](run-lifecycle.md) is the canonical lifecycle reference.

## Deployment environment instructions

`OPENGENI_DEPLOYMENT_AGENT_INSTRUCTIONS` adds operator context to every agent
session execution instruction build, including child agents and custom workspace/session identities.
It is additive to persona templates, workspace governance and session instructions;
blank/unset preserves existing prompts. Set it before starting API and workers.
It contains plain text, not a filename to load, and must not contain secrets.
Use a short environment description and explicit instructions to read canonical
operator files. Existing accepted attempts retain their captured instructions;
new attempts receive the configured context.
