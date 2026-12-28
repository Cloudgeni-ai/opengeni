# Sandboxes: rules

Read this before you change this area. Background: `docs/run-lifecycle.md`, `docs/compute-backend.md` and `docs/workspace-archive-storage.md`.

## Backends and images

Sandbox execution is pluggable. `OPENGENI_SANDBOX_BACKEND` selects one of the backends defined by the `SandboxBackend` enum in `packages/contracts/src/sandbox/backends.ts` (the canonical list): `docker`, `modal`, `local`, `none`, `daytona`, `runloop`, `e2b`, `blaxel`, `cloudflare`, `vercel`, `selfhosted`, and `compute`. `opensandbox` is a retired value (`RETIRED_SANDBOX_BACKENDS`): it stays in the enum only so stored sessions and leases still parse, selecting it fails at startup, and stored chats continue on the deployment's current backend from their saved `/workspace` (`currentSandboxBackendFor`). `docker` is the default and the usual local-dev choice; `modal` and the other cloud backends are provisioned, swappable boxes. `compute` is Opengeni compute, its own Firecracker microVM sandboxes (opt-in, never a default): a managed sandbox whose provider session is the machine agent reached through its host's link to the API's agent gateway. Leases and provisioning treat it as managed; transport points use `usesAgentTransport`. Its lease is never drained for being idle (compute sleeps it), only on rotation, capture or group end, and nothing may message its agent on a timer. See `docs/compute-backend.md`. When you change the set of backends, update the enum first and treat it as the source of truth — this file and the README follow it.

A create request (REST/SDK, `session_create`, forks, schedules and event triggers) may name only a backend the deployment serves: the default, `none`, `selfhosted` with Connected Machines enabled, and providers whose `SANDBOX_REQUIRED_ENV` credentials are set; `local` and `docker` run on the host and are served only as the default. `sandboxBackendServed` in `packages/config` is the single gate; core returns 422 (after keyed replay, so an initialized create still replays) and `session_create` advertises only served values. Never build a new box on a backend that gate refuses. Stored rows and shared children keep their backend, but a host backend that is not the deployment default is refused again before any box: `Settings.deploymentSandboxBackend` (set by `getSettings`) survives the per-session `{...settings, sandboxBackend}` rebinds, and `hostSandboxBackendRefused` reads it. The worker fails such a turn at start (terminal `sandbox_backend_not_served`), `resolveSessionSandboxRuntime` returns 409 to every API-direct surface (Channel A, viewers, browser and computer sessions), and `createSandboxClientForBackend` refuses the client for any other caller.

There are two stock sandbox images. `docker/sandbox.Dockerfile` is the official headless release image (the 7-image BOM). `docker/desktop.Dockerfile` is the Modal Computer/Browser box (Xvfb, XFCE, Chrome, `opengeni-browserd-up`). It is **not** in the BOM, but every packaged chart pins its own source's desktop image as the default `desktop.imageRef`: the release candidate builds it and `scripts/package-release-chart.ts` requires `--desktop-image-ref`, and the canary chart takes main CI's `canary-sha-<sha>` image. The source `values.yaml` pin and `DEFAULT_MODAL_IMAGE_REF` are only the fallback for unpackaged checkouts and runs without the chart; refresh them with `.github/workflows/publish-desktop-image.yml`. Helm and production boot fail closed when Modal desktop is on without a `@sha256:` pin. Never point Modal Computer/Browser at `opengeni-sandbox`. A new pin applies to new sandbox creates only; an existing warm lease stays on the old box until rotate/reap.

