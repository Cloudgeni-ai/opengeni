# Sandbox Configuration Reference

Use this as a checklist, not as a substitute for reading current code. Re-check source before making exact claims because backend names, env vars, and runtime behavior can change.

## Fast Discovery

Start with these searches:

```bash
rg -n "SandboxBackend|sandboxBackend|CAPABILITY_DESCRIPTORS|OPENGENI_SANDBOX|DockerSandboxClient|ModalSandboxClient|UnixLocalSandboxClient|createSandboxClient|buildManifest|s3Mount|gitRepo|collectSandboxEnvironment|sandboxEnvironmentForRun|azureCliLogin|withSandboxLifecycleHooks|GIT_ASKPASS|OPENGENI_OBJECT_STORAGE_SANDBOX_ENDPOINT" \
  packages apps docker .env.example README.md AGENTS.md
# Connected Machine (selfhosted) plumbing:
rg -n "selfhosted|OPENGENI_SANDBOX_SELFHOSTED_ENABLED|sandboxSelfhostedEnabled|establishSelfhostedTurnSession|resolveActiveSandboxBackend|repositoryUsesSandboxClone|toMachinePath|targetSandboxId|working_dir|workingDir" \
  packages apps agent docs/design/connected-machines
```

Then inspect:

- Contracts: `packages/contracts/src/sandbox/backends.ts` for allowed backend names, the per-backend `CAPABILITY_DESCRIPTORS` metadata table, and resource shapes.
- Config: `packages/config/src/settings/sandbox-provider-fields.ts`, `packages/config/src/settings/validation.ts` and `.env.example` for env var parsing/defaults/validation (including the `OPENGENI_SANDBOX_SELFHOSTED_ENABLED` gate).
- Core: domain/access/billing helpers moved to `@opengeni/core` under `packages/core/src`; API routes adapt over that package.
- Connected Machine (`selfhosted`): `apps/worker/src/activities/agent-turn/sandbox-establish.ts` (the machine-primary turn branch + `resolveActiveSandboxBackend`), `packages/runtime/src/sandbox/selfhosted/session.ts` (`toMachinePath`, per-session `workingDir`), `repositoryUsesSandboxClone` in `packages/runtime/src/repositories/git-connection.ts` (the clone-guard), the routes/services `apps/api/src/routes/{machines,enrollments}.ts` and `apps/api/src/sandbox/{machines,enrollment}.ts`, and the `agent/` Rust crate.
- Runtime: `packages/runtime/src/sandbox/` for sandbox clients and resume behavior, `packages/runtime/src/agent/` for agent construction, `packages/runtime/src/sandbox-setup/` for manifest entries, resource mounts, and sandbox lifecycle hooks, and `packages/runtime/src/repositories/` for clones.
- Worker env: `apps/worker/src/activities/environment.ts` for per-run sandbox env, GitHub App token injection, git identity, and cloud credential behavior.
- Files: `apps/api/src/routes/files.ts`, `packages/storage/src/index.ts`, and file resource handling in runtime code.
- Docker image: `docker/sandbox.Dockerfile` and any helper scripts under `docker/`.
- Tests: search `sandbox`, `manifest`, `environment`, `file resource`, and backend names in `test/` and `packages/runtime/test/`.

## Configuration Axes

Separate sandbox configuration into these independent questions:

1. **Backend**: which OpenAI Agents SDK sandbox client runs the agent environment.
2. **Image/runtime**: what tools and OS packages are available inside that backend.
3. **Workspace manifest**: what repositories, files, skills, and environment variables are materialized under the workspace root.
4. **Credentials**: which host env vars are allowed into the sandbox and which short-lived tokens are minted per run.
5. **Object storage reachability**: which S3-compatible endpoint the host/API uses versus which endpoint the sandbox can reach.
6. **Network/ports**: which ports are exposed and whether any backend-specific network controls exist.
7. **Resume/lifetime**: how SDK run state and sandbox session state are serialized, resumed, or discarded.

## Backend Selection

Find the current backend enum (`SandboxBackend`) in `packages/contracts/src/sandbox/backends.ts`. Do not describe it as only Docker/Modal/local/none — the shipped enum is broader. As of this writing it has thirteen members, added additively at the end (a contracts/SDK/deployment parity test pins their order): the original four (`docker`, `modal`, `local`, `none`), then six cloud backends (`daytona`, `runloop`, `e2b`, `blaxel`, `cloudflare`, `vercel`), `selfhosted` (bring-your-own-compute — a user's own machine enrolled as a first-class sandbox; see the Connected Machine section below), `opensandbox` (retired: kept only so stored sessions parse; selecting it fails at startup, see `RETIRED_SANDBOX_BACKENDS`), and `compute` (Opengeni compute, Firecracker microVMs). Each backend is treated as an OpenAI Agents SDK sandbox client, and static per-backend metadata (tier, OS support, capabilities, lifetime, snapshot, workspace root, port exposure) lives in the `CAPABILITY_DESCRIPTORS` table in the same contracts file, so downstream code branches on that data, never a hard-coded backend name.

Typical meanings of the original four:

- **Docker**: local container sandbox. Requires building or providing a sandbox image.
- **Modal**: remote Modal sandbox backend through the Agents SDK extension.
- **Local**: Unix local sandbox client (its `backendId` is `unix_local`), useful for development but weaker isolation.
- **None**: no sandbox client; the agent runs without sandbox capabilities.

The six cloud backends (`daytona`, `runloop`, `e2b`, `blaxel`, `cloudflare`, `vercel`) are additional remote sandbox providers. Read their `CAPABILITY_DESCRIPTORS` rows for the exact tier, OS support, lifetime, and per-backend workspace root before documenting them — the workspace root is not universally `/workspace` (e2b is `/home/user`, vercel is `/vercel/sandbox`).

Verify exact backend names and options in current code before documenting them.

## Docker Sandbox Setup

Local development uses the `local` backend by default. To run local sandboxes in Docker, set this in `.env` and start with `bun run dev`:

```bash
OPENGENI_SANDBOX_BACKEND=docker
# OPENGENI_DOCKER_EXPOSED_PORTS=3000,8080
```

`bun run dev` builds the sandbox image, sets `OPENGENI_DOCKER_IMAGE`, and connects sandboxes to the Compose network that object storage is on. On Linux Docker Engine it also publishes the route sandboxes use to reach the API. The manual startup steps in `docs/local-development.md` do none of this, so use them only with the `local` backend.

If `OPENGENI_SANDBOX_BACKEND` is unset, `bun run dev` uses `local`, but a process started on its own falls back to `docker`.

Docker sandboxes need a running Docker daemon. Without one, `bun run dev` on Linux or WSL2 switches to native infrastructure and the `local` backend, where agent commands run directly on the machine. Set `OPENGENI_DEV_BACKEND=docker` to make it stop instead.

Inspect `docker/sandbox.Dockerfile` for what the agent can use. The current image is infrastructure-oriented: Terraform, Checkov, Azure CLI, GitHub CLI, git, jq, curl, shell utilities, rclone/FUSE support, and an askpass helper for GitHub credentials. Do not promise these tools unless the Dockerfile still installs them.

The general commands every default image ships (headless `docker/sandbox.Dockerfile` and desktop `docker/desktop.Dockerfile`) are listed in `docker/check-default-commands.sh`, which both images run as their last build step: Bun and `bunx`, Node with npm and npx, Python with pip and uv, `ogtool`, `anydoc`, ripgrep, GNU time, zip/unzip, iproute2 (`ss`, `ip`), `file`, binutils `strings`, `xxd` and the usual shell utilities. Add a command there when it becomes part of every default box; `scripts/sandbox-default-commands.test.ts` keeps the check as each image's final step. Task-specific tools (database clients, cloud CLIs, kubectl, docker) stay out of that list.

## Modal Sandbox Setup

Modal configuration is separate from Docker image configuration. Current knobs include app name, timeout, optional image ref, optional Modal token pair, optional Modal environment, and an optional private-registry image secret.

Typical shape:

```bash
OPENGENI_SANDBOX_BACKEND=modal
OPENGENI_MODAL_APP_NAME=opengeni-sandbox
OPENGENI_MODAL_TIMEOUT_SECONDS=900
# Computer/Browser: digest-pin docker/desktop.Dockerfile, never headless opengeni-sandbox
# OPENGENI_MODAL_IMAGE_REF=ghcr.io/YOUR_ORG/opengeni-desktop@sha256:...
# OPENGENI_MODAL_TOKEN_ID=...
# OPENGENI_MODAL_TOKEN_SECRET=...
# OPENGENI_MODAL_ENVIRONMENT=...
# OPENGENI_MODAL_IMAGE_REGISTRY_SECRET=my-registry-credentials
```

When explaining Modal, say Opengeni selects the Modal sandbox backend through the OpenAI Agents SDK extension. Do not imply that all Docker-only mounting or networking behavior is identical unless runtime code proves it.

For materialization visibility failures, inspect `modal-materialization-verification.ts`
and `modal-command-session.ts` under runtime sandbox providers. The fixed read-only
probe owns an ephemeral provider cursor, not its surrounding mutation's retained
command alias. Terminal status and the marker are required; deadline/cancellation
ends observation without proving process termination. Do not add clone/turn retries
or weaken retained-command persistence to follow a setup probe. See run-lifecycle
and the authenticated materialization diagnostic for exact current behavior.

### Private-registry sandbox images

By default `OPENGENI_MODAL_IMAGE_REF` is
pulled UNAUTHENTICATED — the Agents-extension backend calls `Image.fromRegistry(tag)` with
no secret, so the image must be a PUBLIC registry tag. To run a PRIVATE image (a cloud-hosted
ACR/ECR/GCR digest), set `OPENGENI_MODAL_IMAGE_REGISTRY_SECRET` to the name of a Modal Secret
holding `REGISTRY_USERNAME` + `REGISTRY_PASSWORD`. The worker resolves that Secret and pre-builds
`fromRegistry(tag, secret)` ONCE at boot (before any turn creates a box); unset behavior is
byte-identical to the public path. Resume/attach turns never pull the image, so they are
unaffected either way.

## Local And None

`local` is a developer convenience and should be described as using the local machine as the execution environment. It is not the same isolation story as a container or remote sandbox.

`none` disables sandbox client wiring. It can still be useful for pure model/tool behavior, but do not claim filesystem/shell isolation or mounted resources when the current runtime skips sandbox construction.

## Connected Machine (`selfhosted`)

The `selfhosted` backend is a **Connected Machine**: a user's own machine, enrolled through the `agent/` Rust agent, that acts as a first-class *primary* compute target rather than a backend overlay on the managed sandbox. The machine itself is the box — Opengeni cannot snapshot the user's disk, so the descriptor is `persistable:false` and there is no cold re-create; "resume" means the enrolled agent's live subject is reachable. The whole feature is gated by `OPENGENI_SANDBOX_SELFHOSTED_ENABLED` (`sandboxSelfhostedEnabled` in config, default off); with it off the machines/enrollment routes 404 and the enum value is effectively unreachable.

A machine-targeted turn is materially different from a cloud turn. The effective compute backend is resolved once at turn start (`resolveActiveSandboxBackend`); when it is `selfhosted`, the `machinePrimary` branch in `apps/worker/src/activities/agent-turn/sandbox-establish.ts` takes over:

- **No phantom cloud box.** The worker establishes a `SelfhostedSession` directly (`establishSelfhostedTurnSession`) and does NOT call `resumeBoxForTurn` — no Modal box is created, leased, or billed. The warm-seconds meter keys off the *effective* backend, so a machine accrues zero cloud warm-time (`selfhosted` has no configured warm rate).
- **No Opengeni-minted token on the machine.** `sandboxEnvironmentForRun` is called with `skipGitHubToken` for a selfhosted-effective turn (`apps/worker/src/activities/environment.ts`), so the platform mints no GitHub App installation token and injects no git auth env. The machine uses its OWN git credentials. The token also never structurally crosses the wire — selfhosted exec does not forward the run environment onto the machine.
- **No repo clone onto the machine.** `repositoryUsesSandboxClone` (`packages/runtime/src/repositories/git-connection.ts`) returns false for a selfhosted effective backend, so the repository-clone lifecycle hook is skipped. A connected machine already owns its filesystem, and the clone hook would otherwise write onto the user's real disk — so the platform must never `git clone` there.
- **Per-session working directory, not `/workspace`.** The machine runs the session under `sessions.working_dir` (added by migration `0027_session_working_dir.sql`). `packages/runtime/src/sandbox/selfhosted/session.ts` keeps a virtual `/workspace` root purely for manifest/root-delta parity with the cloud path, then `toMachinePath` re-anchors that virtual frame onto the chosen host path. An empty/NULL `workingDir` (the default) is a byte-identical no-op that resolves to the agent's launch workspace root.

Targeting a machine at session creation uses `CreateSessionRequest.targetSandboxId` (the enrolled machine's sandbox id) plus optional `workingDir` (validated in `packages/core/src/domain/sessions/`); `workingDir` supplied without `targetSandboxId` is a 422. A child spawn with a machine target is an own-box create even when the parent is `backend: none`; explicit `shared`/`{groupId}` plus a machine target is a 422. The dashboard/enrollment surfaces are `apps/api/src/routes/machines.ts` and `enrollments.ts` over `apps/api/src/sandbox/{machines,enrollment}.ts`, and the opt-in UI lives at the `@opengeni/react/machines` subpath (the package root stays a clean sandbox-only default).

## Workspace And Resources

Find the current workspace root in runtime manifest code and in the per-backend `CAPABILITY_DESCRIPTORS` rows. `/workspace` is the default for the container/cloud backends, but it is NOT universal: some backends declare a different root (e.g. e2b `/home/user`, vercel `/vercel/sandbox`), and a Connected Machine (`selfhosted`) runs at a per-session `workingDir` re-anchored onto the machine's real launch directory rather than a fixed `/workspace` (see the Connected Machine section above).

Common resource behavior:

- Repository resources become git repo manifest entries, commonly under `repos/<owner>/<repo>`.
- File resources become object-storage-backed mounts, commonly under `files/<file-id>`.
- Uploaded files are read-only. Agents should copy them before modifying.
- Bundled infrastructure skills may be made available under `.agents/` through the Agents SDK skills capability.

Always trace resource flow end to end:

1. API validates `ResourceRef`.
2. Session/turn/scheduled task stores resources.
3. Worker merges session and turn resources.
4. Runtime builds the manifest.
5. SDK sandbox materializes the manifest.
6. Prompt text tells the agent where attached files are visible.

## Object Storage For File Mounts

Opengeni uses object storage for uploaded bytes. The API and browser use the host-visible endpoint. Sandboxes often need a different endpoint because `127.0.0.1` inside a container points at the container, not the host. Fresh local setups use `s3-compatible` Garage. Existing native MinIO data keeps MinIO; with Docker, MinIO is used only when `OPENGENI_OBJECT_STORAGE_FIXTURE=minio` is set, and Docker sandboxes then reach it at `http://minio:9000`. Production modes should use `azure-blob`, `aws-s3`, or `gcs`.

Typical local shape for Docker sandboxes:

```bash
OPENGENI_OBJECT_STORAGE_ENDPOINT=http://127.0.0.1:3900
OPENGENI_OBJECT_STORAGE_SANDBOX_ENDPOINT=http://garage:3900
OPENGENI_OBJECT_STORAGE_BUCKET=opengeni-files
OPENGENI_OBJECT_STORAGE_ACCESS_KEY_ID=...
OPENGENI_OBJECT_STORAGE_SECRET_ACCESS_KEY=...
```

`garage` resolves only on the Compose network, which `bun run dev` sets through `OPENGENI_DOCKER_NETWORK`. With the `local` backend, `bun run dev` gives sandboxes the host endpoint instead. Do not use `host.docker.internal` here: it does not resolve in sandboxes on Linux Docker Engine.

When debugging file mounts, verify:

- Object storage is configured and reachable by API.
- Upload was completed and file status is ready.
- For `s3-compatible`, the sandbox endpoint is reachable from the sandbox backend.
- For `azure-blob`, Docker/local sandboxes can use Azure Blob manifest mounts; Modal uses signed download materialization.
- For `aws-s3` and `gcs`, file resources use short-lived signed download materialization instead of assuming static storage keys in the sandbox.
- Bucket, prefix, credentials, region/provider, path-style settings match current runtime code.
- The resource mount path is valid and does not conflict with another resource.

## Sandbox Preparation Profiles

Sandbox secrets are explicit. Do not assume model provider credentials or host env automatically enter the sandbox.

Current config pattern:

- `OPENGENI_SANDBOX_PREPARATION_PROFILES` selects local preparation profiles such as `none`, `azure`, or `github`.
- `OPENGENI_SANDBOX_ENV_ALLOWLIST` adds specific host env var names to expose to the sandbox.
- A preparation profile can allow env vars and can enable sandbox lifecycle hooks such as Azure CLI login.

Current guidance:

- Prefer short-lived credentials.
- Pass only what the sandboxed agent needs.
- Keep model provider credentials out of the sandbox unless a tool in the sandbox truly needs them.
- Treat sandbox preparation as operator-controlled policy, not automatic behavior.

## GitHub Credentials

There are three GitHub credential paths:

1. The `github` sandbox preparation profile may copy existing local `GH_TOKEN`/`GITHUB_TOKEN` and raw host git identity vars.
2. GitHub App repository resources can cause the worker to mint short-lived installation tokens scoped to selected repositories. For repository resources that need the clone-hook path, Opengeni keeps GitHub credentials out of the persisted sandbox manifest and runs a sandbox lifecycle hook that clones the selected repositories inside the sandbox before the agent starts. It may also inject git/gh-compatible env/config for that run when the sandbox itself needs to use GitHub. This entire GitHub-App path is SKIPPED when the turn's effective backend is a Connected Machine (`selfhosted`): `sandboxEnvironmentForRun` runs with `skipGitHubToken` (no installation token is minted, no git auth env is injected) and `repositoryUsesSandboxClone` returns false (no clone hook). The machine uses its own git credentials and already holds its own checkout — the platform must not clone onto or authenticate on the user's real disk (see the Connected Machine section).

3. Repositories mounted as the person (Your GitHub, `connectionType: "github_personal"`) never put the person's token in the sandbox. Git goes through the personal smart-HTTP broker (`apps/api/src/routes/personal-github-git-broker.ts`) with a short-lived pass, and `gh` in a managed sandbox goes through the personal GitHub gateway (`apps/api/src/routes/personal-github-gateway.ts`): the sandbox `gh` wrapper runs a per-command local proxy that sends GitHub API requests to the gateway with the same pass. See `docs/personal-github.md`.

On a managed sandbox the token files these paths write (Git provider and binding tokens, broker passes) and the Codemode bearer file live in `/tmp/opengeni-credentials` on the box, outside the saved workspace; a replaced or restored sandbox gets them again at its next turn's setup. Say the wrappers and askpass stay under `$HOME/.opengeni`, but no credential does. See `docs/credentials.md` ("Platform credential files in sandboxes").

Explicit `OPENGENI_GIT_*` settings can set sandbox git author/committer identity independently of ambient host env. Raw host `GIT_AUTHOR_*` and `GIT_COMMITTER_*` values should only enter through the `github` preparation profile or `OPENGENI_SANDBOX_ENV_ALLOWLIST`.

When nothing configures an identity, `git commit` still works. The sandbox and desktop images set `Opengeni Agent <agent@opengeni.invalid>` at Git's system level, the lowest one, so `GIT_*` variables (explicit `OPENGENI_GIT_*` or the GitHub App bot), `~/.gitconfig` and repository config all win over it; it matters because box commands run as a uid with no passwd entry, which gives Git neither a name nor an email. The Connected Machine agent gives its commands `EMAIL=agent@opengeni.invalid` only when its own environment has no `EMAIL` and Git cannot guess an address from the hostname (it asks `git var GIT_COMMITTER_IDENT` once with every identity source removed); Git reads `EMAIL` after `GIT_*_EMAIL` and every `user.email` setting, and the name comes from the machine's account.

When documenting GitHub access, distinguish:

- GitHub App setup/listing/token minting in the API/packages.
- Repository resource selection by session/turn/scheduled task.
- Sandbox-side repository clone lifecycle hooks and Git config/askpass env injected into the sandbox.
- Actual commits/branches/PRs performed by agent tools inside the sandbox, not by a first-class Opengeni PR API unless current code adds one.

## Azure And Cloud Credentials

Current Azure behavior is service-principal oriented. If the `azure` preparation profile is enabled and ARM/AZURE service principal variables are allowed into the sandbox, the worker/runtime can run a `beforeAgentStart` sandbox lifecycle hook that pre-authenticates normal Azure CLI inside the sandbox with `az login --service-principal`.

Important wording:

- Say "pre-authenticates Azure CLI when the `azure` preparation profile is enabled and service-principal vars are present."
- Do not say there is a custom Opengeni Azure login helper.
- The sign-in is kept in `/tmp/opengeni-azure-cli` on the sandbox, outside the saved workspace, so a replaced or restored sandbox signs in again at the start of its next turn. See `docs/credentials.md` ("Azure CLI sign-in in sandboxes").
- Do not imply all cloud providers have equivalent lifecycle hooks unless current code shows it.

## Ports And Network Policy

There may be backend-specific exposed port configuration. Current Docker/Modal setup has an exposed ports config path; verify exact behavior in runtime code.

Be conservative about network claims:

- Exposed ports are not the same as a network security policy.
- Do not claim egress allowlists, VPC controls, or policy enforcement unless current code/backend docs prove they are wired.
- If a backend has its own network controls, label them as backend-provided and confirm Opengeni exposes/configures them before claiming product support.

## Adding A New Sandbox Backend

The durable integration work is larger than adding an enum. Checklist:

1. Add/adjust backend name in contracts and client-facing types.
2. Add config schema, env parsing, validation, and `.env.example` docs.
3. Implement or import an OpenAI Agents SDK-compatible `SandboxClient`.
4. Wire backend selection in runtime sandbox client creation.
5. Confirm manifest entries for repos/files/skills work with the backend.
6. Support session state serialization/deserialization and backend id checks if resume matters.
7. Support `applyManifest`/`materializeEntry` or document limits for adding resources across turns.
8. Decide how env vars and secrets enter the backend.
9. Decide whether Azure/cloud lifecycle hook command execution works.
10. Add unit/integration/e2e tests for create, run, file mount, repo mount, resume, and failure paths.

## Claims To Avoid Unless Re-Verified

- "All sandboxes support the same mounts, ports, resume, and network behavior."
- "Model provider credentials are automatically available inside the sandbox."
- "Opengeni enforces sandbox egress/network policy."
- "Uploaded files can always be mounted mid-session."
- "The sandbox writes result artifacts back automatically."
- "Local mode is secure isolation."
- "GitHub PR creation is an Opengeni API feature."
- "A specific tool exists in the sandbox image" without checking the current Dockerfile or image.