The Docker sandbox image includes Terraform, Checkov, AnyDoc, Azure CLI, GitHub CLI, git, jq, curl, the PostgreSQL client (`psql`), and base shell utilities. Both stock images (`docker/sandbox.Dockerfile` and `docker/desktop.Dockerfile`) install `postgresql-client` and carry one identical, exactly pinned Python toolchain layer: a checksum-verified uv plus requests, pandas, numpy, matplotlib, pytest, and psycopg with its same-version bundled-libpq `psycopg-binary` wheel (what `psycopg[binary]` resolves to), whose transitive closure is frozen by one shared `--exclude-newer` PyPI cutoff, with `/etc/pip.conf` and `/etc/uv/uv.toml` allowing a bare `pip install` / `uv pip install --system` into the system interpreter (the desktop's Debian Python is otherwise PEP 668 externally managed) and keeping the pip/uv caches in `/var/cache`, outside the snapshotted `/workspace`; `scripts/sandbox-python-toolchain.test.ts` pins that parity. Packages an agent installs land under `/usr/local`, outside the persisted workspace, so a replaced box or a workspace-only restore does not keep them. AnyDoc is a pinned local document-to-Markdown parser; its matching `document-parsing` guidance is opt-in and never downloads code at runtime. Managed sandboxes also provision git-provider CLI auth wrappers for `gh`, `glab`, and `az`; direct provider-token bindings read their current token files at invocation time and pass through cleanly when a token file is absent. Platform credential files (Git provider and binding tokens, broker passes, the Codemode bearer) live in `/tmp/opengeni-credentials` on the box (mode 0700, never a link or another user's directory), outside the workspace that archives and snapshots save (`packages/runtime/src/sandbox/platform-credentials.ts`); a box created before that still names the old `$HOME/.opengeni` paths in its manifest, so every Opengeni command and installed helper replaces exactly that old default, and setup removes the old token files from the workspace. Never write a platform credential under `$HOME` or `/workspace` on a managed box, and never select or clean any of this on a Connected Machine. A host-owned HTTPS smart-Git broker binding is deliberately Git-only: its bearer is never exported to a provider CLI, and the wrapper fails with guidance to use the configured provider MCP tools. That credential provisioning rewrites `$HOME/.opengeni` and the global Git config of whoever runs it, so the scripts refuse to run unless a sandbox lifecycle hook marks the command (`OPENGENI_GIT_PROVISIONING_TARGET=sandbox`); never run them on a host. Because the lifecycle hooks carry that marker in their command text, a test must not hand-roll a host shell: run scripts through `isolatedGitEnvironment` and back any fake sandbox session that executes commands on the host with `hostShellSession`, both from `packages/runtime/test/isolated-git-home-fixture.ts`, which pin HOME/`GIT_CONFIG_GLOBAL`/`XDG_CONFIG_HOME` inside an isolated temporary home. Terraform, Checkov, document-parsing, social-marketing, and provider-specific guidance are immutable opt-in entries under `packages/runtime/src/curated_skill_library`; they are materialized only by an explicit Skill installation or session selection and are never deployment-default workspace capabilities.

The runtime also carries a separate `document-parsing` descriptor and a `code-review` guide (adapted from OpenAI Codex's Apache-2.0 review rubric; provenance in its `SOURCES.md`) under `bundled_default_skills`, indexed by default when the runtime owns the Skill catalog. This default guidance points to the preinstalled parser and does not install tools or activate the curated library entry. An explicitly host-owned catalog remains authoritative, including when it is empty.

For ttyd input-readiness changes, run `make -C agent/native/terminal-ready test`
(Bash 5.2 development headers, C compiler, Python 3) and the React terminal hook,
decoder and component tests. Both stock images must pass the installed-profile
PTY smoke against their actual runtime Bash. Never substitute first output or
a timeout for explicit readiness, restart existing daemons to upgrade the
contract, or remove the queue-discarding manual escape for unsupported startup.
See `agent/native/terminal-ready/README.md` for package/image release boundaries.

## Leases, warming and deadlines

- **Sandbox warming is bounded and tracked.** A provider instance id must be persisted on the warming lease immediately after create returns, before readiness/setup. A turn waiting on another worker's warming lease is bounded by `OPENGENI_SANDBOX_WARMING_TIMEOUT_MS` (default 600000) and fails clearly on backend capacity/create timeout instead of heartbeating forever. Sandbox Environment verification reuses this canonical lease lifecycle, accepts only a clean spawner, and is gated by `OPENGENI_RIG_VERIFICATION_LEASE_OWNERSHIP_ENABLED` (default off); never restore the legacy unleased verifier. Every failed or expired warming invalidation advances the lease epoch before exposing cold/draining, permanently fencing late non-abortable provider-create callbacks from a successor acquisition. The Modal orphan sweep must immediately re-read durable attribution before terminate and fail closed when that read is inconclusive. A cancelled turn attempt (Pause, Steer, worker shutdown) never terminates a box it already published warm; it only drops its holder so the replacement attempt resumes that box by exact id. The turn finalizer joins every still-running physical establish (bounded, independent of the finalizer cancellation signal) so an unpublished box's own terminate + warming rollback commits before a shutting-down worker exits. A missing box that was never published (provider recovery still `creating`) is not a lost workspace: the cold commit keeps the pre-warming restore truth instead of `unrecoverable`.
- **Modal checkpoints and finite deadlines are one maintenance-cutover protocol.** Migration 0138 may run only with every `opengeni_app` API/control/turn session stopped; after it commits, never start an older image. Every returned native snapshot is registered immediately as an immutable provider-bound artifact, publication rotates only exact current/previous lease references, and bounded global GC owns every unreferenced candidate/current/previous artifact even after parent deletion. Restore must consume the current receipt and compare its provider binding against the exact authenticated client embedded in the created session before hydration; a separately resolved ambient Modal client is not authority. Modal native restore never uses tar/inode/tree equivalence. Provider deadlines are stamped at create, new work is fenced once rotation is requested, and each global rotation/claim/recovery pass remains batch-bounded.
- **The pre-deadline save is mandatory.** Inside `sandboxDeadlineMandatoryCaptureLeadMs` before a requested provider deadline, deadline containment and the zero-holder drain stop waiting for command stop grace, owner quiescence, sibling inactivity or open requests; only live non-process holders, supervised commands and operator reaper holds still block. Open requests are recorded in `deadline_forced_admission_ids` (0676), excluded from drain publication and rejected only in the cold commit after exact termination. See `docs/run-lifecycle.md`.
- **Idle-command containment has an explicit opt-out, not a deadline bypass.** `OPENGENI_SANDBOX_IDLE_COMMAND_CONTAINMENT_MS=0` normalizes to the existing absent runtime window and disables only new idle-command enrollments. Unset/blank inputs still derive the default and positive windows retain their bounds. Never pass zero into the database inventory, undo an enrolled drain, or disable provider deadlines, capture, ordinary idle-lease reaping, or turn/wait/holder fences as part of this opt-out. See `docs/run-lifecycle.md`.

Sandbox acquisition and workspace mutation waits honor the first observed
capture's durable remaining timeout once, within the lifecycle ceiling.
Expired or replacement captures never replenish a caller's wait. Budget expiry
returns a fence, not authority to admit a writer or abandon an archive capture.
A settled capture rejection may release only its exact unpublished claim so a
waiting turn can re-arm the live box. A timeout alone or an ambiguous teardown
failure must never release that ownership. See `docs/run-lifecycle.md` for
capture ownership and recovery.

Docker lease drain is creation-free. Its capture-only attachment validates the
current scoped lease/epoch/capture claim and a protected SDK-owned workspace
receipt (native daemon, exact container/session/mount authority and canonical
root device/inode/UID/GID/mode) before content reads. A live exact SDK mount may
authenticate that receipt; historical stopped/missing state without it stays
fenced, with no inferred custody or replacement. Capture/publication failure
retains the workspace and lease. After verified publication, exact-container
teardown then releases the host workspace directory only after re-proving the
published capture, daemon, container absence and root identity (best effort,
never a drain failure); a retry finding it already released completes without
recapture. Never use SDK close as a recovery shortcut.
Normal cold continuity and all other providers keep their existing ownership
rules. See [run lifecycle](../run-lifecycle.md) and
[workspace archive storage](../workspace-archive-storage.md).

## Writers and commands

- **Every persistable `/workspace` writer uses one durable turn/direct/process authority.** Before a provider operation that may change the durable workspace, one transaction binds the exact session group, warm lease epoch, provider and pinned route to either the canonical turn-attempt holder, an API request UUID with holder `direct:<request UUID>`, or an exact retained-process UUID with holder `process:<process UUID>`, then increments `workspace_generation` and inserts its admission row. Every admission and retained process also freezes its authority tuple (migration 0277): causal initiator, initiating human, the organization-membership grant identity with observed revision, and the session tenancy epoch/visibility/owner - a turn copies its accepted frozen snapshot, a direct request resolves its principal through the tenant-fenced `resolve_workspace_writer_grant_identity` seam, and a retained process inherits its parent admission verbatim. A revoked/suspended grant or an unattributed pre-0277 tenancy half fails a NEW mutation closed (`authority_revoked` / `authority_unattributed`) before any generation is consumed, but never terminates or re-owns the running provider process. A yielded process promotes its parent admission and process holder atomically and keeps both live until exact exit/loss proof; direct and process holders never inherit the turn-quiescence fallback and block capture themselves, except that a warm point-in-time (Modal native) checkpoint runs around an active background command, supervised or not (its process holder and parent admission; migration 0685 narrows the supervised capture guard to exactly that warm concurrent claim and its fold) and around viewer and interaction holders, whose tunnels write without admissions; the claim records that (`archive_capture_concurrent_capture_id`, migration 0659), only the warm publication may publish it, and it records the archive one generation behind the workspace, never complete. Between turns the reaper's idle checkpoint sweep (migration 0680) captures any dirty warm box no turn holds at the snapshot interval. Ordinary turn finalization drains every registered yielded shell before capture even when no Pause/Steer receipt is required. A bounded global reconciliation may inspect direct owners or closed exact attempts after finalizer/worker death, but owner state, age, timeout, and claim expiry never prove exit: only exact provider exit/loss proof is checkpointed before the same full-identity-fenced settlement. Unknown/running/mismatched observations preserve all blockers; reconciliation never terminates a provider instance or snapshots a workspace. Definitive provider loss atomically marks only active processes on the exact lost lease epoch/provider as lost, rejects every matching open admission, closes matching PTYs, removes only their process holders, and then advances the lease epoch; unrelated or terminal rows remain untouched. A managed retained-process settlement includes its linked background-command terminal event/input/wake in that same transaction, so persistence failure leaves the process/admission/holder active for a proof-only retry. The exact provider promise is physically settled whether it resolves or rejects; resolved output must separately pass the matching authority/lease/provider/route fences. Capture publishes complete only when the closed write set has no blocker and `archive_generation === workspace_generation`. Never replay an admitted operation whose provider outcome may be ambiguous.
  Admission, ordinary settlement, and yielded-process promotion share one canonical lock prefix—workspace control, workspace, session, turn/attempt or process, then admission, then lease—so parallel completion and promotion cannot deadlock and strand the checkpoint gate. Once the provider promise is terminal, retry only that exact idempotent settlement transaction on PostgreSQL deadlock/serialization failure; never replay the provider operation.
- **Durably adopted background commands are session-owned, not attempt-owned.** Adoption must commit the exact provider locator under the canonical control + exact-attempt fence before a session-owned live command ID is returned. Docker and local commands run under the in-sandbox supervisor (`durable-shell-process.ts`) and are adopted like Modal's, interactive shells included; a later turn reaches them only through `findRunningSessionBackgroundProcess` on the exact home epoch and instance, never adopting or finalizing them again, and idle command containment drains a box they alone keep warm. Only handles held in one worker's memory (the SDK's small Local/Docker ids for `runAs` or unsupported boxes) stay turn-scoped: return them after the requested bounded wait, keep them on the turn cancellation fence, and stop/settle them on ordinary completion or interruption before capture; they never become durable background rows or terminal notifications. During Connected Machine adoption, the op-stream yield path temporarily owns exact failure cancellation so Steer cannot cancel after the transfer begins and a rejected adoption still exact-cancels. Normal turn completion and Steer detach from durably adopted commands without cancellation. Session/workspace Pause and terminal Cancel atomically move matching commands to `stopping`; Resume never revives them. Managed commands retain their exact process holder and sandbox, while Connected Machine commands retain the physical control workspace, enrollment, connection instance, and op ID. Session/workspace deletion blocks on active command authority; successful source-workspace deletion alone prunes settled cross-workspace origin history. Reconciliation accepts only typed terminal provider proof, checkpoints it before settlement, and never rebinds to a successor or infers death from age/offline state.

Immediate Modal terminal pages without process persistence remain scoped to the
synchronous collector until routing snapshots their trusted separate streams.
Clear these transient receipts on return or rejection; never infer full output
from a presentation banner or extend background-command retention to fix this.

Daytona synchronous filesystem collection binds the registered client's exact
native sandbox and framed original command. Routing awaits namespace cleanup
after durable output settlement; deletion or absence never proves exit/EOF or
cancellation. See `docs/run-lifecycle.md` before changing this boundary.

Modal Start transport errors are not rejection proof, including DNS-shaped
`UNAVAILABLE`. Only locally constructed pre-dispatch readiness proof permits
recovery. Function tools return explicit outcome-unknown results without replay;
retain the exact invocation and its writer fence until terminal provider proof.
SDK setup observes/adopts only its original invocation while the helper frame
is alive. If setup unwinds with a genuine unknown outcome, retain its command
or unresolved admission and park the exact turn as recovering with the durable
`sandboxSetupOutcomeUnknown` marker. Work peek and claim must not replay setup;
deadline, NOT_FOUND, one command exiting, or lease loss cannot clear this marker.
Do not fabricate a tool call, success, capacity waiter, or human approval.
Readiness uses a fixed native `/bin/true`
probe, retries only local pre-dispatch failures, and observes the same invocation
after a lost reply within its existing budget. See `docs/run-lifecycle.md`.

Closed-attempt legacy Modal commands missing background adoption recover under
their exact reaper claim. Unknown observation does not block later turns;
retain physical identity/outcome without replay. Pause and explicit cancellation
still govern the recovered command. See `docs/run-lifecycle.md`.

## Creating and recovering a box

Modal lease-owned physical creation uses `modal-create-session.ts` and the
`modal-create-boundary.ts` RPC hook: persist one operation before dispatch,
disable create retries, attribute the returned instance before manifest setup.
An unknown outcome must retain its epoch/checkpoint even after expiry. Recovery
requires positive historical provider identity in the same authenticated
namespace; absence never licenses another create. Only ordinary holder-fenced
draining may stop a recovered instance. See `docs/run-lifecycle.md`.

Public historical checkpoint consent (0495) is canonical-managed-human-only,
singleton managed-home Modal only. Consent uses the exclusive workspace tenancy
fence before a complete group census; a visible session count is not authority.
The accepted operation protects membership, active route and CURRENT artifact
until verified restoration or failed creation. Keep consent, restore completion
and failed-turn Retry separate. Every later attempt reconstructs the filesystem
discontinuity warning from the durable command receipt, outside compactable
history. Migration 0495 is additive with DB-default-off consent. Activate only
after verifying compatible immutable worker images/templates. Permanent consent
receipts fence old inference claims, including reattachment, even after disabling
new consent or replacing a lease. See `docs/run-lifecycle.md`.
An exact new operator authorization can supersede only a verified public recovery,
retaining its full projection in the new audit receipt. Never clear public state
alone, erase permanent consent receipts, or reuse completed consent for automatic
recovery after a later loss.

System continuity after definitive managed-provider loss (0526/0548) decides for
the complete quiescent sandbox group: its latest verified checkpoint, or else a
new EMPTY workspace. Both write a permanent warning receipt for every member before
any box exists; the empty lane hydrates nothing, not even a per-session legacy
archive, and keeps the lost archive evidence. Loss needs durable evidence from a
loss transition; a failed replacement box is `replacement_failed`, never loss.
Never bypass a complete archive, abandon a checkpoint for a non-definitive restore
failure, or go empty before the lost box's provider lifetime ends. Keep consent
singleton-only and never replay unknown outcomes. See `docs/run-lifecycle.md`.

- Native Modal custody-proof transport is a separate private worker-host purpose, never ordinary service/agent delegation. Its MAC authenticates request bytes only; live original-human/grant/config/claim joins and physical-I/O settlement remain independent. Missing an explicitly configured deployment delegation root is OFF, not local/access-key fallback. See `docs/design/modal-recovery-assurance-2026-10-02.md`.

## Preparation, Git and files

Managed clones preserve authenticated credential-provider Git helper chains via
worker-stamped configuration, never by inheriting ambient image helpers. Keep
explicit native connection isolation and renewable host path selection intact;
see `docs/workspace-integrations.md` and the real-shell provider clone tests.

Missing Your GitHub access never fails a managed-sandbox turn: mint through
`personalGitHubUnavailable` (`RunGitCredentialOptions`), which returns that
binding as `unavailable` with the reason. Never drop the binding or fall back
to another identity for its repositories, and keep other mint errors fatal
(see `docs/personal-github.md`).

When the `azure` sandbox preparation profile is enabled and ARM/AZURE service-principal variables are allowed into the sandbox, the worker pre-authenticates normal Azure CLI inside the sandbox with `az login --service-principal` before the agent starts. There is no custom `opengeni-azure-login` helper. That sign-in (the Azure CLI's plain-text service principal secret and token cache) is kept outside the workspace, in `/tmp/opengeni-azure-cli` on the box (`packages/runtime/src/sandbox/azure-cli-config.ts`): a managed sandbox's HOME is its workspace, so the CLI's default `$HOME/.azure` would be saved in every workspace archive and restored into later boxes. `AZURE_CONFIG_DIR` is not a manifest variable (a live box rejects a changed manifest environment); the hook sets it for itself, each agent command selects the directory when the hook created it on that box, and an already set `AZURE_CONFIG_DIR` outside the workspace wins (one inside it is refused). A refusal is a soft setup failure whose notice tells the agent not to run `az login` itself; keep its exit codes (`AZURE_CLI_SIGN_IN_REFUSAL`) and that notice in step. Never sign the platform's service principal in under `$HOME`, and never run or select any of this on a Connected Machine.

Sandbox preparation is controlled by:

- `OPENGENI_SANDBOX_PREPARATION_PROFILES=none`, `azure`, `github`, or comma-separated profile names
- `OPENGENI_SANDBOX_ENV_ALLOWLIST=...` for extra explicit host env vars

Explicit `OPENGENI_GIT_*` settings can set sandbox git author/committer identity (the default for App and host repositories). Otherwise commit identity is per repository: the worker writes each mounted repository's local `user.name`/`user.email` from its own credential binding (App bot or the user's GitHub noreply address), and a per-turn `git` wrapper drops a stale baked `GIT_AUTHOR_*`/`GIT_COMMITTER_*` identity in older sandboxes. Ambient host `GIT_AUTHOR_*` and `GIT_COMMITTER_*` variables only pass through when the `github` preparation profile or env allowlist permits them.

Do not expect model provider credentials to automatically appear in the sandbox unless explicitly allowed.

The API and sandbox file-resource object-storage boundary supports `s3-compatible`, `azure-blob`, `aws-s3`, and `gcs`. Azure Blob-backed Docker/local sandboxes use native Azure Blob manifest mounts. Modal Azure Blob, AWS S3, and GCS file resources use short-lived signed download materialization.
