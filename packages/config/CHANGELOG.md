# @opengeni/config

## 6.61.1

### Patch Changes

- @opengeni/antigravity-subscription@6.61.1
- @opengeni/codex@6.61.1
- @opengeni/contracts@6.61.1
- @opengeni/xai-subscription@6.61.1

## 6.61.0

### Minor Changes

- e78588c: OpenAI-compatible endpoints (workspace and organization) take two optional request options: `authHeader` (`authorization_bearer`, the default, or `api_key_header` to send the key as `api-key`) and `apiVersion` (a validated `api-version` query parameter on every request). Both are additive; an endpoint without them behaves as before. Migration 2080 adds the two nullable organization endpoint columns.

  The Azure OpenAI connection accepts the resource endpoints Azure AI Foundry shows (`RESOURCE.cognitiveservices.azure.com`, `RESOURCE.services.ai.azure.com`, optionally with a project path) and stores them as the resource's v1 endpoint. A Foundry inference base URL ending in `/models` keeps that path.

  Organization Azure OpenAI accounts can sign in with the host's managed identity: `OPENGENI_AZURE_OPENAI_DEPLOYMENT_IDENTITY_AUTH=managed_identity` (user-assigned through `AZURE_CLIENT_ID`, system-assigned otherwise). There is no fallback to another credential, and startup refuses the setting without `OPENGENI_AZURE_OPENAI_DEPLOYMENT_IDENTITY_ENABLED=true`. `OPENGENI_AZURE_OPENAI_DEPLOYMENT_IDENTITY_ALLOWED_RESOURCES` limits the deployment's identity to named Azure OpenAI resources, checked on save and on every request. A managed identity endpoint that refuses the identity (400, 401 or 403, such as a wrong `AZURE_CLIENT_ID`; a 404 stays temporary because the instance metadata service answers 404 while it updates) is now a non-retryable rejection: setup answers 422 and runs fail as unavailable instead of being retried.

- e0a076c: Members can sign in to a custom API (one created from an OpenAPI document or GraphQL endpoint) with their own account instead of pasting a token. A workspace administrator sets up the API's OAuth 2.0 sign-in app once per provider domain: authorization and token URLs, client ID, a client secret that is encrypted and never returned, the scopes, and whether to send the RFC 8707 `resource` parameter (off by default). A member then signs in with an explicit Only me or workspace choice, and the result is an ordinary OAuth Connection that refreshes through the existing token broker with the app's current client: a rotated secret applies without a new sign-in, and removing the app makes members sign in again. New routes: `GET`, `PUT` and `DELETE /v1/workspaces/:workspaceId/integrations/custom-oauth-apps[/:providerDomain]` and `POST /v1/workspaces/:workspaceId/integrations/custom-oauth/start`, with matching SDK functions on the `@opengeni/sdk/custom-api-oauth` entry point, each taking the client first (`listCustomApiOAuthApps`, `saveCustomApiOAuthApp`, `deleteCustomApiOAuthApp`, `startCustomApiOAuth`). Operator OAuth clients in `OPENGENI_INTEGRATIONS_OAUTH_CLIENTS_JSON` may now set `sendResourceParameter: false` to stop sending `resource` for MCP sign-ins through that client. Nothing existing changes.

### Patch Changes

- 2b3ea24: Update the Codex client to 0.179.0 and let GPT-6.3 Astra on a Codex subscription hear requested excerpts of recorded calls and dictations. This does not change the live voice model or recording settings.
- Updated dependencies [b6c33b5]
- Updated dependencies [c979328]
- Updated dependencies [e78588c]
- Updated dependencies [2b3ea24]
- Updated dependencies [6058c5a]
- Updated dependencies [e0a076c]
  - @opengeni/contracts@6.61.0
  - @opengeni/codex@6.61.0
  - @opengeni/xai-subscription@6.61.0
  - @opengeni/antigravity-subscription@6.61.0

## 6.60.0

### Minor Changes

- fce46ac: Let an organization owner or admin price the models a deployment configures itself when the deployment gives them no price, such as Azure OpenAI deployments a self-hosted deployment serves by deployment name. `GET /v1/organizations/:id/deployment-models` lists them with `listPrice`, `listPriceKnown` and `deploymentPriced`, and `PUT /v1/organizations/:id/deployment-models/:modelId/list-price` with `{ expectedVersion, listPrice }` sets a base model (with an Azure deployment type) or the organization's own rate, the same shape as connected models. The price feeds usage estimates, Insights, task limits and allowances counting unbilled usage for that organization only. An operator `OPENGENI_MODEL_PRICING_JSON` entry, a registry or catalogue rate always comes first; the price never becomes debit authority or part of a model's definition, and usage already recorded keeps its cost. New SDK methods `listOrganizationDeploymentModels` and `setOrganizationDeploymentModelListPrice`. The console's price dialog also gains an optional cache-write rate, so every rate the price accepts can be set.
- 2d6cc67: Add organization instructions: one versioned instruction text that organization owners and admins set for every agent in every workspace of the organization. It is composed after the platform core prompt and before each workspace's own instructions, frozen per accepted turn like workspace governance, and given its own allowance on top of the composed governance size limit. New `GET`/`PUT /v1/organizations/:organizationId/instruction-policy`, `GET .../revisions/:revisionId` and `POST .../rollback` routes with matching SDK methods; agents can read it but never change it, and PostgreSQL refuses a write by anyone but the organization's owners and admins. Saves and rollbacks stay off until `OPENGENI_ORGANIZATION_INSTRUCTIONS_ENABLED=true`, which an operator sets once every turn worker composes organization instructions.

### Patch Changes

- Updated dependencies [cb0301b]
- Updated dependencies [fce46ac]
- Updated dependencies [2d6cc67]
- Updated dependencies [7686dd4]
  - @opengeni/contracts@6.60.0
  - @opengeni/codex@6.60.0
  - @opengeni/antigravity-subscription@6.60.0
  - @opengeni/xai-subscription@6.60.0

## 6.59.1

### Patch Changes

- @opengeni/antigravity-subscription@6.59.1
- @opengeni/codex@6.59.1
- @opengeni/contracts@6.59.1
- @opengeni/xai-subscription@6.59.1

## 6.59.0

### Patch Changes

- Updated dependencies [95fbc4a]
  - @opengeni/contracts@6.59.0
  - @opengeni/codex@6.59.0
  - @opengeni/antigravity-subscription@6.59.0
  - @opengeni/xai-subscription@6.59.0

## 6.58.0

### Minor Changes

- 7dcc7cc: Model provider HTTP calls now share one warm, multiplexed HTTP/2 connection per provider origin on Bun (`modelProviderFetch` and `withModelProviderConnections` in `@opengeni/network`). A cheap unauthenticated `HEAD /` keeps a recently used connection open across quiet spells shorter than the shortest provider idle cutoff, so the first call after a pause no longer pays a new TCP and TLS handshake. Origins that do not negotiate HTTP/2 fall back to pooled HTTP/1.1 before any request byte is sent. Request bodies, headers, streaming, cancellation, retries and error responses are unchanged. `OPENGENI_MODEL_PROVIDER_HTTP2_ENABLED=false` sends every provider call over pooled HTTP/1.1.

### Patch Changes

- fb22da1: Let a chat's agent hear and see what happened in a voice call or a dictated message, when it decides it matters.

  Recording calls is opt-in: off by default in `@opengeni/react` and `@opengeni/react-native`, so upgrading does not start recording anyone's calls. Turn it on with `callRecording: true` (React call controller, `SessionRealtimeControl`) or `recordCalls` on `NativeAgentCallProvider` (or `callRecording: true` on `useNativeSessionRealtime`); on Android also set the config plugin's `call.recordCalls: true`, which writes the manifest flag that lets the module install its recording tap on WebRTC's audio device. Without it the Android audio device is unchanged.

  A recorded call (`purpose: "call"`) holds the caller's microphone for the whole call, including while muted, at about 32 kbit/s, and up to one frame a second of a shared camera or screen (a frame nearly identical to the last one is skipped, with at least one every ten seconds). It is stored in the workspace's object storage, private to the caller, and deleted a day after the server created it, never later than the workspace's `recordings.retention.audioDays` (with `0`, nothing is recorded). Upload is best-effort through `createCallRecorder`; only durations cross the wire (the client sends `startedMillisecondsAgo`, the server answers `{ recording, elapsedMilliseconds, created }`), so a device clock that is off moves nothing. A reload or second tab adopts the server's recording, call clock and chunk numbering. `chunks/complete` answers `refused` for a call's chunks it will never take, which the recorder drops at once; unconfirmed chunks are retried with backoff a few times, and uploads end at the flush deadline after the call. The recorder reports `interrupted` after repeated failed uploads or when an upload request has had no answer for 20 seconds (a request with no answer after a minute counts as a failed attempt), and the call controls in both libraries show a small recording mark, and "Recording interrupted" in words (`snapshot.recording`). The web recorder rotates `MediaRecorder` every two minutes with a one-second overlap and marks each run's first chunk `startsRun`. A call recording's duration and track counts follow its uploaded chunks.

  Hand-off transcript lines carry times on the call's clock. Two unlisted tools, `recording_audio` and `recording_frames`, fetch exact stretches with stated costs and hard limits, offered only when the chat's model takes that input (audio only on routes with evidence, today the OpenAI API). An excerpt is cut once into an immutable file kept with the chat and replayed byte-identically; anyone who can read the chat can see or hear an excerpt the agent fetched, and it is served only through the chat, never as a workspace file, download link, search result or listing. With `audioDays` N it stores an expiry N days after it was fetched; shortening N or setting 0 expires older excerpts at the next reaper pass, while lengthening never extends one already kept, so an excerpt that is gone shows a short "no longer kept" note from then on.

  Rollout window (accepted): an API pod still on the previous release does not know that an excerpt is read only through its chat, so for the few minutes of a rollout it could list or serve an excerpt cut meanwhile to another member of that workspace. It closes when the rollout finishes.

  A dictation taken into a chat (`POST …/recordings/:recordingId/take`, `useVoiceInput`'s `sessionId`) is bound to the message that carries its id (`dictationRecordingIds`), which gets a reference to its audio. With `audioDays` 0 the take deletes the dictation and answers `taken: false`.

  Possibly breaking for exhaustive switches: the SDK's `RetainedOutputKind` union gains `recording_audio` and `recording_frame`. Everything else is additive: new purpose, track source, chunk field `startsRun`, track field `nextChunkNumber`, routes, options and exports.

- Updated dependencies [fb22da1]
- Updated dependencies [41fcff4]
- Updated dependencies [412fd9f]
  - @opengeni/contracts@6.58.0
  - @opengeni/codex@6.58.0
  - @opengeni/xai-subscription@6.58.0
  - @opengeni/antigravity-subscription@6.58.0

## 6.57.0

### Minor Changes

- 90509d5: Add a default-off personal Google Antigravity subscription adapter for managed deployments. Sign-in uses the OAuth client of Google's Antigravity CLI (the deployment supplies its id, secret and redirect) and the person pastes back the code Google shows; every request is then written the way that CLI writes it. Opengeni owns Gemini tool calls and history. A missing grant or model never routes the request to a paid Gemini API.
- f61efe5: GPT-Live calls on the OpenAI API's default host start faster: while a chat with such a voice is on screen, its call connection is kept prepared in advance (OpenAI Instant Connect): refreshed as the conversation or voice settings change and released while the page or app is in the background, so pressing Start applies a ready answer instead of waiting for a new negotiation, and the events data channel is pre-negotiated. The microphone is still asked for only at Start, billing still starts only when the call starts, and the server limits preparations per caller. On React Native, `SessionComposer` prepares the call its `call.sessionId` names through `NativeAgentCallProvider` (`prepareCall`; with `beforeCall`, only when the host passes `prepareCalls`). Routes without these (the EU host, Azure, the Codex subscription) start as before. The voice catalog reports `capabilities.instantConnect` and `capabilities.preNegotiatedDataChannel`; the SDK adds `prepareSessionRealtimeWebrtcConnection` and `instantConnect` and `preNegotiatedDataChannel` controller options plus `refreshPreparation()` and `releasePreparation()`. Deployments can list GPT-Live models for EU residency with `OPENGENI_GPT_LIVE_RESIDENCY_JSON` without a release.
- 78fa43e: GPT-Live voice can now run on the OpenAI API directly, with the deployment's key or a workspace's own key on the default or EU data residency host, including `gpt-live-1.2`. On models that take video, the caller can turn on their camera (or, on the web, share a screen) during a call; it is off by default and minutes with video are billed at the video price. Each live voice model now declares its capabilities (video, standby, reply timing, delegation, residency and list prices), and the voice catalog reports `capabilities` per model. The SDK adds `createGptLiveTransportStarter`, `sessionRealtimeUsesWebrtc`, a `video` controller option with `setVideoSource`, and `videoActive` on renew and end requests. All additions are optional; existing calls behave as before.
- f1a565d: Opengeni can run without Temporal. Set `OPENGENI_ORCHESTRATOR=postgres` to run session loops, turn dispatch, background jobs and scheduled tasks on PostgreSQL. Temporal stays the default, and nothing changes unless you set it.

  - `OPENGENI_ORCHESTRATOR` (`temporal` or `postgres`, default `temporal`) picks the engine for new work.
  - `OPENGENI_ORCHESTRATOR_DRAIN` (`auto`, `true` or `false`, default `auto`) keeps the other engine running until the work it owns has finished, so you can switch and switch back without stopping chats.
  - `OPENGENI_ORCHESTRATOR_TURN_LEASE_MS` (default 60000), `OPENGENI_ORCHESTRATOR_MAX_SESSION_LOOPS` (default 512), `OPENGENI_ORCHESTRATOR_CONTROL_POOL_MAX` (default 10) and `OPENGENI_ORCHESTRATOR_TURN_POOL_MAX` (default 3) tune the Postgres engine.
  - Temporal settings in `runOpenGeniWorker` and the API are optional when the Postgres engine is selected. Existing options and exports are unchanged.
  - Helm (`orchestrator.backend`, `orchestrator.drain`), Terraform (`orchestrator`, `temporal.mode = "none"`) and local development can install Opengeni without a Temporal server.

  See `docs/postgres-orchestrator.md` for the design and the switch-over steps.

- d4f4399: **Breaking, action required for self-hosted deployments that use OpenSandbox.** The OpenSandbox sandbox backend was removed. Opengeni now runs agent sandboxes on Opengeni compute (its own Firecracker microVMs), on Connected Machines, or on the other existing backends. The OpenSandbox code, the chart's OpenSandbox inventory RBAC and alert rules, the OpenSandbox stack wrapper and operator scripts, the observability `--opensandbox` overlay, the Azure Terraform sandbox node pool and the `OPENGENI_OPENSANDBOX_*` settings are gone. Deployments that don't set `OPENGENI_SANDBOX_BACKEND=opensandbox` need no action.

  Switch before you upgrade:

  1. Set `OPENGENI_SANDBOX_BACKEND` wherever you set it today (Helm `config.OPENGENI_SANDBOX_BACKEND`, your runtime Secret, or an `extraEnv` entry) to `compute` for Opengeni compute, whose hosts need `/dev/kvm` (bare metal, or a cloud VM with nested virtualization). Where KVM isn't available, set `selfhosted` and connect machines under Settings → Workspace → Machines. See [Sandboxes](https://github.com/Cloudgeni-ai/opengeni/blob/main/docs/self-hosting.md#sandboxes).
  2. Until you switch, nothing changes: `helm upgrade` stops with this message and the running release keeps working. The same happens for the observability chart with `opengeni.opensandbox.enabled`, a Terraform plan with `sandbox_node_pool.enabled = true`, and a deployment plan contract with `sandbox.backend: opensandbox`. A deployment configured by environment variable refuses to start with the same message.
     - `helm upgrade` reads Secrets you didn't create with the chart (`secret.existingSecret`, a separate migration Secret, or one an `extraEnv` entry references) from the cluster. A render without cluster access (`helm template`, Argo CD) can't see them. There a pre-upgrade hook checks the backend each enabled API, worker and catalog import Job will get, through the same references, and stops before anything changes: the migration Job, or a small `<release>-sandbox-backend-check` Job when the migration Job doesn't run before the upgrade (for example a worker-only release, or migrations disabled or moved to a post-upgrade hook). So you can switch by changing only the Secret: the render doesn't refuse a stale `config` value that a Secret it can't read may override, and the hook reads the live Secret.
     - Set `OPENGENI_SANDBOX_BACKEND` in an `extraEnv` entry as a literal or with `valueFrom` from a ConfigMap or Secret key. A value built with Kubernetes `$(NAME)` expansion or read from a pod field (`fieldRef`, `resourceFieldRef`) can't be checked before the pods start, so the upgrade stops and asks you to change it.
  3. Existing chats keep their history.
     - On `compute`, a chat continues on its next turn from its last saved `/workspace`. Files outside `/workspace` and running processes are not kept. To keep the latest changes, let active chats go idle before you upgrade.
     - On `selfhosted`, a chat runs only after someone picks a Connected Machine for it. It then works in that machine's own folder, not the saved OpenSandbox `/workspace`, so copy over any files it still needs.

  After the upgrade, remove the leftover OpenSandbox components. The Opengeni upgrade itself removes the chart's `<release>-opensandbox-inventory` Role and RoleBinding. Nothing renews the sandboxes this install left on OpenSandbox any more, so OpenSandbox deletes them by itself within 24 hours; you don't need to delete them.

  OpenSandbox itself (its controller and server, CRDs, namespaces and cluster RBAC) belongs to the whole cluster. Remove it only if you run it and nothing else uses it: every Opengeni install and any other app that used this OpenSandbox has switched to another backend or been stopped. An idle install has no sandboxes, so an empty sandbox list alone doesn't prove that. At least 24 hours after the upgrade, run both commands:

  ```bash
  kubectl get deploy,statefulset,daemonset,cronjob -A -o json \
    | jq -r '.items[] | select(.metadata.namespace != "opensandbox-system" and (tostring | test("opensandbox"; "i"))) | "\(.metadata.namespace)/\(.metadata.name)"'
  kubectl get batchsandboxes.sandbox.opensandbox.io,pools.sandbox.opensandbox.io,sandboxsnapshots.sandbox.opensandbox.io -A
  ```

  The first lists workloads outside OpenSandbox's own namespace that still mention it, for example an install with `OPENGENI_SANDBOX_BACKEND=opensandbox` or `OPENGENI_OPENSANDBOX_*` settings in its environment. Settings kept only in a Secret don't show up there, so also check the other installs you know of. If either command prints anything, or you aren't sure who else uses OpenSandbox, leave it in place. Otherwise uninstall it and remove what it leaves behind:

  ```bash
  helm uninstall opensandbox -n opensandbox-system   # if you installed it with kubectl apply, delete those objects instead
  kubectl delete namespace opensandbox opensandbox-system
  kubectl delete crd batchsandboxes.sandbox.opensandbox.io pools.sandbox.opensandbox.io sandboxsnapshots.sandbox.opensandbox.io
  kubectl get clusterrole,clusterrolebinding -o name | grep -i opensandbox   # delete any that remain
  ```

  Deleting the namespaces removes the `opensandbox-api-key` and `opensandbox-secure-access` Secrets, the secure-access ConfigMap and the controller metrics Service. Finally:

  - remove the `OPENGENI_OPENSANDBOX_*` keys from your runtime Secret;
  - drop `--opensandbox` and `values.opensandbox.yaml` from your observability install;
  - set `sandbox_node_pool.enabled = false` in the Azure Terraform. The next apply stops managing the pool but doesn't delete it, because another release on the cluster may still run sandboxes there. Once nothing uses it, delete it in Azure: `az aks nodepool delete --resource-group <resource-group> --cluster-name <cluster> --name <pool>` (the pool is named `sandbox` unless you set `sandbox_node_pool.name`).

- 0aad95c: Workspace archive tars that nothing references any more can now be retired. Until now a published archive was never deleted, so superseded revisions and every archive of a sandbox whose chats were deleted or archived stayed in object storage forever. The sandbox reaper can now list the archive prefix, keep unreferenced archives in a quarantine and, once they have stayed unreferenced for the whole quarantine, delete them one exact key at a time. It is off by default: set `OPENGENI_SANDBOX_ARCHIVE_RETIREMENT=preview` to only record what would go, and `enforce` to delete. `OPENGENI_SANDBOX_ARCHIVE_RETIREMENT_QUARANTINE_MS` (default 7 days) and `OPENGENI_SANDBOX_ARCHIVE_RETIREMENT_MIN_AGE_MS` (default 24 hours) tune it, and `bun run operator:sandbox-archive-retirement-summary` shows what enforce would delete. The database routines it needs are granted in a later release; until then the sweep reports itself unavailable. Object storage adapters gain an optional `listObjects`.

### Patch Changes

- ee2dcc8: Self-hosted deployments can transcribe meetings, dictation and the live transcript with Amazon Transcribe in their own AWS account, signed with the deployment's AWS identity. `OPENGENI_AWS_TRANSCRIBE_REGION` turns it on; nothing changes without it.

  Recorders name the live protocols they speak, so a client from before Amazon Transcribe gets a clear "update the app" refusal instead of a live transcript it cannot open. The console now allows the live transcript connections of ElevenLabs, OpenAI and Azure OpenAI as well.

- 06e2474: A workspace or organization compaction limit saved for a Claude subscription model now applies whichever of the model's IDs a turn runs under. The same model is listed as `claude/<model>`, `workspace-claude-subscription/<model>` and `organization-claude-subscription/<model>`; the limit was read only under the exact ID it was saved with, so a turn resolving the model under another ID kept compacting at the model's default. When more than one ID holds a value the lower one applies, and saving or resetting a limit now clears the model's other IDs.
- 14c55da: Knowledge vector indexing keeps working while work remains and takes turns between organizations. One pass used to embed at most 2 jobs of 32 chunks every 15 seconds (256 chunks per minute), in strict oldest-first order, so one large import held back every other organization's new entries. A pass now runs rounds until nothing is due or its time budget is spent, paced by a long-run chunk cap (256 chunks per minute by default) that holds across passes and control workers: each request waits until the cap allows its own chunks, so a one-chunk note is sent within a quarter of a second instead of after a full round's allowance, a job waits only after its funding and other gates have passed (outside its transaction, which is rolled back first so the gates' writes such as the frozen billing mode are not kept, with every gate run again in the transaction that sends the request) so a job that will not be sent never delays the next one, a request's chunks are counted when it is sent, a rate below the configured round sends smaller requests, and an indexing request is sent once (`embedMany(texts, { retry: false })`; the job's backoff retries it, search requests keep the client's retries), so any 60 seconds hold at most the rate plus one round, and the claim gives one place to the longest-waiting job and the others to one job per organization in turn. Every per-batch gate (funding, allowances, usage limits, EU residency) is unchanged. New settings: `OPENGENI_KNOWLEDGE_INDEX_JOBS_PER_ROUND` (4), `OPENGENI_KNOWLEDGE_INDEX_CHUNKS_PER_REQUEST` (32), `OPENGENI_KNOWLEDGE_INDEX_PASS_BUDGET_MS` (180000; 0 restores one round per pass) and `OPENGENI_KNOWLEDGE_INDEX_MAX_CHUNKS_PER_MINUTE` (256; raise it up to your embedding provider's quota, 0 removes the cap for unlimited indexing). The cap is a long-run limit, not a promise of unchanged embedding usage: the old schedule reached 256 chunks a minute only with full 32-chunk jobs (a backlog of one-chunk notes went at 8 a minute), while the new pass uses the cap whenever work is due. Size provider headroom from the burst bound, the cap plus one round in any 60 seconds (384 chunks with the defaults), leaving room for search traffic. A chunk is a Knowledge excerpt of up to 1,200 UTF-16 code units with the entry title added (`OPENGENI_DOCUMENT_CHUNK_SIZE` does not change it); token usage depends on the text, so measure representative inputs. New control-worker metrics: `opengeni_knowledge_index_chunks_embedded_total`, `opengeni_knowledge_index_jobs_total`, `opengeni_knowledge_index_passes_total`, `opengeni_knowledge_index_oldest_due_wait_seconds` and `opengeni_knowledge_index_due`. A locked job never hides a due job behind it from the claim. A pass ends itself inside its five-minute activity timeout: no round starts after the pass budget (at most 4:00, read immediately before each claim), and at a fixed hard stop at 4:30, or whenever the activity is cancelled, no further request starts, the request in flight is aborted (`embedMany(texts, { signal })`) and the jobs the round had not finished go back to the queue due at once, without a backoff or a failed attempt (`outcome="released"`, `ended="hard_stop"`); a request the provider answered before the stop keeps its own outcome, stored or failed with its backoff. Migrations 2048 and 2049 are rolling.
- 075253a: Organization and workspace model routes, and the embeddings endpoint, now use the deployment's resolved model catalog. On deployments that read their catalog from the database, adding or listing an OpenAI-compatible endpoint, OpenAI or Azure OpenAI custom models, or workspace model keys, and embeddings on an organization embedding model, could fail with a model alias collision from the environment's model registry, even after the change was saved.

  A workspace's or organization's own connected model now owns the ids under its provider namespace: a catalog model or alias that names such an id yields to it while that connection is present, instead of making every model lookup fail.

- 2f7edd6: A model id that the catalog redirects to a newer model (a catalog alias) now shows and is marked selected as that model in pickers and chat headers, instead of as an unknown model. Resuming a goal on a redirected id checks retirement and workspace policy against the model it now runs on.
- ae5cf6f: Sandbox commands, patches and image views no longer wait for the turn's remote tool lists, and each worker keeps remote MCP servers' tool lists across turns (keyed by workspace, person, server configuration and the exact credential; refreshed after a minute, dropped after ten). `OPENGENI_MCP_TOOL_LIST_CACHE_ENABLED=false` turns the cache off.
- 4e641c5: Record stateless token counts and provider costs separately from credit charges on billing usage events. Chat completions now accept the same optional reporting label as embeddings and decisions. Opengeni's own Knowledge and tool-search embedding requests and every dictation call now leave one usage record each, and a decision served by an Azure resource is recorded as Azure.
- a131ac3: The sandbox lease sweep's interaction-idle gauge now groups warm leases in one linear pass and reads each workspace in pages of at most 1,000 leases, so its memory and statement size no longer grow with a workspace's warm-lease count. Reading an existing command's output (the sweep's Connected Machine output replay, owned-command refresh and terminal replay) now stores it in bounded batches and pauses the runner while each batch is stored, instead of holding all retained output in memory, and a foreground command no longer keeps a second decoded copy of its output that nothing reads. Compute control answers larger than 64 MiB fail with a clear `response_too_large` error instead of being read whole, and error answers are read only up to 64 KiB. A memory spike logged for a multi-step worker activity now names the step that was running.
- f114c1e: New sessions on the built-in OpenAI/Azure route can now reuse a prompt prefix that their workspace's other sessions already cached. For GPT-5.6 and later models (including GPT-6.x), the built-in route now sends `prompt_cache_key` as a one-way hash of the workspace id instead of the session id. OpenAI's prompt-caching guide says the key is not needed to optimize caching on those models and only separates cache accounting, so with a key per session every new session had to write its whole prompt to the cache again. Different workspaces keep different keys and the raw id is never sent. Older models, registry providers, Codex and Claude are unchanged, and so is everything the model sees. Set `OPENGENI_OPENAI_PROMPT_CACHE_KEY_SCOPE=session` to restore per-session keys.
- Updated dependencies [7c35d1a]
- Updated dependencies [90509d5]
- Updated dependencies [1586a89]
- Updated dependencies [ee2dcc8]
- Updated dependencies [f7f24ea]
- Updated dependencies [f7081ae]
- Updated dependencies [8c84655]
- Updated dependencies [06e2474]
- Updated dependencies [944b52e]
- Updated dependencies [f61efe5]
- Updated dependencies [78fa43e]
- Updated dependencies [e8e5cdf]
- Updated dependencies [368d2e9]
- Updated dependencies [308f03b]
- Updated dependencies [1f3dab6]
- Updated dependencies [65b1206]
- Updated dependencies [ee9a6ad]
- Updated dependencies [bfb4eda]
- Updated dependencies [d4f4399]
- Updated dependencies [66b65b5]
- Updated dependencies [744c41e]
- Updated dependencies [e62d8a7]
- Updated dependencies [4e641c5]
- Updated dependencies [72e26b4]
- Updated dependencies [aeebe5f]
- Updated dependencies [f051e3b]
- Updated dependencies [3cd6382]
- Updated dependencies [7a5d1be]
  - @opengeni/contracts@6.57.0
  - @opengeni/antigravity-subscription@6.57.0
  - @opengeni/codex@6.57.0
  - @opengeni/xai-subscription@6.57.0

## 6.56.1

### Patch Changes

- @opengeni/codex@6.56.1
- @opengeni/contracts@6.56.1
- @opengeni/xai-subscription@6.56.1

## 6.56.0

### Patch Changes

- @opengeni/codex@6.56.0
- @opengeni/contracts@6.56.0
- @opengeni/xai-subscription@6.56.0

## 6.55.1

### Patch Changes

- Updated dependencies [4303499]
- Updated dependencies [f9b4ca2]
  - @opengeni/contracts@6.55.1
  - @opengeni/codex@6.55.1
  - @opengeni/xai-subscription@6.55.1

## 6.55.0

### Patch Changes

- Updated dependencies [daead38]
  - @opengeni/contracts@6.55.0
  - @opengeni/codex@6.55.0
  - @opengeni/xai-subscription@6.55.0

## 6.54.0

### Minor Changes

- cc0e031: Built-in GPT-6, GPT-6.2 and GPT-6.3 Astra on the direct OpenAI API now default to 272,000 context tokens, with 258,400 effective input and automatic compaction at 244,800. This reduces exposure to long-context pricing, at the cost of earlier summarization. Lower limits are respected. Other routes and model families are unchanged.

### Patch Changes

- Updated dependencies [e93f90b]
- Updated dependencies [e329042]
- Updated dependencies [db7b80e]
  - @opengeni/contracts@6.54.0
  - @opengeni/codex@6.54.0
  - @opengeni/xai-subscription@6.54.0

## 6.53.1

### Patch Changes

- @opengeni/codex@6.53.1
- @opengeni/contracts@6.53.1
- @opengeni/xai-subscription@6.53.1

## 6.53.0

### Minor Changes

- e046b81: Add GPT-6.3 Astra (`gpt-6.3-astra`) as the default built-in public OpenAI model and the first built-in Codex subscription choice (`codex/gpt-6.3-astra`). GPT-6.2 Astra remains selectable. Configured defaults and database-managed catalog membership are not rewritten.

  GPT-6.3 Astra supports Standard and Fast (2× Standard), not Ultrafast. Standard pricing is $8 input, $0.40 cached input, $10 for 30-minute cache writes and $40 output per million tokens; above 272,000 input tokens the whole request is priced at $16, $0.80, $20 and $60 respectively. Native audio and video input and Persistent mode are not added.

### Patch Changes

- ebd90b4: A Files, Git, Terminal, Browser or Computer request made straight to a sandbox now always ends. It stops at a hard limit of 30 minutes from when it starts its sandbox work (`OPENGENI_SANDBOX_DIRECT_OPERATION_DEADLINE_MS`); file transfers and browser state transfers extend that limit to their own. Its routed sandbox calls also stop it once at least 10 consecutive ones have failed over at least 2 minutes (`OPENGENI_SANDBOX_DIRECT_OPERATION_FAILURE_WINDOW_MS`); each retry after a failure waits longer, up to 5 seconds. Browser and Computer controller requests are bounded by the limit only, and are refused once the request stops, including their controller starts and retries. A stopped request answers 503 `upstream_unavailable` with `details.code` `sandbox_direct_operation_abandoned`: a read is marked retryable, and a request that may have acted is marked `outcomeUnknown` and not retryable. It then gives up its hold on the sandbox so the background reconciler can settle anything it left running, waiting first for any sandbox call, write or sandbox start still in flight; a stopped request never starts its sandbox afterwards. Each stop is counted in `opengeni_sandbox_direct_operation_abandoned_total` and logged. Before, a terminal command whose sandbox process could no longer be read retried cleanup indefinitely and kept its sandbox held. `@opengeni/runtime` exports `DirectSandboxOperationBudget`, `SandboxDirectOperationAbandonedError` and `ControllerRequestTracker`; `RoutingSandboxSession` accepts optional `admitProviderCall` and `trackWorkspaceMutation`, `SandboxChannelAService` optional `abandonSignal` and `extendDeadline`, and `BrowserControlClient` and `provisionBrowserControlClient` optional `beforeLongRequest` and `trackRequest`.
- Updated dependencies [202ba39]
- Updated dependencies [5c73aa3]
- Updated dependencies [e046b81]
- Updated dependencies [a1bc39f]
- Updated dependencies [2b9baf6]
- Updated dependencies [48de3a3]
  - @opengeni/contracts@6.53.0
  - @opengeni/codex@6.53.0
  - @opengeni/xai-subscription@6.53.0

## 6.52.0

### Patch Changes

- Updated dependencies [79ae8ba]
- Updated dependencies [2eb6fba]
- Updated dependencies [8a9ab2a]
- Updated dependencies [626b967]
  - @opengeni/contracts@6.52.0
  - @opengeni/codex@6.52.0
  - @opengeni/xai-subscription@6.52.0

## 6.51.1

### Patch Changes

- @opengeni/codex@6.51.1
- @opengeni/contracts@6.51.1
- @opengeni/xai-subscription@6.51.1

## 6.51.0

### Patch Changes

- Updated dependencies [68d6d49]
  - @opengeni/contracts@6.51.0
  - @opengeni/codex@6.51.0
  - @opengeni/xai-subscription@6.51.0

## 6.50.0

### Minor Changes

- dc3542d: Allowed models can include newer versions. An organization's or workspace's model list gains an optional `includeNewerModels` switch, off by default, so every saved list keeps its exact meaning. When its owner turns it on, a listed model also allows the newer models the deployment catalog declares as replacing it (the new optional `supersedes` field on catalog models), only on the same provider route, credential source, billing, cost class and residency. The organization and workspace lists are each checked with their own switch. Workspace catalog models report `newerVersionOf`, and Allowed models shows the newer versions a list allows as checked and locked.

### Patch Changes

- 7fa96e1: A large compute box now counts as its factor (2 for twice the memory) in an organization's running-box limit where the large size is offered, so waking sleeping large boxes cannot take an organization past its plan's limit. The large cap still limits only how many new large boxes an organization starts; wakes are bounded by the running-box limit. Going over behaves as that limit always has: a turn waits, other holders are refused, and a new large box that would pass it is made standard. Organizations with only standard boxes, and deployments without the large size, are unchanged.
- dc3542d: Image generation uses newer OpenAI image models. The Vercel AI Gateway image route defaults to `openai/gpt-image-2.6-sunburst` at the same Opengeni credit price as `openai/gpt-image-2`, which stays priced for deployments that set `OPENGENI_IMAGE_GENERATION_MODEL` to it. The native hosted `image_generation` tool on direct OpenAI uses `gpt-image-2.5-sunburst`, the newest model the Responses API image tool accepts. An image tool call retried on a worker with a different image model at the same price no longer fails: before the provider is called it switches to that model, and afterwards the reserved operation is recovered without a second provider call. A switch to a model with a different price or credit usage model is still refused.
- Updated dependencies [44f6a85]
- Updated dependencies [b5cf9bd]
- Updated dependencies [c94d160]
- Updated dependencies [dc3542d]
  - @opengeni/contracts@6.50.0
  - @opengeni/codex@6.50.0
  - @opengeni/xai-subscription@6.50.0

## 6.49.0

### Minor Changes

- af6bda6: Azure Blob object storage can sign in with an Entra identity instead of Shared Key. Set `OPENGENI_OBJECT_STORAGE_AZURE_AUTH` to `deployment_identity` (workload identity federated token or client secret from `AZURE_TENANT_ID`/`AZURE_CLIENT_ID`) or `managed_identity` (system- or user-assigned managed identity) together with `OPENGENI_OBJECT_STORAGE_AZURE_ACCOUNT_NAME`. Server-side blob calls then use a bearer token for `https://storage.azure.com/.default`, and every presigned upload and download URL is a user-delegation SAS signed with a cached user delegation key that is refreshed an hour before it expires and always outlives the SAS it signs. With the account's Shared Key access disabled, attachments, uploads, downloads, artifact and site paths and sandbox materialization keep working. `shared_key` stays the default and is unchanged; a mode that cannot work fails at startup with a configuration error naming what is missing.
- 2e865cf: A session can ask for a larger Opengeni compute sandbox with `sandboxSize: "large"` on create, for heavy work such as a full typecheck or database test suites. A deployment offers it by setting `OPENGENI_COMPUTE_LARGE_MEMORY_MIB` (and optionally `OPENGENI_COMPUTE_LARGE_VCPUS`, `..._LARGE_MEMORY_REQUEST_MIB`, `..._LARGE_CPU_REQUEST_MILLIS`, `..._LARGE_DISK_MIB`; unset requests scale with the box), and bounds how many new large boxes one organization starts while it runs that many with `OPENGENI_COMPUTE_LARGE_MAX_PER_ORGANIZATION` (default 3). The standard size stays the default for everyone. A create is never refused over it: where the large size is not offered, the organization is on a Free or unpaid plan, it is at its cap, or a large sandbox cannot be placed, the session gets the standard size and is told so once. A large sandbox's warm time is metered and priced as that many standard sandboxes, so box-time limits and Insights weigh it, only for the sessions that ask. Migration 1952 (rolling) adds the nullable `sessions.sandbox_size` and lets agent-created children carry it. The per-organization cap counts running large boxes when a new box is admitted, under the organization lock, for turns and for opening a desktop, terminal or file editor; a sleeping large box holds no slot and always wakes at its own size. Migration 1982 (rolling) adds an organization-wide large-box count, created without runtime EXECUTE; until a later migration grants it, admission counts workspace by workspace. An invalid large size is not offered and is logged, never a boot failure.
- 566b2c2: Google Vertex AI can be connected under Models, for a workspace or the whole organization, so Gemini usage is billed to a Google Cloud project and draws on its credits. Connect provider has a Google Vertex AI step that takes a service account key file, the project and the region. It is saved as an OpenAI-compatible endpoint at the project's Vertex AI address; the key file is stored encrypted and never sent anywhere, Opengeni exchanges it with Google for short-lived access tokens and signs each request with one. A key file is accepted only for a Vertex AI address, and a Vertex AI address only with a key file. Gemini models on Vertex AI accept images, are recorded with implicit prompt caching, and start with the low, medium and high reasoning levels (medium by default). Output token counts now include thinking tokens for Chat Completions servers that report them outside the completion count, as Vertex AI does.

### Patch Changes

- 7b47ff1: Meeting speakers are told apart more reliably. Our own diarizer now uses NVIDIA's Nemotron 3 Diarization, a Streaming Sortformer that remembers every voice across the whole recording, instead of pyannote segmentation with VBx clustering, so there is no separate step guessing how many people spoke.

  - On 17 tracks of 12 real meetings scored against ElevenLabs Scribe v2, words given to the wrong speaker fell from 12.1 to 9.3 percent on average; an eight-minute meeting of four people in one room went from 50.5 to 31.7 percent.
  - The model goes through a meeting while it is recorded and keeps its small state beside the audio, so after stop only the last minutes are left. A track scanned in parts gets exactly the same speakers as one scanned at once.
  - Voice vectors still come from 3D-Speaker CAM++, so existing voiceprints keep matching. The same vectors join speakers the model split, and honour a given number or maximum of speakers.
  - Speaker detection takes about 4.2 CPU minutes per hour of audio instead of 7. Its memory is about 650 MB plus 2 MB per minute of audio (audio is now held as 16-bit floats).
  - The speaker models artifact has a new pinned digest: it gains the Sortformer model (OpenMDW-1.1) and loses the segmentation, ResNet34-LM and PLDA files, 794 MB in all. The chart's speaker models cache grows from 1 GiB to 2 GiB to hold two copies; raise it too if you override `worker.control.speakerModelsCache.sizeLimit`.
  - `RecordingDiarizer` no longer takes `callAudio`.

- Updated dependencies [b628998]
- Updated dependencies [2e865cf]
- Updated dependencies [566b2c2]
- Updated dependencies [f809da2]
- Updated dependencies [9b64628]
- Updated dependencies [290c776]
- Updated dependencies [30c013a]
  - @opengeni/contracts@6.49.0
  - @opengeni/codex@6.49.0
  - @opengeni/xai-subscription@6.49.0

## 6.48.0

### Minor Changes

- 0c0b9a0: The delegation, Better Auth and GitHub App manifest-state secrets can now be rotated with an overlap. During a rotation, set the value being retired as `OPENGENI_DELEGATION_SECRET_PREVIOUS`, `OPENGENI_BETTER_AUTH_SECRET_PREVIOUS` or `OPENGENI_GITHUB_APP_MANIFEST_STATE_SECRET_PREVIOUS`, and it is still accepted wherever that secret is verified or decrypted. New values are always signed with the current secret. Unset, nothing changes. See "Rotating signing secrets" in docs/deployment.md for the steps and the effects that remain.

  - `OPENGENI_BETTER_AUTH_SECRET_VERSIONED=true` keeps Better Auth on versioned secrets; set it from the first Better Auth rotation on. `bun run auth:reencrypt-tokens` (in the API image) re-encrypts stored sign-in tokens under the current secret, so the previous one can be dropped.
  - Verification functions in `@opengeni/contracts` and `@opengeni/github` (`verifyDelegatedAccessToken`, `openCallingWorkspaceProof`, `verifyCallingWorkspaceProof`, `readSignedState` and related) also accept a list of secrets, current first; a single string works as before.
  - The API refuses to start with a `_PREVIOUS` value that has no current value or equals it, with `OPENGENI_BETTER_AUTH_SECRET_PREVIOUS` but without `OPENGENI_BETTER_AUTH_SECRET_VERSIONED=true`, and while rotating the delegation secret without `OPENGENI_ENROLLMENT_SIGNING_SECRET` and `OPENGENI_STREAM_TOKEN_SECRET`.
  - The API request log records, for every request with a delegated token, its principal kind, which Opengeni minter it came from, its envelope and whether the current or a retired delegation secret verified it (`delegatedKey`), so a rotation shows who still uses the old value. `signedDelegatedAccessTokenClaimsWithKey` in `@opengeni/contracts` returns which secret verified a token.

- 424ac05: Azure OpenAI usage is priced by the deployment type that serves it. A Global Standard deployment keeps the catalogue rate; a Data Zone Standard deployment pays Azure's published Data Zone rate (+10% in the US data zone, and in the EU data zone +20% for the GPT-6 family and +10% for GPT-5.6 and the embedding models). Regional Standard, and data zones other than the US and EU, have no verified rate and stay unpriced instead of borrowing one. A built-in or registry Azure route takes its type from its residency declaration; an undeclared one is priced as Global Standard. An organization's Azure deployment, or a workspace's Azure model key, priced from a base model can now name its deployment type (`listPrice.azureDeployment`: `global`, `data_zone_us`, `data_zone_eu` or `regional`), set in the price dialog's new Deployment type field. Explicit operator and administrator rates are never changed, and usage already recorded keeps its cost.
- 845d1f0: NATS now runs with least privilege. The API, the workers and the artifact outbox dispatcher each sign in as their own NATS user, limited to the subjects they use; only the auth-callout responder may read `$SYS`, and authorization requests are sealed to its curve key (xkey). Machine agents answer control requests through a one-reply NATS response permission instead of a publish grant on every reply inbox, and the API and workers sign the control requests they send to machine agents, which agents verify once a deployment enforces signatures. See "NATS least privilege" in docs/deployment.md for the new secrets and the two-step upgrade.

  - New settings: `OPENGENI_NATS_API_USER`/`_PASSWORD`, `OPENGENI_NATS_WORKER_USER`/`_PASSWORD`, `OPENGENI_NATS_ARTIFACT_OUTBOX_USER`/`_PASSWORD`, `OPENGENI_SELFHOSTED_NATS_CALLOUT_XKEY_SEED`, `OPENGENI_SELFHOSTED_CONTROL_SIGNING_KEY` and `OPENGENI_SELFHOSTED_CONTROL_SIGNATURES_ENFORCED`. Each component falls back to `OPENGENI_SELFHOSTED_NATS_CONTROL_USER`/`_PASSWORD` while a deployment migrates.
  - `@opengeni/events` exports the component permission lists (`NATS_COMPONENT_PERMISSIONS`, `renderNatsAuthCalloutConfig`) and the control-request signing helpers; `EnrollmentCredentials` carries `controlVerificationKeys`.
  - Helm: `artifactOutboxDispatcher.natsControlPasswordSecretKey` is replaced by `natsPasswordSecretKey`; new `nats.authCallout.componentUsers`, `nats.authCallout.legacyControlUser`, `nats.authCallout.xkey` and `selfhosted.controlSignatures`.

- fa0866b: Build each sandbox admission's compute policy once, with every bound required. `acquireLease` takes `computePolicy` (from `sandboxComputePolicy(settings)`, or the named `"unbounded_test_fixture"` opt-out) in place of the separate `sandboxPlanLimits`, `subscriptionPlansEnabled` and `sandboxFleetLimits` fields, so leaving one out can no longer mean "no limit". The spawner result now carries a `createAdmission`, and `establishSandboxSessionFromEnvelope` requires it for `create-or-restore` (it replaces `createIdentity`), so only the holder lease admission elected can create a provider box. A deployment that configures subscription plans, plan limits or fleet limits must enable `OPENGENI_SANDBOX_OWNERSHIP_ENABLED`: startup refuses that configuration otherwise, because the unowned per-run path creates boxes outside any lease.
- 8a877ea: Self-hosting is easier to install and run.

  - `docs/self-hosting.md` installs Opengeni on one VM (k3s) or an existing cluster in a few commands, with the essential settings, models (OpenAI, Anthropic, Claude on Amazon Bedrock), email, GitHub, sandboxes, upgrade, rollback, backups and troubleshooting.
  - The Helm chart adds an opt-in `values.self-host.yaml` profile: set `publicUrl` and the allowed sign-up addresses, and the chart derives the ingress, TLS and URLs and creates every Secret it needs, never overwriting existing keys. Missing required settings stop the install with the setting to fix.
  - `OPENGENI_FIRST_ACCOUNT_SETUP_CODE`: while a deployment has no account, email sign-up needs this code, so nobody who learns an allowed address can create the first account before you. The sign-up form asks for it (client config `setupCodeRequired`), and once an account exists it is no longer asked for. The self-host profile generates it and the install prints how to read it.
  - `helm test` runs a smoke check that the API, TLS, sign-in, a model reply and a sandbox command work, with PASS, FAIL or SKIP per check.
  - `deploy/stacks` adds production values for Temporal, NATS, ingress-nginx, cert-manager and external-secrets.
  - Managed email can send through Amazon SES: `OPENGENI_MANAGED_EMAIL_DELIVERY=ses` with `OPENGENI_SES_REGION` and `OPENGENI_EMAIL_FROM` uses the AWS SDK default credential chain, so no email key is stored. Resend stays the default.
  - Microsoft sign-in works with a single-tenant Entra app: `OPENGENI_MANAGED_AUTH_MICROSOFT_TENANT_ID` limits sign-in and SSO admin consent to that tenant. `OPENGENI_ENTRA_SSO_FOR_ALL_ORGANIZATIONS` offers Entra ID single sign-on to every organization; it is on in the self-host profile and off by default.
  - Existing deployments render and behave as before.

- 634f78c: A self-hosted install can create its own GitHub App from inside Opengeni. With `OPENGENI_GITHUB_APP_MANIFEST_SETUP_ENABLED=true` (on in the chart's `values.self-host.yaml`) and no GitHub App configured yet, organization admins see a "Create app" button in the repository picker. It runs GitHub's manifest flow against the install's public URL and then shows the exact `kubectl` command that stores the App's settings in the runtime Secret and restarts Opengeni. Members who aren't admins don't see it, and it goes away once an App is configured. Hosted and local installs are unchanged.

  - `githubAppSettingsFromManifestConversion` in `@opengeni/github` returns the App settings from a manifest conversion as name/value pairs.
  - The free OpenRouter default moves from `nvidia/nemotron-3-super-120b-a12b:free`, which OpenRouter no longer serves for free, to `nvidia/nemotron-3-ultra-550b-a55b:free`. The old product id stays accepted as an alias.
  - Settings search finds organization pages (such as Models) that the simplified settings rail hides, and the sign-up hint no longer refers to a "local stack".
  - `OPENGENI_ALLOWED_USER_EMAIL_DOMAINS` lets people at a company domain (an exact match) sign up once their address is verified, by Microsoft, Google or email verification. `OPENGENI_MANAGED_AUTH_SIGNUP_MICROSOFT_ONLY=true` creates new accounts only with Microsoft sign-in (refusals answer `403 SIGNUP_MICROSOFT_ONLY`, client config `signUpMicrosoftOnly`); the first account made with the setup code is unaffected. Both default off, are wired into the Helm chart and the VM Terraform roots, and leave hosted installs unchanged.
  - A self-hosted install can create its Slack app from inside Opengeni too. With `OPENGENI_SLACK_APP_MANIFEST_SETUP_ENABLED=true` (on in `values.self-host.yaml`, off on the VM stacks, which Slack can't reach) and no Slack app configured, a workspace admin who administers the organization sees "Create Slack app" on the Slack page. It opens Slack's create-from-manifest page with this install's manifest, or copies the manifest, and then names the settings to set. The SDK adds `getOpenGeniSlackAppSetup` (`GET /v1/workspaces/{workspaceId}/connections/slack-bot/app-setup`). `docs/self-hosting.md` gains a Slack section. Hosted installs are unchanged.

- 23de966: Self-hosted deployments can send every Opengeni email (invitations, verification, password reset and notices) through their own SMTP relay instead of Resend: set `OPENGENI_MANAGED_EMAIL_DELIVERY=smtp` with `OPENGENI_SMTP_HOST` and `OPENGENI_EMAIL_FROM`. TLS is required and the relay's certificate verified by default (implicit TLS or STARTTLS, with an optional private CA); an unencrypted relay needs an explicit opt-in and cannot use a password. SMTP has no idempotency key, so a send whose outcome is unknown is never repeated automatically: the invitation shows that it needs checking against the relay's log. Resend stays the default and is unchanged.
- 6d14672: Agents can use AWS through an IAM role, with no long-lived keys. A workspace admin sets the role with `PUT /v1/workspaces/:workspaceId/aws-role` (`putWorkspaceAwsRole` in `@opengeni/sdk/workspace-integrations`); Opengeni generates the external ID for the role's trust policy. The worker assumes the role with its own AWS identity (EC2 instance profile, EKS IRSA or Pod Identity, or environment) and gives agent commands `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_SESSION_TOKEN` and, when set, `AWS_REGION`, renewed before they expire. A refused AssumeRole shows the agent and the person why and how to fix it, without blocking the turn. Operators opt in with `OPENGENI_AWS_ROLE_CREDENTIALS_ENABLED=true`; the worker honors `AWS_ENDPOINT_URL_STS`. Setup: `docs/credentials.md#aws-iam-roles`.
- cca5130: Workspace cloud identities for AWS, Azure and Google Cloud, and cloud secret stores as vaults. Opengeni signs a short-lived token for each workspace (subject `workspace:<id>`) as its organization's OpenID Connect issuer; the customer's cloud trusts it for that workspace and agent commands get the cloud's standard variables and files, renewed before they expire: AWS keys through `AssumeRoleWithWebIdentity` (no worker AWS identity or `OPENGENI_AWS_ROLE_CREDENTIALS_ENABLED` needed), an Azure federated token file (`AZURE_FEDERATED_TOKEN_FILE`, `ARM_USE_OIDC`), and a GCP workload identity federation configuration (`GOOGLE_APPLICATION_CREDENTIALS`). Admins set them with `GET/PUT/DELETE /v1/workspaces/:workspaceId/cloud-identities[/:cloud]` and test them with `POST …/:cloud/verify` (`getWorkspaceCloudIdentities`, `putWorkspaceCloudIdentity`, `deleteWorkspaceCloudIdentity`, `verifyWorkspaceCloudIdentity`). AWS Secrets Manager, Azure Key Vault and Google Secret Manager connect as read-only vault providers that authenticate with the same identity, link per workspace like any provider vault, and resolve values at execution time. The `/aws-role` routes and external-ID roles keep working unchanged. Setup: `docs/credentials.md#cloud-identities`, `docs/external-vaults.md#cloud-secret-stores`. Installs on a private network can publish the issuer's discovery document and public keys to a public bucket (`OPENGENI_IDENTITY_ISSUER_URL`, `OPENGENI_IDENTITY_ISSUER_BUCKET`); the signing key stays in Opengeni. Organization admins rotate the signing key with `POST /v1/organizations/:organizationId/identity/rotate` (the next key is always published ahead and starts signing a day after clouds can read it; the previous one stays published) and publish again with `POST …/identity/publish` (`rotateOrganizationIdentityIssuer`, `publishOrganizationIdentityIssuer`).

### Patch Changes

- 5a0d37d: OAuth refresh is now bound to the connection's client registration. Each OAuth connection records which client it refreshes with (new column `connections.oauth_client`, migration 1886): a client the deployment configures, by key, or the connection's own client. A configured client's secret, auth method and token endpoint come from settings and that binding only, so rotating a configured client secret (Slack, Microsoft Dynamics, Fiken, `OPENGENI_INTEGRATIONS_OAUTH_CLIENTS_JSON` entries) now takes effect without reconnecting. A stored client ID alone no longer selects a configured client. Connect flows still write the earlier copy of a configured client's secret so that the previous release keeps refreshing during a rolling update; refresh no longer reads it, and the next release stops writing it.

  After the release has fully rolled out, run `bun run db:backfill-connection-oauth-clients` (counts only) and then with `-- --apply` to record the binding for existing connections and remove the configured secrets copied into them; run it again after the release that stops writing the copy. See "Which client a refresh uses" in docs/remote-mcp-credentials.md.

- e04f06b: Chats feel instant. The first message in a new chat shows as soon as it is sent, and the header no longer says "Done" while Pause still shows. Hovering a chat in the list prefetches its details and latest messages, so it opens faster. Uploads can record a pasted text's line count (`pastedText: { lines }`), which file reads return. GPT and Grok models no longer have a short label, so the model chip shows the full name instead of "6 Luna". `useFileAttachments().addFiles` accepts `{ pastedText }`. `productShortLabelForModelId` in `@opengeni/config` is deprecated; the catalog no longer uses it.
- f9a27de: Claude models that don't support mid-conversation system messages no longer fail a turn after a background command result, a tool load or another runtime notice arrives. Before, Opengeni sent those notices as `role: "system"` messages to every Claude model. Claude Sonnet 4.6, Opus 4.6 and 4.7, Haiku 4.5 and Sonnet 5 reject that with HTTP 400 ("role 'system' is not supported on this model"), on Amazon Bedrock and the Claude API alike, and the chat then stayed broken. The model profile now says which models accept them (Fable 5.2, Opus 5.5, Sonnet 5.5, Haiku 5.5, Opus 5 and Opus 4.8). Every other model, including models without a profile, gets those notices as user content where they arrived, after a fixed "Opengeni system message" lead-in, so the prompt cache keeps working. A chat that already failed this way recovers on its next turn.
- f19ce96: A compute sandbox's disk now grows while it runs when it fills up. When its agent reports less than 2 GiB free, the API asks compute to make the disk 8 GiB longer, up to `OPENGENI_COMPUTE_DISK_GROWTH_MAX_MIB` (default 32768 MiB; `0` turns it off). The sandbox's host books and lengthens the disk where it runs and the guest grows its file system live; nothing is moved or restarted. The default disk of a new sandbox is unchanged. Compute's control service gains `POST /v1/sandboxes/{id}/grow-disk` (ADR 49), and `ComputeControlClient` gains `growDisk`. A host busy with the sandbox, short of disk or from an earlier release refuses without moving it, and the API asks again later. Control services, hosts and the API roll out in any order.
- 3bff237: Two more deployment settings let a self-hosted deployment run with a closed egress list. `OPENGENI_PUBLIC_SKILL_SOURCES_ENABLED=false` stops public Skill search and import: the API and workers never contact `skills.sh` or `api.github.com`, the search, preview and install routes answer 404 with the reason, the agent tools and `skills_sync` refuse a public source, the web app hides the public catalog and the import from a URL, and `/v1/config/client` reports the new optional `publicSkillSources: false`. Skills uploaded directly and the built-in library keep working. `OPENGENI_REMOTE_IMAGE_FETCH_ENABLED=false` stops the API fetching images from other hosts for the console: the image proxy and the sidebar link icon route answer 404 without fetching, an icon a custom MCP server names by URL is not requested, the web app shows its own fallback without asking, and `/v1/config/client` reports the new optional `remoteImageFetch: false`. The console's image policy is unchanged, so the browser does not load those images directly either. Both default to `true`, so nothing changes unless an operator sets them.
- 7a982a4: Two deployment settings let a self-hosted deployment run with a closed egress list. `OPENGENI_MCP_REGISTRY_DISCOVERY_ENABLED=false` stops the public MCP registry search: the discovery route answers an empty list without contacting `registry.modelcontextprotocol.io`, the web app stops offering the search, and `/v1/config/client` reports the new optional `mcpRegistryDiscovery: false`. `OPENGENI_DESKTOP_RELEASE_LOOKUP_ENABLED=false` stops the API asking GitHub for the newest desktop release: a pinned `OPENGENI_DESKTOP_STABLE_VERSION` is still served, and without one the `/desktop` routes answer 404, `/v1/config/client` reports the new optional `desktopDownloads: false`, and the web app stops offering desktop downloads. Both default to `true`, so nothing changes unless an operator sets them.
- 9c839d3: The `earlierTurnToolOutput` workspace setting is retired. Chats always keep every earlier turn's tool output in the model's copy, as before the setting existed. The settings API still accepts `"keep"`, `"clear"` or `null` for the field so no caller breaks, but nothing reads it any more. Its types are marked deprecated, and the `OPENGENI_EARLIER_TURN_TOOL_OUTPUT` deployment variable is no longer read.

  The internal exports added with the setting are removed again: `Settings.earlierTurnToolOutput` in `@opengeni/config`, and `getSessionHistoryItemById` and `getSessionFirstRequestToolsRevision` in `@opengeni/db`. They only appeared in canary releases and are not part of the public SDK surface.

- 096b167: Saved secret values no longer come back to the agent in tool output. When a chat uses a saved secret, its exact value (and its JSON-escaped, URL-encoded and base64 forms) in command output (including what a Codemode program prints), file reads, browser and connector results and tool errors is replaced with `[redacted secret: Item/field]` before the result is stored or sent to the model. Values shorter than 8 characters, usernames, URLs and one-time codes are left as they are, and `secret_get` still returns the value when asked for it. Redacting command output as it is stored for the timeline is off by default for this release; turn it on with `OPENGENI_STORED_COMMAND_OUTPUT_REDACTION_ENABLED=true` once no older release runs.
- Updated dependencies [0c0b9a0]
- Updated dependencies [5c2a4cc]
- Updated dependencies [424ac05]
- Updated dependencies [c5a00a6]
- Updated dependencies [de9c5ad]
- Updated dependencies [35cec06]
- Updated dependencies [e04f06b]
- Updated dependencies [2d4bdd5]
- Updated dependencies [b0080ef]
- Updated dependencies [92930e6]
- Updated dependencies [66a28db]
- Updated dependencies [5d37061]
- Updated dependencies [17e669e]
- Updated dependencies [845d1f0]
- Updated dependencies [57b4c48]
- Updated dependencies [3bff237]
- Updated dependencies [7a982a4]
- Updated dependencies [b5244bb]
- Updated dependencies [9c839d3]
- Updated dependencies [580f8b7]
- Updated dependencies [8a877ea]
- Updated dependencies [634f78c]
- Updated dependencies [9737669]
- Updated dependencies [8397eb4]
- Updated dependencies [3b66823]
- Updated dependencies [fca0257]
- Updated dependencies [b68265e]
- Updated dependencies [6d14672]
- Updated dependencies [cca5130]
- Updated dependencies [b623a30]
- Updated dependencies [3d4986c]
  - @opengeni/contracts@6.48.0
  - @opengeni/codex@6.48.0
  - @opengeni/xai-subscription@6.48.0

## 6.47.0

### Patch Changes

- Updated dependencies [bb9580e]
  - @opengeni/contracts@6.47.0
  - @opengeni/codex@6.47.0
  - @opengeni/xai-subscription@6.47.0

## 6.46.1

### Patch Changes

- Updated dependencies [a33cfa9]
  - @opengeni/contracts@6.46.1
  - @opengeni/codex@6.46.1
  - @opengeni/xai-subscription@6.46.1

## 6.46.0

### Minor Changes

- aa863a7: Documents and presentations also download as PDF where the deployment converts them. The materializer makes and verifies the DOCX or PPTX as before; a control worker then converts that exact file to PDF with the LibreOffice already in the worker image, one conversion at a time, in a fresh directory and profile, with no macros or network, kernel resource limits and a wall timeout. A failed source, a file that references anything outside its package, and a conversion that fails, runs too long or grows too large fail the export at once; only infrastructure errors retry, a bounded number of times. `pdf` appears in `exportFormats` only where `OPENGENI_ARTIFACT_PDF_CONVERSION_DEPLOYED` is set (Helm sets it with the materializer and workers), so older servers and deployments without the step are unchanged.

  `exportEditableArtifact` accepts `format: "pdf"` (with a seven-minute default deadline, `EDITABLE_ARTIFACT_PDF_EXPORT_DEADLINE_MS`). `EditableArtifactView` accepts `exportArtifact(opened, format, signal)`; with it, Download in a document or presentation opens a small menu with the Office format and PDF whenever the server lists PDF, and stays one click otherwise. `downloadArtifact` keeps working and offers only the Office format. The worker image now runs `tini` as PID 1, so exited LibreOffice helper processes are reaped.

- d3122ae: Workspaces can make long, reused chats cheaper with the new `earlierTurnToolOutput` workspace setting. With `"clear"`, the model's copy of a chat replaces larger text outputs of earlier turns' tool calls (file reads, diffs, API listings) with a short note saying how to read them again with `tool_result_read`, or to run the tool again for the current state. The current and the previous turn always keep their outputs, and so do Skill and tool-search results. Older outputs are cleared only at a turn that starts 30 minutes or more after the chat's last activity, when the prompt cache has expired anyway, so no clearing ever throws away a warm cache. Stored history never changes. The default stays `"keep"` (deployment default `OPENGENI_EARLIER_TURN_TOOL_OUTPUT`), so nothing changes for anyone who does not opt in.
- 133c183: Agents acting as a person through Your GitHub can now push changes to `.github/workflows/*`. Connects and reconnects ask GitHub for `repo workflow`, set by the new `OPENGENI_GITHUB_PERSONAL_OAUTH_SCOPES` deployment setting (only `repo` and `workflow` are allowed, and `repo` is required; an invalid value logs a warning and asks for `repo` alone). Existing `repo`-only connections keep working. When GitHub refuses one of their pushes for a missing `workflow` scope, Git now shows a reconnect link that opens an "Allow workflow changes" action, and `github_connect_link` reports `workflowAccess` and `workflowAccessUrl`. Connection metadata records the granted scopes in `oauthScopes`; the `grantedScopes` authority stays `["repo"]`, so older releases keep accepting these connections during a rolling deploy. The Your GitHub OAuth state is now bound to the browser that started it, like other integration sign-ins.

### Patch Changes

- bff72c2: Operators can tell their own tool (MCP) server outages from customers'. The MCP lifecycle and tool-call metrics gain an `origin` label (`platform` or `customer`; servers a customer attached are `customer`), and a turn a customer's required tool server failed counts as `failure_origin="customer_tool_server"`, not as a platform failure. The critical `OpenGeniMcpStrictConnectFailed` alert and the MCP failure-ratio alerts now cover only servers Opengeni runs (series without the label still count), and the new warning `OpenGeniCustomerMcpStrictConnectFailed` tracks customers' servers. Existing metric names and labels, API and SDK shapes, and what customers see are unchanged.
- de1f115: A model on an organization's or workspace's own OpenAI or Azure OpenAI connection that is priced as a reviewed GPT model (its price basis) now accepts image input and JSON-schema structured output, as that model does. Models without such a basis stay text-only without structured output.
- 9c959f6: A model on an organization's own OpenAI connection, or a workspace's own OpenAI or Azure OpenAI connection, that is priced as a reviewed GPT model now offers that model's reasoning-effort control (the deployment's allowed efforts and default), as the deployment's own GPT models and organization Azure deployments already did. Models without such a basis keep no reasoning control.
- bf249dd: A model on an organization's own Vercel AI Gateway or OpenRouter connection that names a route the deployment has reviewed now takes that route's reviewed capabilities and context limits (image and file input, reasoning, structured output, prompt caching), as an organization Opper model already did. Before, such a model was declared text-only with a fixed 1M-token context window. Other models keep the conservative declaration.
- 8f56247: A Free or plan-less organization that bought credit or had a paid subscription now gets a paid plan's sandbox limits (the `pro` entry of `OPENGENI_SANDBOX_PLAN_LIMITS_JSON`, by default 20 running boxes and 10 viewer-only boxes, 3 per member) instead of Free's 2 running boxes, and still none of the unpaid-only bounds. Admission, the compute-bounds reaper, rig verification and the viewer-only reaper all apply it. Organizations that never paid keep the Free bounds, a held or denied one is still restricted until it pays, and on a deployment without subscription plans a plan-less organization keeps its own limits. New `sandboxPlanLimitTier` and `sandboxPlanLimitForStanding`.
- 0d50654: Managed sandboxes no longer save the platform's credential files in the workspace. Git provider tokens, each chat's binding tokens and personal GitHub broker passes, and the Codemode bearer were written under `$HOME/.opengeni`, and a managed sandbox's home directory is its workspace, so workspace archives and snapshots saved them and later sandboxes restored them. They now live in `/tmp/opengeni-credentials` on the sandbox (mode 0700, refused when it is a link or another user's directory), outside the workspace; a replaced or restored sandbox gets them again from the next turn's setup. `OPENGENI_GIT_CREDENTIALS_DIR`, `OPENGENI_GIT_TOKEN_FILE` and `OPENGENI_CODEMODE_TOKEN_FILE` default to that directory. A sandbox that was already running keeps its old manifest, so Opengeni's commands and the `git`, `gh`, `glab`, `az` and askpass helpers replace exactly the old default path with the new one; a path set to anything else is used as given. Connected Machines are unaffected.

  The Git credential helpers move with the tokens and Git runs them through `/bin/sh`, so a sandbox whose `/tmp` is mounted noexec still authenticates. Git setup and renewal and the per-turn Codemode bearer seed remove the old token files from `.opengeni` in the workspace (only regular files with the platform's names that nothing wrote for 65 minutes, so an earlier release's worker still serving the same sandbox keeps its files, never through a link, and only when the home directory is the workspace), along with personal GitHub broker passes a stopped worker left staged in the workspace for more than ten minutes. Archives and snapshots taken before the upgrade still contain the copies present when they were taken. GitHub App tokens and Codemode bearers in them expire within an hour of minting and broker passes within five minutes; tokens an embedding host supplies for GitLab, Azure DevOps or other bindings last as long as the host issues them for, so a host that issues long-lived tokens should rotate them. See "Platform credential files in sandboxes" in `docs/credentials.md`.

- d6727ef: Self-hosted installs can run Site SQL, live hints and app server code with the Helm chart's `appRuntime`: the Sites gateway on open-source workerd in the cluster, with app server code in a separate locked-down runner pod. Off by default; hosted Opengeni is unchanged. Its image, `ghcr.io/cloudgeni-ai/opengeni-app-runtime`, ships with every release (amd64 and arm64) like the other images, and the chart uses the release it ships with. See `docs/self-hosted-app-runtime.md`.

  - `@opengeni/contracts/cluster-local` adds `isClusterLocalServiceHostname`.
  - `OPENGENI_SITES_GATEWAY_INTERNAL_ORIGIN` may use plain `http://` on a cluster-local `<service>.<namespace>.svc` name.

- 8ba3032: Self-hosting fixes from running Claude on Amazon Bedrock on EKS.

  - When `OPENGENI_OPENAI_ALLOWED_MODELS` names any `bedrock/` model, Bedrock discovery no longer adds every model and inference profile in the region: it offers only the allowed and default models (and `OPENGENI_BEDROCK_MODELS`). Without a `bedrock/` entry, discovery behaves as before.
  - The "Use Opengeni credits" switch only applies where credits are billed (Stripe billing or managed usage limits). Deployments without credit billing no longer refuse the deployment's own models, images or video when it is off, and the model access settings hide the switch. `WorkspaceModelAccessPolicy` gains an optional `creditBilling` field.
  - Bedrock calls a person started are signed with the per-person attribution role, including chat titles, compaction without a resolved model and API model calls (including agent calls). Service, API-key and scheduled work with no person keeps the pod role.
  - Managed sign-in reads `sslmode=require` and `prefer` like libpq and the other database pools (encrypt without verifying the CA), so RDS no longer fails Google sign-in with a self-signed certificate error. `verify-ca` and `verify-full` still verify.
  - The Helm chart's API NetworkPolicy admits the release's worker pods, which call the API's built-in tool server on every turn. The platform NetworkPolicies select `worker-control`/`worker-turns` pods for NATS and Temporal and let Temporal's own services reach the frontend.
  - Packaged release and canary charts set `config.OPENGENI_DEPLOYMENT_REVISION` to their source commit, so the web bundle no longer reloads once per tab after a deploy. Generated deployment plans install every new release first without the application, so the first `--wait` no longer waits on pods that need the post-install migration; they do so only when a successful `helm list` shows no release, so a failed lookup stops the plan instead of draining a live install.
  - The OpenSandbox chart preparation verifies the assembled chart's file contents instead of tar/gzip bytes, so it reproduces on any machine.

- 2f3e3c3: Meeting speakers are told apart more reliably, especially in long meetings in one room. Our own diarizer now clusters voices with VBx and a PLDA, the method pyannote community-1 uses, on WeSpeaker ResNet34-LM vectors, so it settles how many people spoke per recording instead of cutting at one fixed distance.

  - On real meetings scored against ElevenLabs Scribe v2, words given to the wrong speaker fell from 12.8 to 9.9 percent on average, and on a four-hour meeting in one room from 23.7 to 11.3 percent (four speakers found for two people before, two now).
  - Voice vectors for recognising people in later recordings still come from 3D-Speaker CAM++, so existing voiceprints keep matching.
  - The speaker models artifact gains the ResNet34-LM model, its PLDA and their CC-BY-4.0 licenses, with a new pinned digest. Speaker detection takes about 7 CPU minutes per hour of audio instead of 3.
  - Without the new files in the models directory, the executable clusters as before.

- Updated dependencies [6e8b232]
- Updated dependencies [9b610ba]
- Updated dependencies [3b5a4e9]
- Updated dependencies [6bd83aa]
- Updated dependencies [d3122ae]
- Updated dependencies [163a701]
- Updated dependencies [03f8484]
- Updated dependencies [1ebd49e]
- Updated dependencies [ab466be]
- Updated dependencies [12bfd00]
- Updated dependencies [641c896]
- Updated dependencies [92a123a]
- Updated dependencies [133c183]
- Updated dependencies [92118df]
- Updated dependencies [61ee612]
- Updated dependencies [fe60567]
- Updated dependencies [140d90c]
- Updated dependencies [8d971d0]
- Updated dependencies [1cb7489]
- Updated dependencies [d6727ef]
- Updated dependencies [8ba3032]
- Updated dependencies [11788d3]
- Updated dependencies [e18c080]
- Updated dependencies [9b610ba]
  - @opengeni/contracts@6.46.0
  - @opengeni/codex@6.46.0
  - @opengeni/xai-subscription@6.46.0

## 6.45.1

### Patch Changes

- 33058b9: The release workflows publish the pinned recording speaker models to ghcr as one OCI artifact, addressed by digest (`ghcr.io/cloudgeni-ai/opengeni-speaker-models@sha256:9d8f699f…`). A control worker whose image has no baked copy fetches it in the background at startup, checks every file against its pinned sha256 and size, and moves the complete copy into place in one rename; failures retry with jittered exponential backoff and never stop the worker, and recordings run without our speaker models until the copy is ready. The baked copy is still shipped and always preferred, and turn workers never fetch. New settings: `OPENGENI_RECORDING_SPEAKER_MODELS_ARTIFACT` (defaults to the pinned digest; `none` turns fetching off) and `OPENGENI_RECORDING_SPEAKER_MODELS_CACHE_DIR`.
- Updated dependencies [56810e5]
  - @opengeni/contracts@6.45.1
  - @opengeni/codex@6.45.1
  - @opengeni/xai-subscription@6.45.1

## 6.45.0

### Minor Changes

- 1809c7c: A model server on the same computer works with locally run Opengeni without other setup. The single-machine and local Kubernetes profiles accept `http` and private, LAN and localhost OpenAI-compatible model endpoints, through the new `OPENGENI_MODEL_ENDPOINTS_ALLOW_PRIVATE_NETWORK_TARGETS`, which covers model endpoints only (other integrations keep their own setting) and keeps link-local and cloud metadata addresses refused. When Opengeni runs in a container, a loopback model URL (`localhost`, `127.0.0.1`, `::1`) is tried in the container first and, when nothing answers there, dialed at the computer it runs on, keeping its URL and `Host` header: at `OPENGENI_MODEL_ENDPOINTS_LOCALHOST_ADDRESS` (a hostname or IP; the single-machine profile sets the node's IP), or at `host.docker.internal` (Podman: `host.containers.internal`) where it resolves. Opengeni's own ports go straight to the computer, so a model server on 8000 is not shadowed by the API. A model server inside the container or sharing its network keeps working as before. If nothing answers on the computer either, connecting says to check the server runs and listens on more than the computer's own localhost. `@opengeni/network` adds `modelEndpointFetch`, `modelEndpointPrivateNetworkAllowed`, `modelEndpointLocalhostReroute` and `LocalhostRerouteUnreachableError`. Hosted deployments are unchanged and stay public-HTTPS-only.

### Patch Changes

- e98213e: Amazon Bedrock deployments can run Amazon Ergo 1.0 (`bedrock/global.amazon.ergo-1.0`, `bedrock/us.amazon.ergo-1.0`). It uses Bedrock's OpenAI-compatible Chat Completions route with the existing SigV4 signing, AWS credentials and per-user attribution role, and Opengeni marks the stable prefix for Bedrock's explicit prompt cache. Discovery lists the Ergo profiles the account offers, and usage is priced with cache reads and writes. Claude keeps the native Messages route.
- b507368: A sandbox that reaches its provider deadline no longer loses a save that finished. The mandatory pre-deadline save now starts early enough for a whole drain snapshot, which may run up to `sandboxDrainProviderSnapshotTimeoutMs` (10 minutes by default). It used to start about 4 minutes before the deadline, sized only to one attempt's 60-second wait, so a multi-gigabyte tar copy could not finish before the box ended. A capture that fails because its box is already gone now keeps its claim. Before, that failure released the claim, and a complete capture of the same box arriving moments later from another worker was refused as fenced and deleted. With the claim kept, that capture publishes, or repairs the cold lease after the loss is committed.
- Updated dependencies [f62bc67]
  - @opengeni/contracts@6.45.0
  - @opengeni/codex@6.45.0
  - @opengeni/xai-subscription@6.45.0

## 6.44.0

### Patch Changes

- e54635a: `OPENGENI_EXPERIMENT_KNOWLEDGE_RETRIEVAL_GUIDANCE` is retired. The Knowledge retrieval, correction and standing-preference guidance it switched on by default is now always part of the agent instructions, so the default prompt is unchanged. A deployment that still sets the variable keeps booting: the value is ignored and a one-time warning asks the operator to remove it, including when it is set to `false`.

  `coreInstructions` and `composeAgentInstructions` in `@opengeni/runtime` no longer take an `experiments` parameter: they are now `coreInstructions(workspaceEnvironment, rig, session)` and `composeAgentInstructions(template, workspaceEnvironment, rig, session)`.

- 7b12b21: Retire thirteen runtime settings whose feature is fully rolled out or whose code is gone. Default behaviour does not change. A deployment that still sets one keeps booting: the value is ignored and a one-time warning asks the operator to remove it.

  - Always on now: `OPENGENI_AGENT_OP_STREAM_ENABLED` (Connected Machine exec already required op-stream), `OPENGENI_VOICE_INPUT_RESUMABLE_ENABLED` (still offered only when object storage and ffmpeg are available), `OPENGENI_WORK_DISCOVERY_ENABLED`, `OPENGENI_WORK_CLAIM_MUTATIONS_ENABLED` and `OPENGENI_WORK_DISCOVERY_HUMAN_ADVISORIES_ENABLED`.
  - Former experiments, now always on: `OPENGENI_EXPERIMENT_SYSTEM_PROMPT_CACHE_SPLIT`, `OPENGENI_EXPERIMENT_CUT_POLLING` and `OPENGENI_EXPERIMENT_OUTPUT_COST` (the lean `exec_command` schema).
  - Read by nothing: `OPENGENI_WORK_DISCOVERY_AUTOMATIC_NUDGES_ENABLED`, `OPENGENI_SUBSCRIPTION_CORE_SHADOW_ENABLED`, `OPENGENI_SUBSCRIPTION_CORE_SHADOW_TIMEOUT_MS`, `OPENGENI_CODEX_FLEET_POLICY_SHADOW_ENABLED` and `OPENGENI_VOICE_INPUT_CODEX_EXPERIMENTAL`.

  The matching `Settings` fields are gone from `@opengeni/config`, and `createComputeAgentPlane` and `installComputeAgentPlane` in `@opengeni/core` no longer take `settings`.

- 8d995e6: Scheduled runs of one organization that are due at the same instant now start 2 seconds apart instead of all at once, and none waits more than 60 seconds (past the 31st start, the rest share that last slot). Each start reserves the organization's next free slot in one database statement; the first start after a quiet spell goes at once, and an interval schedule never waits half its own period or more. Thirty-odd runs firing together at 08:00 UTC opened about a hundred fresh database connections in one second and made that minute use most of the production database's CPU. `OPENGENI_SCHEDULED_TASK_START_SPACING_MS` (default 2000, 0 turns it off) and `OPENGENI_SCHEDULED_TASK_START_MAX_DELAY_MS` (default 60000, at most 120000) tune it. Pacing is per organization: different organizations due at the same instant still start together. Event, manual and retried runs are not paced. Rolling back to a release without pacing is not replay-safe for starts still waiting for their slot (up to the maximum delay); set the spacing to 0 and wait that long first.

  The sandbox viewer names its viewer before attaching and releases it (best effort) when the panel closes or the chat changes, even if the attach never answered. The session header's last-turn policy no longer sends or keeps a model-account read whose request was cancelled. Listing a GitHub App's repositories reads its installations, and the pages after the first, concurrently, with at most 8 GitHub requests in flight across all installations, so large installations list in about two round trips instead of one per hundred repositories.

- ec3a005: Turns start faster. The turn worker keeps at least 4 database connections open between turns (`OPENGENI_WORKER_DATABASE_WARM_CONNECTIONS`; the control worker keeps none). It is a floor, not extra connections: connections in use count toward it, so a worker holds max(its peak concurrent use, 4), never more than the pool maximum. It warms them because a new connection plans every query from scratch: a session read took 61 ms on a new connection and 5 ms on a warm one, and turns usually arrive less often than the 30-second idle timeout. The claim also starts loading provider credentials as soon as the capability settings are read, alongside the session read, and starts the human-input and approval resume reads as soon as the trigger is read; results and errors are unchanged. New worker metrics show pool behaviour: `opengeni_database_pool_connections_opened_total`, `opengeni_database_pool_connection_open_seconds` and `opengeni_database_pool_transaction_admission_seconds` (pool wait, any connection open, and BEGIN). `createDb` takes `poolObserver` and `warmConnections` for the same.
- Updated dependencies [639ec54]
- Updated dependencies [eb6c41f]
- Updated dependencies [c0355db]
- Updated dependencies [b2df3ed]
- Updated dependencies [72cb5cf]
- Updated dependencies [da4e39d]
- Updated dependencies [0a255a8]
- Updated dependencies [8d995e6]
- Updated dependencies [8cefd06]
- Updated dependencies [09f96c5]
- Updated dependencies [e2ede0b]
- Updated dependencies [a390ce0]
  - @opengeni/contracts@6.44.0
  - @opengeni/xai-subscription@6.44.0
  - @opengeni/codex@6.44.0

## 6.43.0

### Minor Changes

- 1450728: Embeddings. `POST /v1/workspaces/:workspaceId/embeddings` and `client.embed` take the OpenAI embeddings request (`model`, `input` as a string or up to 2,048 strings, optional `dimensions` and `encoding_format`, and a reporting-only `tenantLabel`) on an organization OpenAI model or Azure OpenAI embeddings deployment, and answer with the provider's response byte for byte, so vectors are never rounded or re-encoded. Organization custom models take `kind: "embedding"` (OpenAI and Azure OpenAI only), checked with an embeddings request and kept out of chat catalogs. Calls are admitted and settled like chat completions on the same model, with `tenantLabel` recorded on the usage; a chat model answers 400 `model_not_embedding`, provider rate limits answer 429 with the provider's `retry-after-ms` and `retry-after` passed on, provider refusals 400 and other failures 502. `text-embedding-3-large` and `text-embedding-3-small` get reviewed list rates.

### Patch Changes

- 982f99b: A managed email (sign-up verification, password reset, invitation, notice) that fails or has an unknown outcome now logs one structured error with its kind, errorClass, the provider's HTTP status and error name, and the sender domain, never the recipient, link, token or API key. Better Auth's error line now names the errorClass too. The API also warns at startup when `OPENGENI_RESEND_API_KEY` is set outside local/test while the sender is still the built-in default `Opengeni <auth@mail.opengeni.ai>`, which Resend refuses on any account that has not verified that domain; set `OPENGENI_EMAIL_FROM` to a sender on a domain verified in your Resend account. `DEFAULT_MANAGED_EMAIL_FROM` is exported from `@opengeni/config`.
- Updated dependencies [bc56bf0]
- Updated dependencies [240a57e]
- Updated dependencies [e4b5533]
- Updated dependencies [2d054b6]
- Updated dependencies [6111731]
- Updated dependencies [b9a1fd6]
- Updated dependencies [78df5ae]
- Updated dependencies [1450728]
- Updated dependencies [214dec3]
- Updated dependencies [31d82e7]
- Updated dependencies [047fd2a]
- Updated dependencies [6d8357d]
  - @opengeni/contracts@6.43.0
  - @opengeni/codex@6.43.0
  - @opengeni/xai-subscription@6.43.0

## 6.42.1

### Patch Changes

- @opengeni/codex@6.42.1
- @opengeni/contracts@6.42.1
- @opengeni/xai-subscription@6.42.1

## 6.42.0

### Minor Changes

- bf87544: Support Sign in with Apple as an optional managed sign-in method, including native browser sign-in and personal Security settings. Sign Apple client secrets automatically and expose a token revocation helper for account deletion flows.
- cd461f0: Add versioned AI provider disclosure and consent for native app requests, with authenticated self-service API and SDK methods to review, grant and withdraw permission.
- ebca2a8: Add the self-service account deletion API, its SDK methods, and the managed membership and erasure lifecycle behind it.

### Patch Changes

- 9d0896d: Email sign-in can now require the same Turnstile challenge as email sign-up, to stop scripted password guessing. Turn it on with `OPENGENI_SIGN_IN_CHALLENGE_ENABLED=true` (default off; needs the signup challenge on). The client config then reports `signInChallengeRequired`, the Sign in form shows the widget and sends its token, and refusals use sign-up's error codes.

  Failed rows in the missing quiescence-receipt wake repair now log their error class and PostgreSQL SQLSTATE (no IDs or messages), so the worker's repair failures can be diagnosed.

- Updated dependencies [9d0896d]
- Updated dependencies [bf87544]
- Updated dependencies [cd461f0]
- Updated dependencies [27ba8d2]
- Updated dependencies [42dc05c]
- Updated dependencies [826dcce]
- Updated dependencies [3ace70b]
- Updated dependencies [b7064b0]
- Updated dependencies [ebca2a8]
  - @opengeni/contracts@6.42.0
  - @opengeni/codex@6.42.0
  - @opengeni/xai-subscription@6.42.0

## 6.41.0

### Patch Changes

- bbbeecf: Add Heedeo signup scoring, off by default. An operator mode (`heedeoSignupMode`: `off`, `shadow` or `enforce`, through the signup network velocity setter) and the `OPENGENI_HEEDEO_*` keys turn it on. Shadow scores each new account once, just before it is created, and stores the verdict without acting on it; enforce refuses a signup in Heedeo's `block` band. Heedeo failures never block a signup. The client config gains an optional `auth.heedeo` (publishable key and script URL) while scoring is on.
- Updated dependencies [bbbeecf]
- Updated dependencies [dd6dd0b]
  - @opengeni/contracts@6.41.0
  - @opengeni/codex@6.41.0
  - @opengeni/xai-subscription@6.41.0

## 6.40.0

### Patch Changes

- Updated dependencies [8a8579a]
- Updated dependencies [2a4f625]
- Updated dependencies [2a4f625]
  - @opengeni/contracts@6.40.0
  - @opengeni/codex@6.40.0
  - @opengeni/xai-subscription@6.40.0

## 6.39.0

### Patch Changes

- Updated dependencies [e4598af]
- Updated dependencies [e4598af]
- Updated dependencies [9012657]
- Updated dependencies [fb71d94]
- Updated dependencies [b8a49e1]
  - @opengeni/contracts@6.39.0
  - @opengeni/codex@6.39.0
  - @opengeni/xai-subscription@6.39.0

## 6.38.0

### Patch Changes

- 279ae6e: `OPENGENI_ORG_AGENTS_ACCOUNT_IDS` accepts `*` to turn Console agents on for every organization. A list of organization ids still turns them on for those organizations only, and empty (the default) keeps them off.
- Updated dependencies [f1289fa]
- Updated dependencies [f9b646c]
- Updated dependencies [5b2cd0d]
- Updated dependencies [b193d0c]
- Updated dependencies [bfe5398]
- Updated dependencies [b902e4e]
  - @opengeni/contracts@6.38.0
  - @opengeni/codex@6.38.0
  - @opengeni/xai-subscription@6.38.0

## 6.37.3

### Patch Changes

- Updated dependencies [556abe5]
  - @opengeni/contracts@6.37.3
  - @opengeni/codex@6.37.3
  - @opengeni/xai-subscription@6.37.3

## 6.37.2

### Patch Changes

- Updated dependencies [c78d62c]
  - @opengeni/contracts@6.37.2
  - @opengeni/codex@6.37.2
  - @opengeni/xai-subscription@6.37.2

## 6.37.1

### Patch Changes

- 17783d3: Skill preview and install can read GitHub with a deployment token, so they no longer share GitHub's anonymous 60 requests/hour limit. Set the optional `OPENGENI_SKILL_IMPORT_GITHUB_TOKEN` to a fine-grained token with public-repository read access only; reads with it still refuse any repository that isn't public, and an invalid token now says so. Generated runtime artifacts carry the setting when it is set. Thanks to @hadialjurdi7-dot.
  - @opengeni/codex@6.37.1
  - @opengeni/contracts@6.37.1
  - @opengeni/xai-subscription@6.37.1

## 6.37.0

### Patch Changes

- Updated dependencies [c778f4a]
- Updated dependencies [9eee30c]
- Updated dependencies [a2ad192]
- Updated dependencies [36f5f96]
- Updated dependencies [cf218c3]
- Updated dependencies [9f7efdb]
- Updated dependencies [a0b9135]
  - @opengeni/contracts@6.37.0
  - @opengeni/codex@6.37.0
  - @opengeni/xai-subscription@6.37.0

## 6.36.0

### Minor Changes

- 8ace4d4: Run Claude on Amazon Bedrock with the deployment's AWS identity: set `OPENGENI_BEDROCK_REGION` to use the native Messages transport against Bedrock, with `eu.`/`us.`/`global.` inference profiles, inference-profile ARNs, model discovery, Bedrock pricing and opt-in per-user cost attribution through an assumed role. The deployment model credential source (`ModelCredentialSourceV1` `mechanism`) gains the value `aws_iam`; clients that switch on it should treat unknown values as a deployment credential. While Bedrock is on, `OPENGENI_MODEL_PROVIDERS_JSON` cannot use the provider id `bedrock`.
- bede91b: The function `apply_patch` tool takes an optional `then` shell command. It runs once, only after every patch operation applied, through the same `exec_command` path (sandbox, lean defaults, turn cancellation, finish floor, secret references and leak guard, truncation and approval policy), inside the exclusive edit call, and its result follows the patch result in the same tool output. A failed patch leaves it unrun and says so. The tool description notes that one patch can change several files, and one system-prompt sentence suggests batching decided edits and passing the follow-up check as `then`.

  The function `apply_patch` is applied one file section at a time: an Add File section without lines creates an empty file instead of failing the whole patch, an Invalid Context failure is followed by the closest matching region of the file with line numbers, a section whose hunks were written out of file order is retried in file order when each hunk matches exactly one place, and each section reports its own result.

  All of this is on by default; `OPENGENI_EXPERIMENT_APPLY_PATCH_THEN=false` restores the previous plain tool.

### Patch Changes

- e765d11: Enable live browser and computer viewing through a product session proxy with an explicit viewer origin, without changing console CORS. Embedders can also hide advanced browser controls, render the intervention banner separately, and translate the task vault display name.
- Updated dependencies [f2c07c2]
- Updated dependencies [8ace4d4]
- Updated dependencies [27832fd]
- Updated dependencies [23e52db]
- Updated dependencies [27832fd]
- Updated dependencies [59235cb]
- Updated dependencies [b1abd39]
- Updated dependencies [837e58f]
- Updated dependencies [4e1a07f]
- Updated dependencies [55539f1]
- Updated dependencies [66fc51d]
- Updated dependencies [db606a9]
- Updated dependencies [27832fd]
- Updated dependencies [f2c07c2]
- Updated dependencies [b1abd39]
- Updated dependencies [837e58f]
- Updated dependencies [188cef1]
- Updated dependencies [267e190]
- Updated dependencies [b7b28cf]
- Updated dependencies [684587a]
  - @opengeni/contracts@6.36.0
  - @opengeni/codex@6.36.0
  - @opengeni/xai-subscription@6.36.0

## 6.35.0

### Patch Changes

- Updated dependencies [5fe41ba]
- Updated dependencies [7eda7f0]
- Updated dependencies [7eda7f0]
- Updated dependencies [fa938cd]
- Updated dependencies [74f4771]
- Updated dependencies [8bf1ec2]
- Updated dependencies [227502b]
  - @opengeni/contracts@6.35.0
  - @opengeni/xai-subscription@6.35.0
  - @opengeni/codex@6.35.0

## 6.34.0

### Patch Changes

- 71c05a3: While the card verification gate is on, a new Free or plan-less organization's agent can use a sandbox for 10 minutes (`cardTrialBoxSeconds`, one box at a time) before an owner must add a card. Terminals, desktops, viewers and background processes still need the card, and the reaper drains leftover boxes once the trial is used.
- Updated dependencies [9a84b63]
- Updated dependencies [e292b4a]
  - @opengeni/contracts@6.34.0
  - @opengeni/codex@6.34.0
  - @opengeni/xai-subscription@6.34.0

## 6.33.0

### Minor Changes

- a204fd7: Tool results no longer lose data. One result now shows the model up to 25,000 tokens (100,000 bytes) of text by default, up from 10,000 tokens (about 48 KB), the same as Claude Code's default MCP output limit. A larger result is stored whole as a workspace File and the model sees its start (shell output: its head and tail), the total size and the exact `tool_result_read {"resultId","offset"}` call that reads the rest from durable storage, with or without a sandbox. This replaces both the head/tail cut that dropped the middle of results between about 48 KB and 1 MiB and the separate over-1 MiB spill. `tool_result_read` is never in a first-request tool list: the model loads it by exact name through tool search, so no session's tool list changes. Only newly produced results change; history already sent replays byte for byte.

### Patch Changes

- 176ccd5: `buildOpenGeniAgent` now mounts attached files for its `activeSandboxBackend` instead of the deployment's default sandbox backend, matching where their downloads go. Before, a caller passing an active backend that differs from the default could get a mount its box cannot use (for example an error with a Modal default and Azure Blob storage). Tests now start a turn with an attachment on every sandbox backend with every object storage backend.
- Updated dependencies [03d58fd]
- Updated dependencies [3091618]
- Updated dependencies [0d394ec]
- Updated dependencies [a204fd7]
- Updated dependencies [d6b29a4]
  - @opengeni/contracts@6.33.0
  - @opengeni/codex@6.33.0
  - @opengeni/xai-subscription@6.33.0

## 6.32.0

### Patch Changes

- Updated dependencies [afb7be7]
- Updated dependencies [afb7be7]
- Updated dependencies [afb7be7]
- Updated dependencies [afb7be7]
- Updated dependencies [afb7be7]
- Updated dependencies [afb7be7]
- Updated dependencies [afb7be7]
- Updated dependencies [afb7be7]
- Updated dependencies [afb7be7]
- Updated dependencies [afb7be7]
- Updated dependencies [afb7be7]
- Updated dependencies [afb7be7]
- Updated dependencies [afb7be7]
- Updated dependencies [afb7be7]
- Updated dependencies [01663b4]
  - @opengeni/contracts@6.32.0
  - @opengeni/codex@6.32.0
  - @opengeni/xai-subscription@6.32.0

## 6.31.1

### Patch Changes

- @opengeni/codex@6.31.1
- @opengeni/contracts@6.31.1
- @opengeni/xai-subscription@6.31.1

## 6.31.0

### Minor Changes

- 993bd7b: Sites hear about data changes live (behind `OPENGENI_SITES_LIVE_ENABLED`, off by default, plus the gateway's `SITE_LIVE` Durable Object binding). Site Data writes take a per-Site change number in the write transaction and, while a page follows changes, record a small outbox row; pages connect only once their code calls `onChange`, notices are coalesced per Site, and hidden pages let the connection go; the gateway pushes `{collections, seq}` hints (never records) over a WebSocket held by a per-Site Durable Object, and Site code follows them with `site.data.onChange` / `collection.onChange`. The console's Site view uses the same connection for new versions, backs off its fallback checks while nothing changes, and makes none while hidden.

  Site Data inserts accept an `idempotencyKey` (a retry returns the original record), and filters accept `$now` (server time, optionally offset) for lease expiry. Site speed is measured: per-operation API histograms with `Server-Timing`, Site SQL round trips, and sampled page timings (app load, first data, bridge calls) batched through the gateway. The sites Skill asks agents to review who sees what before publishing or sharing.

### Patch Changes

- Updated dependencies [c2fe398]
- Updated dependencies [9ecc26c]
- Updated dependencies [047b487]
- Updated dependencies [cafa73f]
- Updated dependencies [890c910]
- Updated dependencies [1f5ea5b]
- Updated dependencies [993bd7b]
- Updated dependencies [443b97b]
- Updated dependencies [46d677b]
- Updated dependencies [8e1f06d]
  - @opengeni/contracts@6.31.0
  - @opengeni/codex@6.31.0
  - @opengeni/xai-subscription@6.31.0

## 6.30.1

### Patch Changes

- @opengeni/codex@6.30.1
- @opengeni/contracts@6.30.1
- @opengeni/xai-subscription@6.30.1

## 6.30.0

### Patch Changes

- Updated dependencies [133db2c]
- Updated dependencies [df0c5ac]
  - @opengeni/contracts@6.30.0
  - @opengeni/codex@6.30.0
  - @opengeni/xai-subscription@6.30.0

## 6.29.2

### Patch Changes

- @opengeni/codex@6.29.2
- @opengeni/contracts@6.29.2
- @opengeni/xai-subscription@6.29.2

## 6.29.1

### Patch Changes

- a641523: Fleet pressure counts only boxes on managed providers. Self-hosted (Connected Machine) boxes cost the deployment nothing and are exempt from the unpaid fleet limits, so they no longer keep pressure engaged. Migration 1492 adds the `opengeni_private.sandbox_fleet_warm_boxes_v1()` count withheld; until a later release grants it, pressure keeps reading every lease. Without subscription plans the reaper no longer reads or reports pressure (`OpenGeniSandboxFleetPressureEngaged`, `opengeni_sandbox_fleet_warm_boxes`), since `none` is not unpaid there; admission still applies pressure to any organization it finds unpaid.
- 4884618: New self-serve organizations (first and additional) start held when the owner's mail domain, or its MX host, is a temporary-inbox service (rule `disposable-mail-v1`; the API checks the MX at setup with a bounded, cached lookup that fails open, and records only the flag), and when 3 or more owners of one company domain set up within 24 hours and none of their organizations ever used the product (`email-slow-domain-v1`). Both legs enforce by default and have their own mode in the signup settings (migration 1493). New settings: `OPENGENI_SIGNUP_DISPOSABLE_MAIL_DOMAINS` (more providers) and `OPENGENI_SIGNUP_MAIL_MX_LOOKUP_TIMEOUT_MS` (1500; 0 turns the lookup off).
- Updated dependencies [5b05b73]
- Updated dependencies [b23ec3f]
- Updated dependencies [825e714]
  - @opengeni/contracts@6.29.1
  - @opengeni/codex@6.29.1
  - @opengeni/xai-subscription@6.29.1

## 6.29.0

### Minor Changes

- c5a628c: Decision models can run on Azure AI Foundry (for example Microsoft-Decision-1.1). `OPENGENI_DECISION_MODEL_ENDPOINT` (and `OPENGENI_PUBLIC_DECISION_MODEL_ENDPOINT`) sets the exact URL an `openai` or `openrouter` decision model posts to, `OPENGENI_DECISION_MODEL_AUTH=deployment_identity` now works for `openrouter` as well as `openai`, and an `openrouter` decision model at the operator's own endpoint can be declared EU in `OPENGENI_SIDE_FEATURE_RESIDENCY_JSON` under `decision_model.openrouter` (OpenRouter's own host keeps its global rule). `OPENGENI_TOOL_SEARCH_LOAD_THRESHOLD` sets the probability above which tool search loads a judged tool; unset keeps 0.5. `selectFromJudgments` takes an optional threshold, `createToolSelector` an optional `loadThreshold`, and `BuildAgentOptions` an optional `toolSearchLoadThreshold`.
- 6581a0f: GPT-6.2 Astra (`gpt-6.2-astra`) and GPT-6.2 Sol (`gpt-6.2-sol`) replace GPT-6 Astra as Opengeni's default models. The built-in OpenAI defaults are now `OPENGENI_OPENAI_MODEL=gpt-6.2-astra` and `OPENGENI_OPENAI_ALLOWED_MODELS=gpt-6.2-astra,gpt-6.2-sol,gpt-6-sol,gpt-6-luna`, and the built-in Codex subscription models are GPT-6.2 Astra, GPT-6.2 Sol, GPT-6 Sol and GPT-6 Luna. Both new models offer Fast and, where OpenAI serves it, Ultrafast, and get compact labels ("6.2 Astra", "6.2 Sol").

  Their OpenAI list prices per million tokens: GPT-6.2 Astra $8 input, $0.40 cached input, $10 cache write and $40 output; GPT-6.2 Sol $2, $0.10, $2.50 and $10. Above 272K input tokens the whole request pays twice the input and cache rates and 1.5 times the output rate. Ultrafast is priced at OpenAI's launch rate of 3 times Standard, which OpenAI raises to 6 times on 1 March 2027.

  GPT-6 Astra is no longer offered by default. Deployments that list it explicitly keep it, and it keeps its price, so Azure deployments of it, accepted turns and recorded usage stay priced. Chats on it keep their history and ask for another model on the next message; database-mode catalogs retire it with `retired: true` as before. GPT-6.1 Sol is unchanged.

### Patch Changes

- 60f6dea: Plan-less organizations on a deployment without subscription plans are no longer bounded like Free, and turns parked at an organization's running-box limit no longer count as sandbox recoveries.

  - **`none` without subscription plans:** with `OPENGENI_SUBSCRIPTION_PLANS_ENABLED` off, no organization ever gets a plan row, so `none` is every organization's ordinary tier. It is no longer unpaid: the default plan limits leave it unbounded (`DEFAULT_SANDBOX_PLAN_LIMITS_WITHOUT_SUBSCRIPTION_PLANS`), and none of the free compute bounds, unpaid fleet limits or unpaid Modal ceilings apply to it. With subscription plans on, `none` is still a self-serve organization waiting for Free enrollment and stays bounded like Free. Promotion decisions (`restricted`, linked restriction, suspension) apply either way. Operators can still bound `none` in `OPENGENI_SANDBOX_PLAN_LIMITS_JSON`. New `sandboxPlanTierUnpaid`; `parseSandboxPlanLimitsJson` takes `{ subscriptionPlansEnabled }`, `settingsForSandboxPlanTier` reads `subscriptionPlansEnabled` from its settings, and `acquireLease` accepts `subscriptionPlansEnabled` (omitted means on).
  - **Recovery cause `organization_limit`:** a turn parked because its organization already runs as many boxes as its plan allows counts in `opengeni_turn_recoveries_total` as `cause="organization_limit"` instead of `sandbox`, and `OpenGeniTurnRecoveryRatioHigh` excludes it like `route_change`.

- 7b590d3: New self-serve organizations (first and additional) start held when they arrive as a farm (rule `email-cluster-v1`, migration 1489), with a mode per leg in the signup network velocity settings:

  - Burst (`burstMode`, enforce): four setups within ten seconds through the same shared relay, or with the same mail domain group and the same signup network. Bursts that share only a network, or only a company or academic domain (a workshop, classroom or office onboarding), and bursts of unrelated domains are only observed.
  - Denied domain (`deniedDomainMode`, enforce): two denied organizations in the last 30 days on the same company or personal-relay domain; an academic domain is only observed.
  - Domain (`emailDomainMode`, observe): three owners with one company or personal-relay domain within an hour.

  Per-person subdomains of addy.io, anonaddy, 33mail and dynamic DNS hosts (DuckDNS, No-IP, Dynu, FreeDDNS and similar) group on the full subdomain; a burst through one such provider counts like one shared relay, and one denied organization on such a name holds the next.

  Only a keyed hash of the domain is stored. Public providers and shared relays (Apple private relay, DuckDuckGo, Firefox Relay, SimpleLogin) never group on the domain or denied legs, academic domains never group on the domain leg, and reserved test domains never count.

  An unpaid organization in its first day in which no turn was ever started gets 15 box-minutes (`youngTurnlessBoxSeconds` in `OPENGENI_SANDBOX_FLEET_LIMITS_JSON`). Past it, the reaper drains a box no turn holds once nothing on it was active for `youngTurnlessIdleMs` (5 minutes; `compute_turnless`). Running commands and Browser/ComputerSessions are never cut off. A box that is not running does not start again without a turn (`young_turnless`), and starting a chat always works and lifts the bound.

- Updated dependencies [6581a0f]
- Updated dependencies [ea75565]
  - @opengeni/codex@6.29.0
  - @opengeni/xai-subscription@6.29.0
  - @opengeni/contracts@6.29.0

## 6.28.0

### Patch Changes

- e09a38b: Unpaid sandboxes are now bounded across the whole fleet, not only per organization and person, so many new accounts cannot add up to a large fleet. All unpaid organizations together share a running-box cap (default 40) and a daily box-time budget (default 300 box-hours per UTC day); an unpaid organization in its first 24 hours runs one box and gets 6 box-hours; and when more than 50 boxes of every plan are warm, unpaid boxes are capped at 15 until the warm count stays below 40 for 15 minutes. A refused start says the shared free capacity is busy (`sandbox_capacity_unpaid_busy`); an agent turn fails with that message instead of retrying, and a turn already on a running box keeps working. Unpaid admissions fail closed when the fleet cannot be read. Paid, Enterprise, host-provisioned and credit-buying organizations are never counted or limited.

  Values are runtime settings in `OPENGENI_SANDBOX_FLEET_LIMITS_JSON`, separate from the plan limits; unknown fields are ignored, so it can be set during a rolling deploy. The reaper records the fleet's state as metrics, with a page while the daily budget is spent. The running caps (including the pressure cap) and the daily budget read a new database function (migration 1486) that a later release grants; until then the young-organization limits apply, and pressure only with a cap of 0.

- Updated dependencies [d5cadac]
- Updated dependencies [515bc72]
  - @opengeni/contracts@6.28.0
  - @opengeni/codex@6.28.0
  - @opengeni/xai-subscription@6.28.0

## 6.27.1

### Patch Changes

- Updated dependencies [02804ec]
  - @opengeni/contracts@6.27.1
  - @opengeni/codex@6.27.1
  - @opengeni/xai-subscription@6.27.1

## 6.27.0

### Patch Changes

- 8f1f5e2: Free compute is bounded for every kind of sandbox use, not only viewers. A held or denied Free or plan-less organization that has not bought credit or paid for a plan gets no sandbox at all: terminals, commands, background processes, browser and desktop sessions, viewers and new boxes for agent turns are refused, a turn that needs a box fails with a clear message instead of waiting forever, an already running box stays usable only while a turn holds it, and the reaper drains boxes no turn holds. A person who owns or administers such an organization carries the restriction into their other unpaid organizations.

  Free, young Free and plan-less organizations share one running-box budget of 2 across every holder kind, plus 2 running boxes and 12 box-hours per UTC day per organization and per person across their organizations. Past the daily budget no box starts and the reaper drains boxes no turn holds, while an in-flight turn finishes. Boxes that nothing uses drain after the viewer idle window, whatever holds them. All values are plan-limit settings (`OPENGENI_SANDBOX_PLAN_LIMITS_JSON`).

  Every new Modal box carries hard CPU and memory ceilings (2 cores / 4096 MiB for unpaid organizations, 16 cores / 32768 MiB for paid, Enterprise, host-provisioned and credit-buying organizations), and a create without them is refused. Unpaid boxes can be limited to an outbound CIDR/domain allowlist; Modal has no per-port egress rule, so SMTP cannot be blocked by port alone.

  A denied Free organization with no paid history is suspended from sandboxes, Site publishing, invitations, uploads and API keys until the decision is reversed or it buys credit; sign-in keeps working. Creating an additional organization now goes through the signup network checks and rate limit, and inherits its owner's review hold.

  An unpaid organization that bought credit is treated as paying: no per-person, daily or all-holder idle bounds. Paid, Enterprise and host-provisioned organizations are unaffected.

  Rollout: set the new plan-limit fields in `OPENGENI_SANDBOX_PLAN_LIMITS_JSON` only after this release runs everywhere, because older pods reject unknown fields. Defaults for `free`, `new` and `none`: `runningBoxesPerOrganization` 2, `runningBoxesPerPerson` 2, `boxSecondsPerOrganizationPerDay` 43200, `boxSecondsPerPersonPerDay` 43200, `idleDrainAllHolders` true; `restricted` is 0 for every count.

- Updated dependencies [5d63995]
- Updated dependencies [5d63995]
- Updated dependencies [5d63995]
- Updated dependencies [5d63995]
- Updated dependencies [5d63995]
  - @opengeni/contracts@6.27.0
  - @opengeni/codex@6.27.0
  - @opengeni/xai-subscription@6.27.0

## 6.26.0

### Patch Changes

- Updated dependencies [6d7ea1e]
- Updated dependencies [8fae328]
- Updated dependencies [e1199c0]
  - @opengeni/contracts@6.26.0
  - @opengeni/xai-subscription@6.26.0
  - @opengeni/codex@6.26.0

## 6.25.0

### Patch Changes

- 43435d5: Agent turns with long histories use less worker CPU per model request. The history prefix check compares canonical items instead of hashing the whole history, model context snapshots reuse unchanged content from the previous request, request copies avoid `structuredClone` for plain data, model provider and pricing settings are parsed once per value, and the row-level security scope statement is built once per shape. Outputs, stored snapshots and history rejections are unchanged.
- bfd2970: Boxes kept warm only by open session pages are now also bounded after admission. A box a turn, process or readiness hold kept warm becomes viewer-only when that holder leaves, and a viewer-only hold had no end. The sandbox reaper now drains a warm box whose every holder is a viewer and whose sessions have no open work after 30 minutes without use (`OPENGENI_SANDBOX_VIEWER_IDLE_DRAIN_MS`, `0` disables): the server measures use from viewer attaches and turns, and the web client extends it by reporting on each attach and heartbeat how long ago the person last used the page (`lastInteractionAgeMs`), so an active person with an open tab keeps their box. Only a person's own signed-in session can report interaction; the API ignores it from API keys (including personal ones) and delegated or service callers, so their viewers are bounded by server-observed activity. For one more idle window after an idle drain, a re-attach without newer interaction or session activity is refused, so an unattended page cannot keep a box warm; the person's next interaction re-attaches and the box resumes from its saved workspace. The reaper also drains the least recently active viewer-only boxes over `OPENGENI_SANDBOX_MAX_VIEWER_ONLY_BOXES_PER_WORKSPACE` or the plan tier's `viewerOnlyBoxesPerOrganization`, taking only boxes nobody used for five minutes. Drains are logged with their reason and counted in `opengeni_sandbox_viewer_only_drains_total{reason}`.

  Organizations a host provisioned (the organization's own external source is set and is not a signup one; a workspace's external source never counts, since members can set it) resolve to a new `embedded` plan tier, unbounded by default and configurable in `OPENGENI_SANDBOX_PLAN_LIMITS_JSON`. `embedded` and `enterprise` organizations are also outside the per-workspace viewer-only limit and the reaper's drains; operators put other organizations that must not be bounded on `enterprise`. The `restricted` tier now applies only while promotion enforcement is on. A new `new` tier covers Free self-serve organizations in their first three days (`organizationsYoungerThanMs` in the tier; 1 viewer-only box per organization and per member, 3 running boxes), and tiers apply whatever credential the caller uses. Joining a box that a live process or Browser/ComputerSession keeps warm no longer counts as one more viewer-only box, and a 429 for a computer limit gets its own message in the web client instead of the viewer-limit one. Viewer attach refusals (429) now carry a machine-readable `details.viewerRefusal` (`viewer_idle`, `computer_limit`, `warm_allowance`), which the web client uses instead of the message.

- Updated dependencies [e126cb5]
- Updated dependencies [61abc98]
- Updated dependencies [81570f9]
- Updated dependencies [f99f940]
- Updated dependencies [f99f940]
- Updated dependencies [bfd2970]
  - @opengeni/contracts@6.25.0
  - @opengeni/codex@6.25.0
  - @opengeni/xai-subscription@6.25.0

## 6.24.1

### Patch Changes

- f041392: A viewer can no longer keep unlimited sandboxes running with no task. Opening a desktop, terminal or file editor starts a sandbox, and a heartbeating viewer kept it warm indefinitely; under `usage_only` warm billing that compute was free, so scripted accounts could hold hundreds of boxes. A workspace now keeps at most `OPENGENI_SANDBOX_MAX_VIEWER_ONLY_BOXES_PER_WORKSPACE` boxes (default 3, `0` = unbounded) warm with only viewers attached; a viewer that would add one more gets HTTP 429, which the web client already shows as the viewer cap. Joining a box a task or another viewer already holds is unaffected. When the monthly warm allowance (`OPENGENI_SANDBOX_MAX_WARM_SECONDS_PER_WORKSPACE`) is exhausted, viewers on boxes with no running task are now detached on their next heartbeat so those boxes drain, instead of staying warm until the viewer closes; boxes a task holds keep running.

  Organizations now also get sandbox limits by subscription plan, counted across every workspace and member (`OPENGENI_SANDBOX_PLAN_LIMITS_JSON`). Defaults: Free 2 viewer-only boxes per organization and 1 per person, Pro 10/3, Max 30/5, Enterprise unbounded; a Free organization whose promotion decision is `held` or `denied` keeps none. Each plan also caps running boxes, including those agent turns hold (Free 3, Pro 20, Max 50): a turn that needs a new box beyond it waits for a slot, retrying every minute without holding a worker, instead of starting one. The organization-wide counts use a new database function (migration 1475) whose runtime grant follows in a later release; until then only the zero limits and the per-workspace viewer limit apply.

- Updated dependencies [5fd2c21]
  - @opengeni/contracts@6.24.1
  - @opengeni/codex@6.24.1
  - @opengeni/xai-subscription@6.24.1

## 6.24.0

### Patch Changes

- 477f1db: Agent turns spend less time before each model request. The checks run before every model request (task usage limit, funding, workspace allowance and monthly limits) now read in parallel and still report the same refusal as before. Packaged Skills and interaction tool schemas are prepared once per process instead of on every turn.

  New latency metrics: `opengeni_model_response_to_next_dispatch_seconds` (the gap from one model response to the next request, by phase) and the parts of response metering (`response_usage_lease`, `_billing`, `_cache`, `_checkpoint` on `opengeni_model_step_phase_duration_seconds`). A small sample of agent turns also exports its database statement spans when OTLP tracing is configured.

  Prebuilt Sandbox Environment images on Modal are rebuilt again after a build stops for more than 20 minutes or fails with a retryable error, and the image snapshot has its own timeout (`OPENGENI_RIG_PROVIDER_IMAGE_SNAPSHOT_TIMEOUT_MS`, default 5 minutes) instead of the 60-second workspace snapshot timeout.

- Updated dependencies [24104b1]
- Updated dependencies [c0248a5]
  - @opengeni/codex@6.24.0
  - @opengeni/contracts@6.24.0
  - @opengeni/xai-subscription@6.24.0

## 6.23.0

### Patch Changes

- Updated dependencies [c0089e1]
- Updated dependencies [9dd96b0]
- Updated dependencies [adc2409]
- Updated dependencies [f6a7c28]
  - @opengeni/contracts@6.23.0
  - @opengeni/codex@6.23.0
  - @opengeni/xai-subscription@6.23.0

## 6.22.0

### Patch Changes

- Updated dependencies [d50092b]
  - @opengeni/contracts@6.22.0
  - @opengeni/codex@6.22.0
  - @opengeni/xai-subscription@6.22.0

## 6.21.0

### Minor Changes

- 7d0d52b: Dynamics 365 Finance and Operations now works in every Microsoft Dynamics connection without a flag. Its tools run on the environment's OData data entities with the person's own sign-in, so customers no longer add Opengeni to **Allowed MCP clients** and calls don't use Copilot Credits. Agents list and describe data entities, query one company or all of them (with counts), and create, update and delete records; changes ask first. `OPENGENI_MICROSOFT_DYNAMICS_FINANCE_OPERATIONS_ENABLED` is removed and ignored if still set.

  Existing Finance and Operations connections switch from the ERP MCP server's tools to the `fno_*` tools, so tool permissions saved under the old tool names no longer apply; set them again on the new tools. Tenants that consented before the app requested **Access Dynamics AX data** (`Odata.FullAccess`) need an administrator to consent again.

- 6acbb24: Ultrafast turns on a Codex subscription no longer ask for a reasoning summary, so the answer starts sooner.

  - On Codex the answer waits until the summary is written. On GPT-6.1 Sol at Ultrafast and medium effort, the first answer token came a median 1.3 s (WebSocket) to 2.4 s (HTTP) sooner without it.
  - These turns show no thinking row. Every other speed and route sends exactly what it sent before: `detailed` on Codex, `auto` on direct OpenAI and Azure.
  - `OPENGENI_REASONING_SUMMARY_JSON` sets the summary per route (`codex`, `openai`, `azure`) and speed (`standard`, `priority`, `fast`, `ultrafast`) to `auto`, `detailed` or `none`, for example `{"codex":{"fast":"none"}}`. Cells you leave out keep their defaults; an unknown route, speed or value fails startup.

### Patch Changes

- Updated dependencies [7d0d52b]
- Updated dependencies [ef4c334]
- Updated dependencies [ce864c0]
- Updated dependencies [6ac2cd4]
  - @opengeni/contracts@6.21.0
  - @opengeni/codex@6.21.0
  - @opengeni/xai-subscription@6.21.0

## 6.20.1

### Patch Changes

- @opengeni/codex@6.20.1
- @opengeni/contracts@6.20.1
- @opengeni/xai-subscription@6.20.1

## 6.20.0

### Minor Changes

- 0e273b0: Opengeni Console can run as its own platform on a `console.*` or `*.console.*` host (console.opengeni.ai, staging.console.opengeni.ai). There, every page stays in Console: Console's own sign-in, Members, Usage and billing and the organization name inside Console, an account menu with Sign out, and no links into the app. Verification emails, invitation links, Google sign-in returns and Stripe returns open on the allowed host the request came from (`OPENGENI_BETTER_AUTH_ALLOWED_HOSTS`).

  New optional `OPENGENI_BETTER_AUTH_COOKIE_PREFIX` renames the auth cookies (for example to keep staging apart from production on a shared parent domain). Unset keeps the current cookie names, so existing sessions stay signed in.

  Console usage by model now reports calls and input, output and cached tokens from the credit ledger instead of zeros. GitHub sign-in is hidden on the Console host.

- e37485b: An organization's Anthropic API connection can hold several API keys, for example one per Anthropic organization whose credits it uses. The connection's own key stays the first, so an organization with one key works exactly as before, and model ids stay `organization-anthropic/…`. Admins add, rename and remove keys under Models on the Anthropic API page; each new key is checked with Anthropic's free model listing first, stored encrypted and never shown again.

  Each chat keeps one key, so its prompt cache stays warm, and moves to another key only when Anthropic refuses its key for lack of credits. A refused key is marked **Out of credits** and left out until an admin chooses **Serve again**; when every key is out of credits, the request fails without being sent. Rate limits keep their usual handling. Claude subscription models never use these keys, and nothing buys credits or enables top-ups.

  New routes under `/v1/organizations/:organizationId/model-providers/anthropic/api-keys`; the SDK calls them with `listOrganizationAnthropicApiKeys`, `addOrganizationAnthropicApiKey`, `updateOrganizationAnthropicApiKey`, `removeOrganizationAnthropicApiKey` and `serveOrganizationAnthropicApiKeyAgain`.

### Patch Changes

- 52ef65b: An organization's several Anthropic API keys are no longer part of a model's definition. Before this, the first turn of a new chat on an organization Anthropic API model with several keys failed after five recoveries, and adding a key or a key running out of credits failed the turns already running.
- Updated dependencies [ae3972e]
- Updated dependencies [e37485b]
- Updated dependencies [6c10a4d]
- Updated dependencies [9c17a87]
  - @opengeni/contracts@6.20.0
  - @opengeni/codex@6.20.0
  - @opengeni/xai-subscription@6.20.0

## 6.19.0

### Patch Changes

- Updated dependencies [a85adef]
  - @opengeni/contracts@6.19.0
  - @opengeni/codex@6.19.0
  - @opengeni/xai-subscription@6.19.0

## 6.18.0

### Patch Changes

- 9188c1d: Claude accounts now show whether paid usage credits ("extra usage") are on. The usage read takes the account's usage-credits setting from the reset programs' `event_props.extra_usage_state` (`enabled`, `disabled`, `not_configured`) and keeps the `extra_usage` object when Claude sends it (whether the credits can pay right now, and the month's cap and spend in cents). Before, the usage-credits state came only from `extra_usage`, which reads that skip spend reporting always answer with `null`, so an account with usage credits switched on showed as having none. `ClaudeExtraUsage` gains `state`, and `claudeUsageCreditsState()` gives `on`, `off` or `unknown`: a missing or unrecognized report is unknown, never off. The pooled usage response gains `usageCredits` (Claude only), each pooled account's state. Account rows carry a "Usage credits on" chip, the account page says whether usage credits are on, off or not reported, and the pooled-limits card and the organization's Claude heading name or count the accounts that have them on. This is read and display only: Opengeni never turns usage credits on, buys credits or changes auto-reload.
- Updated dependencies [f313a0e]
- Updated dependencies [6813960]
- Updated dependencies [9188c1d]
- Updated dependencies [3105a8b]
- Updated dependencies [a16189c]
- Updated dependencies [89cf4ba]
  - @opengeni/contracts@6.18.0
  - @opengeni/codex@6.18.0
  - @opengeni/xai-subscription@6.18.0

## 6.17.0

### Minor Changes

- 668c5ed: Add a Microsoft Dynamics connection. Dynamics 365 Sales and other Dataverse environments sign in with Microsoft Entra ID through a deployment-registered app (`OPENGENI_MICROSOFT_DYNAMICS_CLIENT_ID` / `_CLIENT_SECRET`) and get generic Dataverse tools over the environment's Web API: list and describe tables, OData and FetchXML queries, and create, update and delete records (changes ask first by default). Finance and Operations uses Microsoft's ERP MCP server behind `OPENGENI_MICROSOFT_DYNAMICS_FINANCE_OPERATIONS_ENABLED`.

### Patch Changes

- 8073ab6: Owners and admins can be asked to confirm admin changes with a passkey. With `OPENGENI_ADMIN_PASSKEY_STEP_UP=required`, changes to members, invitations, billing, API keys, shared integrations and settings from a browser need a session confirmed with a passkey: signed in with one, or confirmed once in that session. Creating a personal API key needs it too for an owner or admin. Otherwise the API refuses with `ADMIN_PASSKEY_STEP_UP_REQUIRED` and the console asks for the passkey, then sends the change again; the session stays confirmed until it ends. The phone app, and agents and personal API keys acting for a person, are not asked. Migration 1365 adds `auth_sessions.mfa_verified_at`.
- 241ce71: Teams workspace routing, behind `OPENGENI_TEAMS_WORKSPACE_ROUTING_ENABLED` (off by default). When it's on, a linked person's 1:1 chat can start work in any workspace of the connecting organization they can start chats in, as in Slack:

  - `switch` shows a card with their workspaces and agents. A message sent before they choose waits on the card.
  - `in <Workspace>: …` sends one message elsewhere.
  - `Name: …` or `+name` asks one of the organization's shared agents.
  - Agent replies carry an "**Agent** · Workspace" header, and the first reply after a choice says where the chat is saved.

  Organization membership, the person's authority in the target workspace and the organization's reach are read live at enqueue, admission and delivery. A choice that no longer works is refused, never served from another workspace.

  With routing on:

  - Linking is open to any active full member of the organization, still bound to the Teams user's Microsoft identity. The link card opens `/teams/connect`.
  - Organization admins limit which workspaces Teams can reach with the same **Available in Opengeni** control as Slack, through `GET`/`PUT /v1/workspaces/:workspaceId/integrations/teams/reach` (`TeamsBot.getReach` and `setReach` in the SDK).
  - `TeamsBotStatus.workspaceRouting` says whether routing is on.

  Group chats and channels are unchanged.

  Database: migration 1373 adds where an organization lets its Teams connection start work (`teams_bot_installations.reach_*`: every workspace by default, or selected ones, plus Personal workspaces), the agent a 1:1 route runs as (`teams_bot_routes.agent_id`), each linked person's chosen workspace and agent (`teams_bot_chat_choices`) and the switch cards they were shown (`teams_bot_route_prompts`, `teams_bot_route_prompt_options`). Every new target column has a same-account CHECK and composite foreign keys, and the new tables use workspace row-level security. Migration 1374 indexes `teams_bot_routes.agent_id` concurrently. `enqueueTeamsMessage` accepts an agent and a caller-supplied live authority check for a 1:1 route's workspace and agent, and refuses a route that names an agent without one. Disconnecting Teams removes waiting switch cards. Both migrations are rolling: the previous release ignores the new columns and tables.

- Updated dependencies [8073ab6]
- Updated dependencies [43aa19d]
- Updated dependencies [b1b69fc]
- Updated dependencies [deccb54]
- Updated dependencies [668c5ed]
- Updated dependencies [e3cb3c1]
  - @opengeni/contracts@6.17.0
  - @opengeni/codex@6.17.0
  - @opengeni/xai-subscription@6.17.0

## 6.16.0

### Patch Changes

- Updated dependencies [fb19875]
- Updated dependencies [54dc5da]
- Updated dependencies [01feadc]
  - @opengeni/contracts@6.16.0
  - @opengeni/xai-subscription@6.16.0
  - @opengeni/codex@6.16.0

## 6.15.0

### Minor Changes

- 60d067d: Claude subscription usage now matches what Claude reports today. The usage refresh reads the account's limit reset grants (presenting Claude Code's CLI surface, which Claude requires for them) and, while at a limit, the at-limit reset program. `ClaudeSubscriptionUsage` gains optional `limitResets`, `wallReset`, `limits`, `extraUsage`, `surfaceWindows` and `serviceState`, and the SDK exports their types. The account page lists each grant with what it clears, resets left, expiry and whether it can be used now. `@opengeni/db` adds the adapter-level claim and claim-then-refresh helpers (idempotent request ids); Opengeni never claims a grant on its own.

  The weekly limit model responses call `seven_day_overage_included` is treated as the weekly Fable limit: it limits Fable models only and shows as "Fable week". Responses served in the slow tier or grace zone mark a connection constrained (`SubscriptionQuota.constrainedUntil`): it still serves, but placement prefers accounts with plain capacity, and busy slow-tier slots are a short rate limit rather than the weekly limit.

- 3bab763: `ConnectPanel` now keeps the organization approval help up when a sign-in comes back cancelled or denied with an administrator approval link stored on the attempt, for example after someone leaves Microsoft's "Need admin approval" page with Cancel or "Return to the application without granting consent". It used to treat the cancel as finished and quietly go back to the service list. The help offers the message for IT, the approval link, "Try signing in again" (a fresh setup for the same service unless the host passes `onRetry`) and "Back to connections". A plain cancel that stores no approval link still closes quietly.

  `ConnectPanel`, `ConnectChooser`, `ConnectAccounts` and `ConnectionDiscovery` accept `finishInPopup`. Set it when your `onAuthorize` opens the provider's sign-in in a popup: the popup then ends on a small page that closes itself instead of loading your return URL, a second copy of your app, inside it. The closing page now says "Go back to where you started to continue" rather than naming the chat.

  Once a service connects, older unfinished setups by the same person for the same service, owner and destination no longer appear in the pending list (`GET /v1/workspaces/:workspaceId/connect/attempts`), so a host's "continue setup" entry for that service goes away. Custom connections (MCP servers, OpenAPI and GraphQL sources) share one provider ID across different services and are never hidden this way.

  The page a sign-in popup ends on and the page an administrator sees after the Microsoft approval link can now use the deployment's language: set `OPENGENI_CONNECT_RESULT_PAGE_TEXT_JSON` (fields `lang`, `signInFinishedTitle`, `signInFinishedBody`, `adminApprovedTitle`, `adminApprovedBody`, `adminNotApprovedTitle`, `adminNotApprovedBody`, `closeWindow`). Any field left out stays in English. `@opengeni/config` exports `parseConnectResultPageTextJson` and `ConnectResultPageTextSchema`.

### Patch Changes

- b110015: The API now drains its HTTP connections on shutdown instead of resetting them. A client that reused a pooled keep-alive connection while the pod was stopping could get ECONNRESET for a request the server had completed. From SIGTERM the API stops listening, closes idle keep-alive connections, marks every later response `Connection: close`, ends live event streams and closes WebSockets with 1001 so their clients resume elsewhere, and lets in-flight requests finish before closing its database, NATS and Temporal clients. New setting `OPENGENI_API_SHUTDOWN_GRACE_MS` (default 30000) is the time the process has after SIGTERM; the Helm chart renders it as the API pod's termination grace less its preStop drain, and requests still running 10 seconds before it ends are closed.
- Updated dependencies [708848c]
- Updated dependencies [5525e63]
- Updated dependencies [60d067d]
- Updated dependencies [da60317]
- Updated dependencies [19ab8c3]
- Updated dependencies [cd033ae]
- Updated dependencies [f92ff08]
- Updated dependencies [060c983]
- Updated dependencies [dfeab20]
- Updated dependencies [9885d37]
- Updated dependencies [f22647a]
- Updated dependencies [850b4d5]
  - @opengeni/contracts@6.15.0
  - @opengeni/codex@6.15.0
  - @opengeni/xai-subscription@6.15.0

## 6.14.0

### Minor Changes

- 5628a56: The Microsoft Teams bot names itself with the configured Teams app name, `OPENGENI_TEAMS_APP_NAME` (default `Opengeni`, at most 30 characters), the same variable the app package generator uses for `name.short`. It appears in the welcome, help, the connect welcome and reminder, the not-available and not-turned-on notices and the AI notice on a new task; text about the Opengeni service and accounts is unchanged. The app package's full description and command descriptions also name the bot by that app name, keeping Opengeni for the service, accounts and workspace. The package generator also accepts a full app name, `OPENGENI_TEAMS_APP_FULL_NAME` (at most 100 characters), for `name.full`, which defaults to the short name. Existing deployments and packages are unchanged.

### Patch Changes

- 6ae0528: Managed sign-in now allows at most 100 password attempts per account per hour (20 from one address), down from up to 200. New passwords found in the Have I Been Pwned breach corpus are refused at sign-up, password reset, password change and invited-user account setup; only a five-character hash prefix leaves the API, the check is on outside local and test environments by default (`OPENGENI_MANAGED_AUTH_BREACHED_PASSWORD_CHECK` overrides it), and an unreachable lookup never blocks anyone. Better Auth log lines no longer carry request bodies, links, tokens or email addresses. Delegated access tokens (`ogd_`) that would stay valid for more than 24 hours are refused.
- e33947d: Claude Fable 5.2 (`claude-fable-5-2`) is a supported Claude model on Anthropic API keys and Claude subscriptions. It can be added from the Claude model list, runs with all five reasoning efforts (default high), a 1M-token context and 128K output, compacts automatically at 300K tokens like Opus 5.5, shows its progress updates between tool calls like Opus 5.5, keeps its signed thinking valid when the history is compacted, and is priced at $8 / $40 per million tokens ($0.20 cache reads, $10 five-minute cache writes).
- Updated dependencies [c976c87]
- Updated dependencies [6ae0528]
- Updated dependencies [3b853ca]
- Updated dependencies [dd11dad]
- Updated dependencies [91320a4]
- Updated dependencies [c472500]
  - @opengeni/contracts@6.14.0
  - @opengeni/codex@6.14.0
  - @opengeni/xai-subscription@6.14.0

## 6.13.0

### Patch Changes

- 67905a7: Workspace budgets and the per-person Personal workspace limit can now be set without extra configuration: `OPENGENI_USAGE_ALLOWANCES_ENABLED` defaults to `true`. It was a rollout gate whose precondition (every API and worker enforcing allowances) always holds now that a release only runs past the 0977 migration baseline, yet it stayed off unless an operator found and set it. `false` still refuses new budgets and limits; existing ones stay enforced and can be removed. Organization settings → Billing → Personal workspaces also shows a plain sentence when a limit can't be saved instead of the raw API error.
- Updated dependencies [1c7aa2a]
  - @opengeni/contracts@6.13.0
  - @opengeni/codex@6.13.0
  - @opengeni/xai-subscription@6.13.0

## 6.12.0

### Minor Changes

- 281af3a: Add `OPENGENI_CLAUDE_CODE_API_KEY_ENABLED` (default off): Connect provider offers a
  "Claude Code (API key)" row that opens the Anthropic API-key connection, introduced by a short
  explanation of the monthly API credits some Claude plans include and how to claim them and create
  the key. Display only; the Claude subscription connection is unchanged.
- f817cf5: Add `GET /v1/auth/display-identity` so a marketing site can show a signed-in visitor as signed in. It resolves the visitor like `GET /v1/auth/get-session` does on a freshly loaded app tab (the selected account in session-set modes) and returns only `{ "signedIn": false }` or `{ "signedIn": true, "name", "image" }` (no email, ids or session data), with `Cache-Control: private, no-store` and `Vary: Origin`. The new `OPENGENI_LANDING_ORIGINS` setting (comma-separated exact origins, empty by default) grants credentialed CORS for that one GET path only; it never widens `OPENGENI_CORS_ALLOW_ORIGIN_REGEX`, and every other path keeps its existing CORS behaviour.
- a64e6e4: Allow deployments to configure a separate model for stateless public decision calls without changing agent decisions. Unset public settings retain the shared model; partial overrides never borrow its credentials. Decision responses and usage receipts identify the answering model reported by the provider.
- 913e2b4: Allow deployment operators to permit exact private-network integration hosts, optionally restricted by port, without enabling private destinations globally. Apply the allowlist at DNS-pinned connection time across MCP and OAuth traffic.

### Patch Changes

- 64fd53f: An agent can now ask to attach a repository the workspace GitHub App offers to its own chat with the new first-party `github_repository_attach` tool. Every call waits for a person's approval through the ordinary tool approval card, in the app and in the Slack thread of a chat started from Slack. The card names the repository, the branch and the access, and says when a person removed the repository from the chat earlier. Where nobody can answer, such as a scheduled or unattended run, the call is refused.

  The API attaches only a call a person approved for exactly that repository and branch, from the same workspace GitHub App catalog and `github:use` permission as the repository picker, and never an archived or empty repository. The repository joins the chat's repositories as best effort (`optional`), ends any earlier removal record, and is one of the chat's repositories from the next turn. Asking for a repository the chat already has reports the branch it has, and a repository the App has since stopped offering no longer blocks attaching another. A new `session.resources.added` event records it.

  `@opengeni/core` adds `attachSessionRepositoryResource`, `@opengeni/db` adds `listPersonApprovedFirstPartyToolCalls`, and the timeline shows the call as "Attaching a code repository".

  An approval card for a first-party call whose review states its target facts now lists those facts, in the app and in Slack, as app action cards do; the call's raw arguments stay in Details. The Slack bot message card shows its channel and message this way too.

- 00dd24b: Choosing Ultrafast now works. The database accepted only Standard, Priority and Fast, so with Ultrafast selected every draft save, new chat and message failed with a server error. Migrations 1302-1310 widen the latency-mode checks on chats, turns and both kinds of drafts (added NOT VALID, then validated separately, so no table is locked for long), and scheduled runs into an Ultrafast chat are admitted. Compaction turns, goal continuations and scheduled runs keep a chat's Ultrafast setting instead of dropping to its default. The built-in provider offers Ultrafast only on the direct OpenAI API, where OpenAI serves it, not on Azure OpenAI or another base URL; turns already accepted there keep running. Agents can start Ultrafast workers with `session_create`.
- Updated dependencies [64fd53f]
- Updated dependencies [281af3a]
- Updated dependencies [e9222e0]
- Updated dependencies [8cc1ddd]
- Updated dependencies [3929153]
- Updated dependencies [2e1e9c6]
- Updated dependencies [2e749ad]
- Updated dependencies [fcdf7de]
- Updated dependencies [bee1e4c]
- Updated dependencies [c0b9f88]
- Updated dependencies [00dd24b]
  - @opengeni/contracts@6.12.0
  - @opengeni/codex@6.12.0
  - @opengeni/xai-subscription@6.12.0

## 6.11.0

### Minor Changes

- 8d1edfc: Self-hosted operators can let API-origin work (organization access keys, embedded products) use the organization's own connected subscriptions with `OPENGENI_API_CONNECTED_SUBSCRIPTIONS_ENABLED=true` (`apiConnectedSubscriptionsEnabled`, default `false`). It is deployment configuration on the API and worker processes, never a request or tenant setting. With it on, agent turns, goals, schedules, stateless model calls, transcription, realtime voice, titles, model lists and defaults no longer refuse or skip connected subscriptions for API work; paid-plan requirements still apply where credit billing is active. Off, API selections of a subscription still return `403 subscription_api_unavailable`, as before. The operator is responsible for its provider's terms.
- d8e2bbc: Add opt-in owner-authorized automatic credit top-up settings, card setup and SDK methods, with durable Stripe PaymentIntent recovery and tax-inclusive UTC monthly caps. Deployment activation is off by default.
- 3f64150: Your GitHub can use **All my repositories** (offered once `OPENGENI_GITHUB_PERSONAL_ALL_REPOSITORIES_ENABLED` is on, after every API and worker runs this release; `allRepositoriesAvailable` on the connection status), read only or read and write, instead of a chosen list: any repository the person can currently reach on GitHub works in chats, the git broker and the `github_personal__*` tools, checked live with GitHub (cached for a minute; renamed repositories are followed). A repository a person removed from a chat stays refused in that chat. The chosen list is kept, so switching back restores it; turning the mode off, or narrowing it, ends work accepted before, even if it is turned back on. Catalog items keep `selectedAccess` as the saved choice and add `effectiveAccess`, the access usable now. Repository search in the chooser and the session picker now asks GitHub, so it finds repositories beyond the first 100 (`query` on the personal repositories list; `allRepositoriesAccess` on the selection state and the replace request). New read tools work without a sandbox: `organizations_list`, `owner_repositories_list`, `workflow_runs_list`, `workflow_run_get` and `workflow_job_logs_get` (bounded, tail first, paged, read with HTTP ranges from the log storage). `organizations_list` comes from the person's repository access, which the connection's `repo` scope allows. One shared check, `checkPersonalGitHubRepositoryAccess` in `@opengeni/core`, decides repository access for every caller, including the `gh` gateway. GitHub REST bridge bodies and commit messages (issues, pull requests, comments, reviews, merges) keep their line breaks and tabs instead of being rejected as invalid.
- 6abf872: Integration Knowledge sync is fully removed. A migration deletes the leftover Knowledge source sync tasks with their runs, sync state and wakes, and any saved `knowledge_source` facets; Automations no longer show "Sync retired" and the integration facets panel no longer shows "Retired" sources. Native Google Drive and Atlassian source connections left from the old sync stay hidden and inert; the generic connection DELETE still revokes them. Schedules only run agent turns. The native Google Drive and Atlassian source OAuth, callbacks, lifecycle and source routes are gone; Google Drive, OneDrive and Atlassian keep working through their agent-tool connections.

  - Removed internal entry points: `@opengeni/documents/google-drive`, `@opengeni/documents/atlassian` and `@opengeni/contracts/google-drive-native-retirement`. `@opengeni/contracts/knowledge-source-sync-retirement` now exports only `KNOWLEDGE_SOURCE_SYNC_RETIRED_MESSAGE`, and `@opengeni/contracts/atlassian-native-retirement` only the historical tool names.
  - Removed internal `@opengeni/contracts` root exports: `KnowledgeSourceSyncScheduleControl`, `scheduledTaskKnowledgeSource`, `requireScheduledTaskKnowledgeSource` and `knowledgeSourceAgentConfig`.
  - The `OPENGENI_GOOGLE_DRIVE_CLIENT_ID`, `OPENGENI_GOOGLE_DRIVE_CLIENT_SECRET`, `OPENGENI_GOOGLE_DRIVE_SYNC_*`, `OPENGENI_GOOGLE_DRIVE_PROVIDER_*`, `OPENGENI_ATLASSIAN_CLIENT_ID` and `OPENGENI_ATLASSIAN_CLIENT_SECRET` settings are no longer read.
  - Public SDK surface is unchanged until the next major: `browseAtlassianSources`, `saveAtlassianSources`, `setAtlassianLifecycle`, `transitionGoogleDriveLifecycle`, `browseGoogleDriveFacetSource`, `saveGoogleDriveFacetSource`, `disconnectGoogleDriveConnection`, `CreateKnowledgeSourceSyncScheduledTaskRequest`, `agentConfig.knowledgeSource` and `KnowledgeSourceSyncRunSummary` are deprecated. Their routes answer 410, except `disconnectGoogleDriveConnection`, which now revokes through the generic connection DELETE.

### Patch Changes

- f12070a: A turn that waits a long time for subscription capacity is no longer silent, and switching the chat's model or pausing it now releases the waiting turn.

  A wait is long when its reset is at least 15 minutes away, unknown, or needs a person. When one starts, a worker's parent gets a `child_waiting_capacity` notice right away: it now carries `resetsAt`, names the provider correctly, says how to continue sooner (switch the worker's model with `session_set_model`), wakes the parent instead of waiting for its next turn, and the worker delivers it as soon as the wait is armed. A top-level chat's person gets an inbox notification with the reset time, withdrawn when the wait ends. Short waits stay quiet. `OPENGENI_CHILD_LIFECYCLE_NOTICES_ENABLED` now defaults to on; every image since August 2026 understands these notices.

  Switching a chat's model moves a turn that is waiting for capacity onto the new model in the same commit, and the turn continues there now (the `session_set_model` receipt reports `capacityWaitingTurnContinuesNow`). Pausing a chat stops its capacity-waiting turn: the wait is removed and the turn waits for Resume, or for a model switch, like a paused running turn. A workspace pause still keeps the wait for Resume.

- a505ce8: OpenAI-compatible endpoint models can now reason at the levels they support. When a model is connected, Opengeni reads its levels and default from the endpoint's own `/models` listing (`supported_reasoning_efforts`, with the default in `default_reasoning_effort` or `reasoning_effort`), and an organization administrator can set or re-read them from each model's **Reasoning levels** button. The model picker then offers exactly those levels, and each request sends the chosen one as `reasoning_effort` (a level the model doesn't declare is sent as the nearest declared one below it); a model without levels gets no reasoning parameter, where before compatible requests carried whatever level the turn had, without any way to choose it. The reasoning text and cached input tokens these endpoints return are read back as on other Chat Completions routes. Organization endpoint models carry `reasoning` (`OrganizationCompatibleEndpointModel`); connecting an endpoint or adding a model accepts an optional `reasoning`; a new `PUT …/endpoints/:connectionId/models/:customModelId/reasoning` route and the SDK's `setOrganizationCompatibleEndpointModelReasoning` change them; and a workspace compatible connection's `directModelProvider` accepts an optional `reasoning`.
- 9b96f0e: Fresh compute sandboxes can now start with a Sandbox Environment's setup already done. Verification captures the set-up sandbox as a compute template, proves it with a separate cold boot, and new sandboxes start from it. Previously, every fresh compute sandbox ran the whole setup script again. Only environments with a setup script get a template. A template is tied to the compute image name and the deployment revision, so each release builds a new one. On compute, a version with setup that has no template, a failed or stopped build from an earlier release, and a build abandoned mid-way each ask once for a background build; a failed build of the current content waits for the next release. A build deletes only a template it created and no other build now owns. A capture is requested once and, if its answer is lost, found by name. A turn looks up the compute team once with a short timeout and remembers a failure briefly; a build never reuses a turn's failed lookup. A template deleted after it was chosen falls back to the plain image and the ordinary setup.
- 8a8864c: `gh` in a managed sandbox acts as the person on repositories mounted through Your GitHub, as on their own computer: `gh repo`, `gh pr`, `gh run`, `gh workflow`, `gh issue`, `gh release` and `gh api` all work. A new personal GitHub gateway on the API (`/v1/github/personal/gateway/{api,uploads,git}/...`) adds the person's token per request after checking the session's short-lived broker pass, the connection, the repository allowlist and repositories removed from the chat; the token never enters the sandbox. The sandbox `gh` wrapper runs `gh` against the gateway through a per-command local proxy, and `gh repo clone` clones through it. Each request maps to the existing GitHub action policy, so one Allow/Ask/Block setting covers the `github_personal__*` tools and `gh`: reads pass, ordinary writes follow the policy, and destructive or unrecognised requests always ask. A request waiting for approval fails with a clear message and the normal approval card, and the exact same request runs once when sent again after approval. Git pushes as the person that delete a ref or force-push now ask. Sessions without a repository mounted as the person, Opengeni app repositories and Connected Machines are unchanged. The agent prompt tells the agent that `gh` acts as the person there.
- aa5b122: A local-mode deployment that turns on the shared access key (`OPENGENI_AUTH_REQUIRED=true` with `OPENGENI_ACCESS_KEY`) no longer signs or accepts first-party delegated bearers with the built-in local delegation secret. It uses `OPENGENI_DELEGATION_SECRET` when set and otherwise derives the secret from the access key, as configured mode already does. The built-in secret remains only for local deployments without the access-key perimeter.
- 5853742: The unauthenticated local access mode no longer answers with wildcard CORS when `OPENGENI_ENVIRONMENT` is something other than `local` (for example the Helm single-node profile). In local access mode, in any environment, only the `OPENGENI_WEB_BASE_URL` and `OPENGENI_PUBLIC_BASE_URL` origins and the exact origins in `OPENGENI_LOCAL_ALLOWED_ORIGINS` receive CORS responses; other origins get no CORS grant. The web app served from the API's own origin is unaffected. A browser app that calls such a deployment from another origin needs that origin in `OPENGENI_WEB_BASE_URL` or `OPENGENI_LOCAL_ALLOWED_ORIGINS`. The `Host` checks of the local development stack are unchanged and still apply only in the `local` environment.
- 7d86f8b: An organization can connect its own OpenAI-compatible endpoints (a public HTTPS base URL, an API key and model IDs) as organization model accounts, from the same Connect provider list as its OpenAI, Azure OpenAI, OpenRouter, Opper and Vercel accounts, with the same "Available in" step, and it can connect several. Their models reach workspaces like the other organization accounts, billed by the provider with no Opengeni credits, and every request to them stays DNS-pinned to public addresses without redirects. New routes under `/v1/organizations/:id/model-providers/openai_compatible/endpoints` list, connect, re-key and disconnect endpoints and add or remove their models; the SDK adds `listOrganizationCompatibleEndpoints`, `createOrganizationCompatibleEndpoint`, `replaceOrganizationCompatibleEndpointKey`, `revokeOrganizationCompatibleEndpoint`, `createOrganizationCompatibleEndpointModel` and `deleteOrganizationCompatibleEndpointModel`, and model connection access accepts `openai_compatible`. The first sign-in model step offers it too. Workspace-only compatible connections made before keep working and stay listed on their workspace; new ones are connected for the organization.
- 3b81d9b: A Microsoft 365 Global Administrator or Teams Administrator can now connect their organization to Opengeni for Teams themselves, without an operator allowlist entry, when `OPENGENI_TEAMS_BOT_SELF_SERVE_SETUP_ENABLED=true` (default off) and the tenant is admitted. People in an organization that hasn't connected Opengeni get a welcome in their 1:1 chat with a Connect your organization link, at most once per ten minutes and a few times a day. Setup needs their Opengeni sign-in, a Microsoft sign-in through the bot's Entra app whose tenant and user match the Teams message and whose roles include one of those administrator roles, and a shared workspace they administer. It never moves or replaces an existing connection. `POST /v1/workspaces/:workspaceId/integrations/teams/bot/microsoft-sign-in` starts the Microsoft sign-in, `PUT .../teams/bot` takes an optional `microsoft: { code, state }`, and `teamsApi` adds `startMicrosoftSignIn` and an optional second argument to `installBot`. Operator-approved installers keep working as before.
- Updated dependencies [9bb1b56]
- Updated dependencies [7e92bda]
- Updated dependencies [88de211]
- Updated dependencies [5dabaa2]
- Updated dependencies [d8e2bbc]
- Updated dependencies [276001c]
- Updated dependencies [0e8b3b2]
- Updated dependencies [90b961f]
- Updated dependencies [f12070a]
- Updated dependencies [56801f4]
- Updated dependencies [a505ce8]
- Updated dependencies [06606ef]
- Updated dependencies [b05587f]
- Updated dependencies [3345899]
- Updated dependencies [11550b6]
- Updated dependencies [d96bc4d]
- Updated dependencies [650e54a]
- Updated dependencies [7ab60df]
- Updated dependencies [a0b081b]
- Updated dependencies [e10e748]
- Updated dependencies [1b8dc89]
- Updated dependencies [7d86f8b]
- Updated dependencies [3f64150]
- Updated dependencies [ba482ea]
- Updated dependencies [6abf872]
- Updated dependencies [b1b8f58]
- Updated dependencies [57748cf]
- Updated dependencies [04d36ce]
- Updated dependencies [b1e049b]
  - @opengeni/contracts@6.11.0
  - @opengeni/codex@6.11.0
  - @opengeni/xai-subscription@6.11.0

## 6.10.0

### Minor Changes

- c9e5547: Add opt-in owner-authorized automatic credit top-up settings, card setup and SDK methods, with durable Stripe PaymentIntent recovery and tax-inclusive UTC monthly caps. Deployment activation is off by default.

### Patch Changes

- 681bbac: The default Modal Computer/Browser image is now current: it carries pdftotext and pdfinfo (poppler-utils), uuidgen, the git identity setup and the latest browser engines. Packaged Helm charts now always default to the desktop image built from their own source, so the chart's desktop pin can no longer lag behind a release.
- 2e02796: A chat computer whose workspace snapshot takes longer than the drain wait now finishes saving and shuts down, instead of retrying the same snapshot until Modal ends the box after 24 hours. The drain wait (`OPENGENI_SANDBOX_DRAIN_SNAPSHOT_TIMEOUT_MS`, or `OPENGENI_SANDBOX_SNAPSHOT_TIMEOUT_MS`) no longer doubles as Modal's own snapshot deadline: a drain gives the provider `OPENGENI_SANDBOX_DRAIN_PROVIDER_SNAPSHOT_TIMEOUT_MS` (default 10 minutes, and at least twice the wait), and a snapshot still running when the wait ends publishes late under its claim. After a snapshot fails, the next full attempt for the same box waits 30 seconds, doubling up to 10 minutes, and never past the start of the final save window before the provider deadline. Migration 1253 adds the per-lease count of drain snapshot failures since the last successful save that drives this backoff.
- 116acad: Workspace Slack bot tools are listed only when the workspace has a Slack bot available, so a Slack request in a workspace without one reaches the Slack connect offer. Where a person can answer, sending a prepared bot message follows the person's own Slack send permission: Ask first asks for approval and Block blocks it.
- f45ab2f: Subscription accounts (Claude, ChatGPT and SuperGrok) now read the same everywhere they are listed. The "Use for next turn" account menu is wider and shows each account's full name and email, the plan once when every account shares it (or on each row when they differ), which account runs the next turn, and every usage window the provider reports with its short label ("5h", "Week", "Fable week", "Credits", "Extra usage"), the share left and when it resets. Nothing is assumed: a Claude Ultra or ChatGPT Pro account without a 5-hour limit shows none. Plans use the provider's current names ("Claude Max", "Claude Ultra", "ChatGPT Plus", "SuperGrok Heavy"), and a Claude Max account whose tier isn't known yet reads "Max or Ultra".

  Claude usage also follows the October 2026 plan changes: the usage endpoint's explicit `null` for a limit the plan doesn't have (a verified Ultra plan has no five-hour limit) no longer stops an early weekly reset from ending a refusal, while an omitted or `null` window still never clears a limit that refused; the separate weekly Fable limit (`seven_day_fable`) is read and cools only Fable models; and a renewed sign-in reads the plan and Max tier from the Claude profile.

- Updated dependencies [c9e5547]
- Updated dependencies [232e713]
- Updated dependencies [2a27f11]
- Updated dependencies [a143aaf]
- Updated dependencies [fb37d99]
- Updated dependencies [4fc9529]
- Updated dependencies [b089060]
- Updated dependencies [116acad]
- Updated dependencies [e551a50]
- Updated dependencies [f45ab2f]
- Updated dependencies [9cf9b58]
- Updated dependencies [d717b72]
  - @opengeni/contracts@6.10.0
  - @opengeni/codex@6.10.0
  - @opengeni/xai-subscription@6.10.0

## 6.9.0

### Patch Changes

- Updated dependencies [8572155]
- Updated dependencies [54bf495]
  - @opengeni/contracts@6.9.0
  - @opengeni/codex@6.9.0
  - @opengeni/xai-subscription@6.9.0

## 6.8.0

### Patch Changes

- Updated dependencies [58b04d1]
- Updated dependencies [feaecf8]
  - @opengeni/contracts@6.8.0
  - @opengeni/codex@6.8.0
  - @opengeni/xai-subscription@6.8.0

## 6.7.0

### Patch Changes

- Updated dependencies [c08233e]
- Updated dependencies [57237db]
- Updated dependencies [cf35731]
- Updated dependencies [4a7da4c]
  - @opengeni/contracts@6.7.0
  - @opengeni/codex@6.7.0
  - @opengeni/xai-subscription@6.7.0

## 6.6.0

### Patch Changes

- 3d82830: Claude Opus 5.5 and Sonnet 5.5 ask for summarized thinking again, so their reasoning shows in the chat timeline instead of only occasional progress notes. A progress note is still told apart from reasoning, by the marker in its signature.
- c0ba1cc: Opengeni now refuses to build a sandbox on the worker or API host (`local` or `docker`) when that is not the deployment's configured default, for existing sessions too. Creating such sessions is already rejected, but sessions stored before that check, and shared-box children inheriting a parent's backend, could still name one. A turn on such a session now fails before any box, repository clone, setup, Rig or hydration hook or credential is prepared, with the terminal, non-retryable code `sandbox_backend_not_served` and a message telling the person to start a new chat. Terminal, files, browser, computer and viewer requests for it get a 409 with the same message. The deployment default is kept in `Settings.deploymentSandboxBackend`, which per-session settings rebinds preserve, so the sandbox client builder applies the same rule to every other caller, whatever is installed on the host. Remote providers and the default backend are unchanged.
- Updated dependencies [2c76a2a]
- Updated dependencies [09bc485]
- Updated dependencies [2e72a00]
- Updated dependencies [029497c]
- Updated dependencies [3cb05f9]
  - @opengeni/contracts@6.6.0
  - @opengeni/codex@6.6.0
  - @opengeni/xai-subscription@6.6.0

## 6.5.1

### Minor Changes

- 564efe9: A deployment can choose how long the disk of each new compute sandbox is with `OPENGENI_COMPUTE_DISK_MIB`; unset, a sandbox keeps its image's length as before.

### Patch Changes

- 6bdd4d0: Opengeni's own tools get four minutes per call instead of the MCP client's 60-second default. Publishing a large file could take longer than a minute; the client gave up with "Request timed out" while the API went on to publish it, so the agent was left unsure whether the file existed. A server's explicit setup timeout now bounds its setup on its own, so the longer call bound never stretches setup against an unreachable server.
- 707c444: Creating a session now fails with a clear 422 when it asks for a sandbox backend the deployment does not serve. Previously any `sandboxBackend` value was accepted, so on a cloud deployment an agent's `session_create`, a REST/SDK create or a schedule could ask for `local` and get a box that ran as processes on the worker host. A deployment serves its configured default backend, `none`, `selfhosted` when Connected Machines are enabled, and any provider whose credentials are configured; `local` and `docker` only as the default. Forks of a session on an unserved backend are refused too. Schedules are checked when saved and again when a run is admitted, and `session_create` advertises only the served backends. A keyed retry of an already-created session still returns it. Shared children, Connected Machine targets and `new` boxes on a served backend are unchanged.
- Updated dependencies [f1998df]
- Updated dependencies [3f9ef93]
- Updated dependencies [ebfd447]
- Updated dependencies [7a9c492]
- Updated dependencies [468e8c3]
- Updated dependencies [e4484f1]
- Updated dependencies [7f3d037]
- Updated dependencies [f4f82c0]
- Updated dependencies [317fb4d]
- Updated dependencies [033cd63]
- Updated dependencies [b18bd6c]
- Updated dependencies [83ccc2b]
- Updated dependencies [da9b7e5]
- Updated dependencies [0f7f559]
- Updated dependencies [0f7f559]
- Updated dependencies [de8fc61]
- Updated dependencies [dd7759c]
- Updated dependencies [70c726c]
- Updated dependencies [4682263]
- Updated dependencies [52c8c3b]
- Updated dependencies [52c8c3b]
- Updated dependencies [52c8c3b]
- Updated dependencies [abb4af1]
- Updated dependencies [86e35f1]
- Updated dependencies [0f7f559]
  - @opengeni/contracts@6.5.0
  - @opengeni/codex@6.5.0
  - @opengeni/xai-subscription@6.5.0

## 6.4.0

### Minor Changes

- 000c023: Calls on a person's own provider key or subscription pay a platform fee (`OPENGENI_BYOK_PLATFORM_FEE_BPS`, default 500 = 5% of the list-price equivalent; custom endpoints with no list price use $1.25/$10 per million input/output tokens) while credit billing is active. The fee is payable only from paid credit: a paid plan's credit for app use, then topped-up or operator-granted credits that ordinary spending has not used (it draws promotional credits first). Free, signup and promotional credit never pay it; without paid credit the call is refused with `402 byok_paid_credit_required` and one action: Upgrade to Pro on the Free plan in the app, otherwise Add credits. Paid credit counts a coupon top-up net of its discount, and a past-due plan or leftover Free period never pays the fee; each fee and each top-up, grant or refund records on its row what it did to paid credit, and each receipt carries running totals, so the balance read takes paid credit and fee debt from the latest receipt (through the new partial index `credit_ledger_receipt_rows_idx`): it does not grow with the number of fees, and accounts with or without fees read their balance as fast as before. Fee debt is never repaid by plan or promotional credit; the next top-up repays it first. Migration 1129 (rolling) makes `plan_period_usage` count only the plan-paid part of a fee and lets `plan_app_general_balance` keep API debt and unpaid fee debt (not fees paid in full) out of plan credit, matching the app's balance; migration 1130 builds the index concurrently. The web app shows these refusals as credit stops. See `docs/billing-origin.md`.
- cdb9d27: Agents answer privacy, retention, training and "where does it run" questions from server facts. The new always-visible `privacy_facts` tool reports the chat's model, provider route and how it is paid for, the route's declared region, whether the workspace is EU-only, the provider's training, retention and processing location from one reviewed table with source links and the date checked, Opengeni's own retention facts, where the deployment hosts app data and where this chat's sandbox runs, and the deployment's privacy policy, subprocessor list, terms and support contact. New optional settings `OPENGENI_DATA_HOSTING_LOCATION` and `OPENGENI_LEGAL_SUBPROCESSORS_URL` declare the hosting and subprocessor list; unset, they are reported as unknown and the agent is pointed to the privacy policy. Unknowns are stated as unknown. The operational contract tells agents to call it for these questions and answer only from it.

### Patch Changes

- 8a7d1c8: Provider-hosted web search and OpenAI hosted image generation now cost credit on turns whose model Opengeni pays for while credit billing is active (one check point, `paidHostedToolsChargeCredits`). Such a turn gets Opengeni's billed `web_search`/`web_fetch` tools instead of hosted search whenever a search provider is configured. Without one, the hosted searches each response reports (Claude's count, and now OpenAI `web_search_call` items) are charged at $10 per 1,000 plus the 5% web-search margin, as a separate, idempotent web-search debit per response, including a response that reported no token usage. Gateway-reported costs already include search and are not charged again. OpenAI hosted image generation on the deployment's own key is no longer offered on those turns. They use the priced Gateway image tool, so they have no image tool unless the managed Gateway image credential or a workspace Gateway key is configured.

  Paid tools on those turns are paid like other app tools: plan credit first (the Free plan's monthly credit included, whatever models its scope lists), then grants that list the turn's model, then general credit. The new tool credit usage (`toolCreditUsage`) applies to Gateway images too, so Free plan credit now pays for them on any model. These debits keep the turn's billing origin, so API work pays from credits only. Turns on the user's own keys or subscriptions, free models, billing-off deployments and legacy billing accounts (`OPENGENI_BILLING_LEGACY_ACCOUNT_IDS`, CloudGeni's host account by default) are unchanged. `OPENGENI_PAID_HOSTED_TOOLS_CREDIT_BILLING=false` (default `true`) turns the new charges off and restores free hosted search and images on every turn.

- Updated dependencies [1f918a4]
- Updated dependencies [000c023]
- Updated dependencies [bc5c6d5]
- Updated dependencies [06adef4]
- Updated dependencies [ace882b]
- Updated dependencies [dcb2352]
- Updated dependencies [894121c]
- Updated dependencies [f3e6835]
- Updated dependencies [0b19c29]
- Updated dependencies [b098518]
- Updated dependencies [a99a7d6]
- Updated dependencies [c2f978b]
- Updated dependencies [c59d7f8]
- Updated dependencies [237329e]
- Updated dependencies [bf3cf84]
- Updated dependencies [cdb9d27]
- Updated dependencies [cfce969]
- Updated dependencies [df44bd8]
- Updated dependencies [4bd54f1]
- Updated dependencies [3b9a997]
- Updated dependencies [1efa378]
- Updated dependencies [237329e]
- Updated dependencies [af8a173]
  - @opengeni/contracts@6.4.0
  - @opengeni/codex@6.4.0
  - @opengeni/xai-subscription@6.4.0

## 6.3.1

### Minor Changes

- 32bc3e9: App use is paid from monthly plan credit; API use (organization and personal API keys, products on the SDK, outside agents over MCP) is paid from credits only. Each turn freezes its funding origin, sub-agents and tools inherit their chat's, and API work with no credits is refused with `402 api_credits_required` and an Add credits action (`1128_billing_usage_origin`, rolling; it adds `billing_origin` to the scheduled-task execution exclusion lists in place, keeping 1115's `creator_locked`). See `docs/billing-origin.md`. A schedule an API caller edits or runs by hand, or an automation an API caller's test event or replay fires, is API use from then on, and so is an automation fired by a webhook whose signing secret or custom format an API caller set or received (`event_sources.secret_billing_origin`), and so is an automation fired by a workspace MCP source an API caller pointed at a server's URL. The agent tools that create and change webhook sources mark them the same way for an outside agent or an agent in an API chat. A custom webhook format can no longer read its event type or ids from the header its signature is in, so a shared token is never stored in events or the delivery log; one stored before reads that header as absent. Intake also drops any header that contains the source's secret and replaces copies of it in the kept body with `[secret]`, so a `url_token` secret echoed by the app or a proxy is never kept. The web app shows an API turn refused for lack of credits as a credit stop. Paid tools in the app are paid from plan credit too, the Free plan's included. Internal accounts (CloudGeni's host account and our own team's organizations) keep today's billing through `OPENGENI_BILLING_LEGACY_ACCOUNT_IDS` (listed by default). The SDK keeps the `add_credits` and `upgrade_plan` refusal actions and names the fix in its messages.
- 40b79c9: Claude subscription models no longer disappear from a workspace when the Claude accounts serving it are not managed by that workspace. The catalog, model admission and cross-provider failover now count every Claude account that serves the workspace, the same accounts placement already used, for both the `workspace-claude-subscription/` and `organization-claude-subscription/` model ids. Readers also accept the upcoming canonical `claude/<model>` ids (provider `claude-subscription`), which a later release starts writing; the two legacy ids stay accepted as aliases.
- 99159e9: A session can now mix GitHub repositories from several GitHub App installations and from your personal GitHub. Each mounted repository commits as its own identity: the Opengeni app's bot for App repositories, your `users.noreply.github.com` address for repositories used through your GitHub. The worker writes `user.name`/`user.email` into each repository's local git config (marked `opengeni.managedIdentity`; an identity you set yourself is kept) instead of one sandbox-wide `GIT_AUTHOR_*`/`GIT_COMMITTER_*` identity, so a sandbox with both no longer fails setup with "repository resources require different Git commit identities". New sandboxes no longer carry a bot identity in their environment, so the sandbox viewer and terminal create the same environment as the worker and a session with only personal repositories never commits as the bot. Sandboxes created before this change keep their pinned environment; a `git` wrapper written to the per-turn CLI wrapper directory (`$HOME/.opengeni/bin`, ahead of the real git on PATH) runs git without the baked identity when the repository has a managed identity, and passes through otherwise. A deployment-configured `OPENGENI_GIT_AUTHOR_NAME`/`OPENGENI_GIT_AUTHOR_EMAIL` stays the default identity for App and host repositories. `applyGitAuthPointerEnvironment` from `@opengeni/config` ignores its deprecated identity argument; `GitCredentialBindingSeed` in `@opengeni/runtime` gains an optional `identity`.

  The repository picker shows one row per repository. A repository reachable both through the Opengeni app and your GitHub has an "Acts as" choice when selected (you by default when your GitHub can write to it), and repositories from any number of App installations can be selected together with your own. The picker footer is now "GitHub access", with "Your GitHub" (connect, or choose which repositories Opengeni may use) and "Opengeni app" (installations and "Install on another account"). Automations can also select repositories from several installations. `RepositoryContextPickerProps` drops `selectedInstallationId` and gains `personalGitHubManageUrl`; the app context drops `selectedInstallationId`.

### Patch Changes

- Updated dependencies [d5db2de]
- Updated dependencies [d91058a]
- Updated dependencies [b5c112c]
- Updated dependencies [32bc3e9]
- Updated dependencies [923c161]
- Updated dependencies [ced76d5]
- Updated dependencies [40b79c9]
- Updated dependencies [d872b12]
- Updated dependencies [c35704f]
- Updated dependencies [008d073]
- Updated dependencies [d0295f8]
- Updated dependencies [e8b24d1]
- Updated dependencies [f4ad926]
- Updated dependencies [e53c5ad]
- Updated dependencies [a550481]
- Updated dependencies [af8fb16]
- Updated dependencies [139a2be]
- Updated dependencies [1afdda0]
  - @opengeni/contracts@6.3.0
  - @opengeni/codex@6.3.0
  - @opengeni/xai-subscription@6.3.0

## 6.2.1

### Minor Changes

- 7af3643: A workspace can connect its own OpenAI-compatible model API: Settings → Models → "Connect an OpenAI-compatible endpoint" asks for an HTTPS base URL, an API key, a model ID, the API format (Chat Completions or Responses) and an optional name. The model then appears in that workspace's picker like any other direct model, billed to the workspace's own key, which never leaves that workspace. The same works through `POST /connections` with `metadata.credentialRole: "direct_openai_compatible"` and `metadata.directModelProvider: { provider: "openai_compatible", baseUrl, model, api?, label? }`.

  Only public HTTPS hosts are accepted, and every request resolves the host once and refuses private addresses and redirects. These endpoints report an unknown data location, so residency policies that require a known region leave them out. A model check that cannot reach any direct provider now answers 422 with the reason instead of a generic "temporarily unavailable".

### Patch Changes

- Updated dependencies [cbfd911]
- Updated dependencies [7c94b6e]
- Updated dependencies [7af3643]
  - @opengeni/contracts@6.2.0
  - @opengeni/codex@6.2.0
  - @opengeni/xai-subscription@6.2.0

## 6.1.1

### Patch Changes

- Updated dependencies [0422c7b]
- Updated dependencies [9f02c05]
- Updated dependencies [6573dc7]
- Updated dependencies [9cf4bc0]
  - @opengeni/contracts@6.1.0
  - @opengeni/codex@6.1.0
  - @opengeni/xai-subscription@6.1.0

## 6.0.2

### Minor Changes

- f385091: A person can share a chat with a read-only link. The link opens a snapshot of the conversation exactly as the chat shows it (each person's messages under the name the chat shows for them, never an email, and the replies; queued messages that were deleted, edited or cancelled before they ran, images and links to the chat's own files left out) without signing in, and only while the person who shared it can still read the chat. The share page loads no third-party analytics that record its address and is never indexed. The person who started the chat creates, refreshes or stops it from the chat's Share… menu item or by asking the agent, which runs `createSessionShareLink` after one confirmation; `listSessionShareLinks` lists their links. `OPENGENI_PRIVACY_CHAT_SHARE_LINKS_ALLOWED=false` turns links off and stops existing ones opening. Member changes on a personal workspace now say that personal workspaces are private to their owner and point to a share link when that person can create one, instead of "missing permission: members:manage".
- 050ca2f: New chats and scheduled tasks that start on Opengeni credits now default to medium reasoning instead of extra high (`OPENGENI_CREDITS_DEFAULT_REASONING_EFFORT`, still clamped to the model). Most first chats are everyday questions, and medium is the model's own default, so answers come faster and use fewer credits. A deployment that wants the previous behaviour sets `OPENGENI_CREDITS_DEFAULT_REASONING_EFFORT=xhigh`; saved workspace and organization defaults and explicit choices are unchanged.
- ecc876a: Enforce EU-only inference. When a workspace is EU-only, model resolution
  refuses routes that are not EU, every provider adapter checks each request
  against the EU routes before it is sent (including the deployment an Azure
  deployment-path URL calls), and the worker checks the setting again on every
  attempt and applies it to the whole attempt. Refusals use the
  `region_restricted` code, are never retried, and end a turn once.
- f6c6c0f: EU-only inference covers side features. Web search, image and video
  generation, live voice, transcription, Knowledge embeddings and decision
  models each have residency records; under EU only routes with an EU record
  run, nothing falls back outside the EU, and switched-off features report
  `region_restricted` (shown as "Not supported in EU"). Operators declare EU
  routes with `OPENGENI_SIDE_FEATURE_RESIDENCY_JSON`, each for the one endpoint
  (and, for Azure voice and transcription, the one deployment) it describes; a
  declaration missing that deployment leaves the route unknown with a warning
  rather than failing boot. Usage events record where each call ran. Under EU
  the model transport admits only tools Opengeni executes itself.

### Patch Changes

- 86c3295: Decision models (tool-search selection and code search) can run on an Azure OpenAI resource that has key sign-in turned off. Set `OPENGENI_DECISION_MODEL_AUTH=deployment_identity` with provider `openai`, the deployment name and the resource's v1 base URL, and requests are signed with a cached Microsoft Entra token for the deployment's own identity. `createHttpDecisionModel` accepts an access-token function in place of a static key, and drops a token the provider rejects.
- 3742a21: Knowledge embeddings can run on an Azure OpenAI resource that has key sign-in turned off. Set `OPENGENI_DOCUMENT_EMBEDDING_AUTH=deployment_identity` with the resource's v1 base URL in `OPENGENI_DOCUMENT_EMBEDDING_BASE_URL` and the embedding deployment's name as the model, and requests are signed with a cached Microsoft Entra token for the deployment's own identity. A rejected token is dropped so the next request signs in again. Without a usable identity or base URL, embeddings report themselves unavailable and no other key is tried. `OpenAIEmbeddingProvider` and `OpenAICurationProvider` accept an access-token function in place of a static key.
- dfc7190: Show EU-only inference in the app. Organization settings > Security & data has
  an EU-only inference switch: members see it, owners and admins turn it on, and
  turning it off is offered only when the API answers `canTurnOff`, after a
  confirmation; without a recent sign-in it offers "Sign in again" first. In an
  EU-only workspace, models and features the server switched
  off (reason `region_restricted`) show "Not supported in EU" and can't be chosen
  or turned on. The app reads this for the open workspace and again after a workspace switch
  or a change to the setting. New SDK methods `getOrganizationInferenceResidency` and
  `updateOrganizationInferenceResidency`, `ClientConfig.inferenceFeatures` and
  `ClientModel.availability` types, and `@opengeni/react` helpers
  `isRegionRestricted`, `regionRestrictedText` and `inferenceFeatureRestriction`.
  The curated Opper model is labelled "Claude Opus 5.5": EU status comes from
  residency records, never a name.
- 09972b5: One mechanism reads every app's webhooks. Linear and Sentry are now presets of the custom webhook, like Tailscale, and their own adapters are gone: `WEBHOOK_FORMAT_PRESETS` has `linear`, `sentry` and `tailscale`, and sources stored with the `linear` or `sentry` adapter read as `custom` with that preset (`currentWebhookAdapter`, `webhookPresetOf`). Creating one with the older adapter still works and stores it as `custom`. A format can now say more:

  - `signedContent` on `hmac_sha256` for apps that sign more than the body, such as `v0:{header:X-Request-Timestamp}:{body}`.
  - An `ed25519` scheme, whose secret is the app's public key.
  - A `url_token` scheme for apps that can't sign: the secret is part of the address, at least 24 URL-safe characters.
  - `freshness`, which refuses deliveries whose send time is too old.
  - A `type` joined from `parts`, lists of fallback paths for the text fields, and `actorKind` to tell people from bots.

  Agents with `scheduled_tasks:manage` can add webhook sources themselves. `event_sources_create_webhook` takes a preset or a format and a signing secret, which can be a secret reference, and returns the address to give the app. `event_sources_update` and `event_sources_delete` change and remove sources. For a webhook source, `event_sources_list` with its `sourceId` now shows its format and last five deliveries. The event-triggers Skill explains how to write a format from an app's webhook docs.

  A secret reference in those tools' `signingSecret` resolves to its value, and only there: the source keeps the secret encrypted, and a name or format next to it stays reference text. A reference that could not resolve is refused rather than stored.

- 54f07b1: Reject explicit hosted-search context sizes on non-Responses or hosted-search-disabled registry routes, including database catalogs. Routes without the setting remain unchanged.
- f249828: Allow operators to configure a registry model's hosted-search context size. Omitted settings preserve the existing SDK default and execution identity. Explicit changes are bound to the model definition so accepted turns cannot silently switch search settings.
- a6004c8: Compact a session's context right after a person's own turn leaves a root session at its automatic compaction threshold, instead of making the next message wait for the checkpoint. The idle request reuses the existing `/compact` maintenance execution, is labeled `proactive` (new `sessions.compact_request_trigger`, migration 1102), skips sessions with an active goal, a held `wait_for_input` or a pending delayed wake, is dropped (with a `capacity_unavailable` skipped landmark) when no subscription capacity is available, and can be turned off with `OPENGENI_IDLE_CONTEXT_COMPACTION_ENABLED=false`. API turns are not included. While it runs the session counts as running, as during a manual `/compact`.
- Updated dependencies [e1ebd25]
- Updated dependencies [44ba53b]
- Updated dependencies [d4fd76d]
- Updated dependencies [f385091]
- Updated dependencies [7a5395e]
- Updated dependencies [aa6b340]
- Updated dependencies [12b773f]
- Updated dependencies [7f627c9]
- Updated dependencies [e8bc121]
- Updated dependencies [ecc876a]
- Updated dependencies [f6c6c0f]
- Updated dependencies [09972b5]
- Updated dependencies [cebc433]
- Updated dependencies [0ba40f0]
- Updated dependencies [449bcae]
- Updated dependencies [37538aa]
- Updated dependencies [c6ba725]
- Updated dependencies [5a3ed41]
- Updated dependencies [a02dca4]
- Updated dependencies [a1a060b]
- Updated dependencies [60c6c56]
- Updated dependencies [177de8d]
- Updated dependencies [d166d88]
- Updated dependencies [66d1e08]
- Updated dependencies [6c5a6b5]
- Updated dependencies [21856c5]
- Updated dependencies [4b0dd0b]
- Updated dependencies [3c0113c]
- Updated dependencies [71bcf11]
- Updated dependencies [942fcc1]
- Updated dependencies [fb41dfd]
- Updated dependencies [31e07a6]
- Updated dependencies [a744c56]
- Updated dependencies [a895f0b]
- Updated dependencies [b0f7062]
- Updated dependencies [670913f]
- Updated dependencies [3aaf6ed]
- Updated dependencies [0f77b2d]
- Updated dependencies [77f483f]
- Updated dependencies [a1e75dc]
- Updated dependencies [5cab358]
- Updated dependencies [35387c2]
- Updated dependencies [149a15c]
  - @opengeni/contracts@6.0.0
  - @opengeni/codex@6.0.0
  - @opengeni/xai-subscription@6.0.0

## 5.5.1

### Minor Changes

- 220c431: Record where every model route processes data. Each configured model carries a
  residency record (geography, deployment type, regions and evidence); registry
  providers and the built-in provider can declare it, other providers use reviewed
  built-in rules, and an undeclared route is unknown, never EU. The model catalog
  exposes the residency verdict without the evidence text.

### Patch Changes

- b2e3119: Resolve canonical model ids and aliases from one freshly constructed catalog instead of constructing it twice per provider lookup. Configuration and provider credentials remain freshly read on each call.
- c09ae08: GPT-6.1 Terra (`gpt-6.1-terra`) now has a reviewed list price, so usage insights can show what its Codex and OpenAI-route turns would cost at API rates: $1 input, $0.05 cached input, $1.25 cache write and $5 output per million tokens, and $2, $0.10, $2.50 and $7.50 for the whole request once input exceeds 272K tokens. GPT-6.1 Sol and GPT-6.1 Terra also get compact picker labels ("6.1 Sol", "6.1 Terra") when they come from the built-in model lists.
- Updated dependencies [23fb6ef]
- Updated dependencies [f23588a]
- Updated dependencies [1600e2d]
- Updated dependencies [e555018]
- Updated dependencies [22b129b]
- Updated dependencies [a4b57e6]
- Updated dependencies [729329e]
- Updated dependencies [e473f84]
- Updated dependencies [4a86d4d]
- Updated dependencies [220c431]
- Updated dependencies [d569481]
- Updated dependencies [8382bdb]
- Updated dependencies [fbcc3cd]
- Updated dependencies [18c7cfa]
- Updated dependencies [b1673ab]
- Updated dependencies [b56bf3f]
- Updated dependencies [031e173]
- Updated dependencies [81502bb]
- Updated dependencies [9c8a5d5]
  - @opengeni/contracts@5.5.0
  - @opengeni/codex@5.5.0
  - @opengeni/xai-subscription@5.5.0

## 5.4.2

### Minor Changes

- d30a243: The live transcript preview can stream to gpt-4o-transcribe and gpt-4o-mini-transcribe on OpenAI or Azure OpenAI, so a deployment that keeps audio in one region (for example Azure in the EU) can offer it. `OPENGENI_RECORDING_LIVE_TRANSCRIPTION` (`provider/model`) names the deployment's live model; with `OPENGENI_SPEECH_TO_TEXT_PINNED`, the preview goes only to the pinned provider or this model, while meetings and dictation stay on the pin. Live sessions use the new `openai.realtime` protocol: the grant carries a short-lived client secret (`token`) and a `webrtcUrl`. A browser recorder sends a copy of each track over WebRTC, muted while paused and after Stop; React Native streams PCM over a WebSocket signed in with a header. `createLiveTranscriber` takes `mediaTrack`, `RTCPeerConnection`, `fetch`, `now` and `webSocketHeaders`, and the transcriber has `setPaused`. Audio held while connecting is resampled when the session's rate differs. The Azure OpenAI voice input provider can sign in with the deployment's own Microsoft Entra identity when its endpoint or deployment is named for voice input and it has no key.
- e4eaded: The runtime database password can now be rotated without restarting pods or failing requests and turns. New optional settings `OPENGENI_DATABASE_PASSWORD_FILE` and `OPENGENI_DATABASE_PREVIOUS_PASSWORD_FILE` name files with the runtime login's current and previous password. Every pool that logs in as the runtime role (the API and worker pools, the session-list LISTEN connection, the managed-auth pool and the runtime CLIs) re-reads them on each new connection, starts on the previous password and switches to the current one after a single refused login (SQLSTATE `28P01`). A pool query or transaction start refused with `28P01` is retried on the newly selected password, only while another distinct password exists and at most once per password. With a single password a refused login still fails fast, and unset or missing files keep today's behavior: the password in `OPENGENI_DATABASE_URL`. `createDb` accepts the same files as `passwordFiles` (with `databasePasswordFileOptions(settings)`) and reports content-free `onCredentialEvent` events; embedders that do not pass them are unaffected. The Helm chart's new `runtimeDatabasePasswordFiles.enabled` mounts the optional runtime Secret keys `OPENGENI_DATABASE_PASSWORD` and `OPENGENI_DATABASE_PREVIOUS_PASSWORD` as files into the api, worker-control and worker-turns pods. See docs/deployment.md, "Rotating the runtime database password".
- 936d9e0: Add optional Turnstile signup verification, reversible promotional-credit holds, and signature-backed repeated free-credit claim detection. Keep purchased credit and incurred usage settlement intact, with tenant-safe balance projections and owner-only audited review controls. All enforcement defaults off and requires explicit deployment configuration after every funding reader is upgraded.

### Patch Changes

- 23e7e1e: Installing or updating the Connected Machine agent no longer leaves a machine worse off. Both installers stage the new binary and refuse one that cannot start on the machine (exit code 8, naming its exit code, for example `0xC0000135` STATUS_DLL_NOT_FOUND on Windows) before it replaces a working agent, and report a refused machine connection as exit code 9 with the agent's exit code, leaving the running agent untouched. On Windows, an upgrade whose new agent then fails to start in the background restores and restarts the previous agent. The agent's own Windows self-update now checks the staged binary before the swap, as on Linux and macOS. Windows machines report real CPU, memory and disk metrics instead of zeros. `OPENGENI_AGENT_STABLE_VERSION` is now optional: unset, `/agent/latest/*`, the stable update manifest and automatic updates use the agent release of the control plane's own source tree (`agent/Cargo.toml`) instead of the fixed, long-outdated `0.1.54`; an API that cannot name a release answers 404 and requests no updates.
- f884a9b: Allow the built-in Azure OpenAI provider to use an Entra app registration through
  `OPENGENI_AZURE_OPENAI_AUTH_MODE=deployment_identity`, reusing the existing
  `AZURE_TENANT_ID`, `AZURE_CLIENT_ID` and `AZURE_CLIENT_SECRET` settings and token
  helper. Preserve early token refresh, bearer-only requests, reasoning effort and
  allowed models, and invalidate cached clients when the configured secret changes.
- a57cfa8: Support keyless built-in Azure OpenAI authentication with workload or managed
  identity and automatically refreshed Cognitive Services tokens. Preserve built-in
  model and reasoning settings, and enable reasoning effort for organization Azure
  OpenAI models using either API keys or Microsoft Entra ID.
- Updated dependencies [931325b]
- Updated dependencies [d649005]
- Updated dependencies [5aa883b]
- Updated dependencies [4488c59]
- Updated dependencies [5a48fe7]
- Updated dependencies [3ee89da]
- Updated dependencies [f6298be]
- Updated dependencies [58d272f]
- Updated dependencies [01188c9]
- Updated dependencies [995c16f]
- Updated dependencies [53e1fe5]
- Updated dependencies [d30a243]
- Updated dependencies [659f5a4]
- Updated dependencies [5b9feb9]
- Updated dependencies [de7087a]
- Updated dependencies [cb15454]
- Updated dependencies [a8b429e]
- Updated dependencies [57cfc37]
- Updated dependencies [f20b8fb]
- Updated dependencies [96502c5]
- Updated dependencies [5f332c1]
- Updated dependencies [24b71c6]
- Updated dependencies [54c2f9e]
- Updated dependencies [936d9e0]
- Updated dependencies [4651b0d]
- Updated dependencies [30b9cd2]
  - @opengeni/contracts@5.4.0
  - @opengeni/codex@5.4.0
  - @opengeni/xai-subscription@5.4.0

## 5.3.1

### Minor Changes

- e0b3ccf: API request traces can now be followed across service boundaries and show where a request spends its time. A request's W3C `traceparent` header is no longer ignored: by default the request span keeps its own trace and links to the caller's span, and a deployment whose callers are all trusted can set `OPENGENI_OBSERVABILITY_TRUST_INCOMING_TRACE_CONTEXT=true` to make the request span a child in the caller's trace. Request spans are now SERVER spans with child spans for each database statement and transaction, each outbound HTTP call, and each object storage and workflow client call, within a budget of 256 per request. Span attributes carry only the statement's operation and table or routine name, row counts, SQLSTATE codes, HTTP methods and statuses: never SQL text, parameters, URLs or messages. Telemetry export no longer runs inside the trace it exports. New observability exports: `startChildSpan`, `childSpanRecordingActive`, `withoutTraceContext`, `traceFetch` and `traceClientCalls`, plus `kind` and `childSpanLimit` options on `startSpan`.
- 1988e97: A person can now have the agent do in the chat what they would otherwise do in settings: switch this chat's model, invite someone or share the chat, check their plan, credits and usage, or change a workspace preference. In a chat a person started, `admin_actions_search`, `admin_action_describe` and `admin_action_call` are listed by default and run as the person who sent the message, never with more than that message itself could do: what it may do is frozen with its turn when it is accepted, capped to the chat's workspace. Reads run at once; every change first shows that person a plain confirmation card in the chat ("Invite anna@example.com to your organization as an admin?", one line of the key values, Allow and Cancel, the raw call behind Details), and the API refuses a change that person did not confirm. Only someone signed in to the app itself can confirm changes; with any delegated sign-in (an embed's host-issued token, an external user, another integration's person token) the route only reads unless the deployment sets `OPENGENI_DELEGATED_SIGN_IN_APP_ACTION_CHANGES=true`, which applies to all of them. An Allow given through an API key, a Slack button or a delegated sign-in that isn't turned on never confirms: approvals now record who decided (`decision_by_kind`) and whether they were signed in to the app (`decision_by_signed_in_person`), both fixed with the decision. Calls that create, show, copy or rotate keys, passwords, tokens or other secrets, or carry one in their body, are left to the app unless the session has full access. Contract schemas mark secret fields with the new `secretValue(...)` helper (registry `secretValues`); the catalog generator records them, plus secret-sounding field names, as `secretFields` on catalog entries. Codex and SuperGrok device sign-in starts now have a response schema (`SubscriptionDeviceSignInStart`). A session with full access behaves as before. Scheduled, goal and other unattended turns, API-key and service turns, child sessions and service sessions gain nothing.

  This is on by default for every organization, including existing ones: migration `0971` adds `chatActionsAllowed` (default true) to the agent admin-access setting. Owners and admins turn it off under Security & data > Agents, or with `PATCH /v1/organizations/:organizationId/agent-admin-access` (which now accepts either field). Embedding hosts that draw approvals with `ApprovalSurface` get the same card, with `approvalSurface.allow` and `approvalSurface.cancel` messages to translate; a host can leave the route off by not selecting these tools. The app-action catalog moved to `@opengeni/contracts/app-actions`. `SESSION_ADMIN_ACCESS_TOOL_NAMES` and `SESSION_ADMIN_ACCESS_TOOL_NAME_SET` are deprecated aliases of `SESSION_APP_ACTION_TOOL_NAMES` and `SESSION_APP_ACTION_TOOL_NAME_SET`. `toolReviewFields` takes an optional tool name.

- 4c6bf32: An organization's Azure OpenAI connection can now sign in with Microsoft Entra ID instead of an API key, so Azure resources that turn key authentication off can run agent turns. Admins choose the sign-in method when connecting: an API key (unchanged), the organization's own Entra app registration with a client secret, or, when the operator sets `OPENGENI_AZURE_OPENAI_DEPLOYMENT_IDENTITY_ENABLED=true` and configures the standard `AZURE_TENANT_ID`, `AZURE_CLIENT_ID` and `AZURE_FEDERATED_TOKEN_FILE` or `AZURE_CLIENT_SECRET` variables, the deployment's own workload identity. Tokens for the `https://cognitiveservices.azure.com/.default` scope are cached per credential and renewed before they expire. The upsert request accepts `authentication` in place of `apiKey`, connection responses report `authMethod`, and the client config reports `azureOpenAIDeploymentIdentity`. `@opengeni/network/azure-entra` exports the shared token source.
- 4695d41: Meetings and dictation share one set of speech-to-text providers. Each model says what it can do and who pays for it (`funding`: a workspace key, a workspace subscription or the deployment). Dictation can use any of them, including Azure Speech and ElevenLabs Scribe. Meetings need a model with word timings; models that return only text (the subscriptions, OpenAI and Azure OpenAI) serve dictation only. `OPENGENI_SPEECH_TO_TEXT_PINNED` makes one model the only one for every use, so a deployment can guarantee where audio goes. Deployment-funded meeting transcripts are charged in credits at the model's price. `GET …/recording-models` adds each model's funding, `dictationDefault` and `pinned`. The voice input provider `azure-mai` is now `azure-speech`; the old name is still accepted.
- 119f33d: Add independently gated Microsoft Teams agent tools and linked Teams conversations, with durable admission and delivery, private-message authority checks, and workspace setup APIs. Both integrations remain disabled by default.

### Patch Changes

- bbc8f6d: Turns funded by Opengeni credits can now generate and edit images. When no turn-native, subscription or workspace Gateway route applies, the agent gets `generate_image` through the deployment's Vercel AI Gateway key and `imageGenerationModel`, priced per image (`OPENGENI_IMAGE_GENERATION_CREDIT_MICROS_PER_IMAGE`, or the built-in price for `openai/gpt-image-2`). It is on by default once the key and a price exist; `OPENGENI_IMAGE_GENERATION_OPENGENI_CREDITS_ENABLED=false` turns it off, and workspaces with Opengeni credits turned off are not offered it.

  Before any provider request, each image must fit the workspace and member allowance and the spendable balance, which includes plan and trial grants covering the turn's chat model, minus images of the workspace still in flight. A refusal is returned to the agent as a plain rejected result instead of failing the turn. The image is debited once, in the same transaction that makes it ready. Migrations 0968 to 0970 (rolling) add the price, credit state and usage model to `image_generation_operations`, plus an index for in-flight images. The workspace Gateway image route now finds the workspace key by provider id.

- 627b2f1: Google Calendar can now be connected from the chat or the Capabilities page, like Gmail: each person connects their own calendar with the deployment's existing Google sign-in app, and the agent can list events in a time range, read one event, check free/busy times, and create, move or delete events. Changes ask first by default, guests are emailed only when asked, and every answer uses the calendar's own time zone. Operators enable it with `OPENGENI_GOOGLE_CALENDAR_ENABLED=true` after enabling the Google Calendar API and adding the `calendar.calendarlist.readonly`, `calendar.events` and `calendar.freebusy` scopes to their Google consent screen.
- 3c486ea: Meetings can run on speech-to-text models that return only text. With `OPENGENI_RECORDING_WORD_ALIGNMENT=true` (set in the stock images), the worker hears each track whole or in the largest pieces the model takes, then places the returned words on the audio with a CPU forced aligner (Omnilingual ASR CTC, about 1,600 languages), and takes speakers from Opengeni's diarizer. `speechToTextServesMeetings` says whether a model can serve meetings on a deployment, and the worker reports an `align` stage with placement and fit metrics.
- e5446f1: Recordings can tell speakers apart without the transcription model's help: the worker runs its own CPU diarizer (pyannote segmentation and CAM++ voice vectors on ONNX Runtime), chosen with `diarizer: "ours"` per request or in workspace recording settings, and used automatically when the model has no diarization.
- 286058a: New optional `OPENGENI_WEBHOOK_BASE_URL`: the public address other services send webhooks to, when it is not `OPENGENI_PUBLIC_BASE_URL`. Event source webhook URLs, the GitHub App's webhook URL and MCP Events callback URLs use it, so a deployment whose console is reachable only on a private network can publish just the signed webhook paths at another address. Unset, everything uses `OPENGENI_PUBLIC_BASE_URL` as before.
- Updated dependencies [c8ddf55]
- Updated dependencies [1988e97]
- Updated dependencies [e7f5d38]
- Updated dependencies [e3782bb]
- Updated dependencies [e1838ff]
- Updated dependencies [ce72530]
- Updated dependencies [4c6bf32]
- Updated dependencies [f3d19a2]
- Updated dependencies [f6f112a]
- Updated dependencies [2dc5e41]
- Updated dependencies [9f6cab2]
- Updated dependencies [6f6c356]
- Updated dependencies [d502ba3]
- Updated dependencies [cccd692]
- Updated dependencies [3fa5c6e]
- Updated dependencies [d6c7c4a]
- Updated dependencies [392db50]
- Updated dependencies [31bca3c]
- Updated dependencies [6acfbd3]
- Updated dependencies [21e7ecf]
- Updated dependencies [627b2f1]
- Updated dependencies [c307566]
- Updated dependencies [1cac78f]
- Updated dependencies [826b002]
- Updated dependencies [4998a79]
- Updated dependencies [4695d41]
- Updated dependencies [d6c7c4a]
- Updated dependencies [f9f0607]
- Updated dependencies [cc319f3]
- Updated dependencies [3b1d8c1]
- Updated dependencies [7d419e2]
- Updated dependencies [e5446f1]
- Updated dependencies [83682c3]
- Updated dependencies [a9809ee]
- Updated dependencies [acac580]
- Updated dependencies [f3d19a2]
- Updated dependencies [31c3308]
- Updated dependencies [e509f04]
- Updated dependencies [34f54fe]
- Updated dependencies [4e44f04]
- Updated dependencies [c194abb]
- Updated dependencies [0383280]
- Updated dependencies [7c02dbd]
  - @opengeni/contracts@5.3.0
  - @opengeni/codex@5.3.0
  - @opengeni/xai-subscription@5.3.0

## 5.2.1

### Patch Changes

- Updated dependencies [e1126c2]
- Updated dependencies [fb72b9d]
  - @opengeni/codex@5.2.0
  - @opengeni/contracts@5.2.0
  - @opengeni/xai-subscription@5.2.0

## 5.1.2

### Patch Changes

- @opengeni/codex@5.1.0
- @opengeni/contracts@5.1.0
- @opengeni/xai-subscription@5.1.0

## 5.0.2

### Patch Changes

- Updated dependencies [487bd43]
- Updated dependencies [a9d20b3]
- Updated dependencies [6d29c01]
- Updated dependencies [217ed52]
  - @opengeni/contracts@5.0.0
  - @opengeni/codex@5.0.0
  - @opengeni/xai-subscription@5.0.0

## 4.8.0

### Patch Changes

- Updated dependencies [85fb89e]
  - @opengeni/contracts@4.8.0
  - @opengeni/codex@4.8.0
  - @opengeni/xai-subscription@4.8.0

## 4.7.2

### Patch Changes

- Updated dependencies [c6499fc]
- Updated dependencies [a6a1dac]
- Updated dependencies [8301382]
  - @opengeni/contracts@4.7.2
  - @opengeni/codex@4.7.2
  - @opengeni/xai-subscription@4.7.2

## 4.7.1

### Patch Changes

- @opengeni/codex@4.7.1
- @opengeni/contracts@4.7.1
- @opengeni/xai-subscription@4.7.1

## 4.7.0

### Minor Changes

- 31095f1: Add a single personal Google Drive MCP connection with reviewed file-management extensions and ordinary agent scheduling. Retire native Drive source-sync and publishing setup while preserving historical connections, imported documents and run history. Keep Drive MCP setup disabled by default until provider prerequisites and OAuth verification are complete.

### Patch Changes

- 31ef5b7: Database pools close idle connections after 30 seconds again, instead of five minutes, and recycle every connection after at most ten minutes (450 to 600 seconds, jittered per connection). Each PostgreSQL backend keeps its catalog cache and prepared plans until its connection closes, so long-lived idle and busy connections grew to 65-95 MB each and ran a 32 GiB staging server out of memory. Set `OPENGENI_DATABASE_POOL_IDLE_TIMEOUT_SECONDS` and `OPENGENI_DATABASE_POOL_MAX_LIFETIME_SECONDS` to tune this for the API, worker and editable-artifact service pools; `0` turns a timer off, and values above 2,147,483 seconds are rejected. `createDb` takes the same values as `idleTimeoutSeconds` and `maxLifetimeSeconds`.
- 7308de5: Rolling deploys no longer restart running agent turns. A turn worker that is shutting down stops taking new work at once and lets its in-flight turns finish normally for up to 90 seconds (`OPENGENI_TURN_WORKER_SHUTDOWN_GRACE_MS`) before checkpointing any remaining turn for recovery on another worker; the Temporal force stop follows at 105 seconds (`OPENGENI_TURN_WORKER_SHUTDOWN_FORCE_MS`). Control workers keep their 5-second natural window. The worker process now exits as soon as its drain and resource cleanup finish instead of waiting for leftover open handles, so old pods no longer stay `Terminating` until Kubernetes kills them. The Helm chart surges a replacement turn pod before removing an old one and renders both settings from `worker.turns.shutdown`, derived from the turn pod's termination grace (120 seconds by default) when unset.
- Updated dependencies [31095f1]
  - @opengeni/contracts@4.7.0
  - @opengeni/codex@4.7.0
  - @opengeni/xai-subscription@4.7.0

## 4.6.1

### Patch Changes

- @opengeni/codex@4.6.0
- @opengeni/contracts@4.6.0
- @opengeni/xai-subscription@4.6.0

## 4.5.0

### Minor Changes

- f838cb7: A deployment that ships its own branded build of the browser extension can now name and link it. Set `OPENGENI_BROWSER_EXTENSION_NAME` and `OPENGENI_BROWSER_EXTENSION_INSTALL_URL`. Agent tool descriptions, setup notes and errors, `/v1/config/client` (`browserExtension`), the machine card's Chrome step and the browser panel's install hint then use that name and install link. Without them, everything still says Opengeni Browser and links its Chrome Web Store page, unchanged.

### Patch Changes

- Updated dependencies [f838cb7]
- Updated dependencies [4e8a749]
- Updated dependencies [d0bc2d6]
- Updated dependencies [60e9756]
  - @opengeni/contracts@4.5.0
  - @opengeni/codex@4.5.0
  - @opengeni/xai-subscription@4.5.0

## 4.4.1

### Patch Changes

- d295544: Products that embed Opengeni can ship their own branded Excel add-in. The new `@opengeni/sdk/office` entry point has the add-in kit Opengeni's own add-in is built from: the manifest, the workbook link that lets agents run Office.js in the open workbook, Excel theme and selection watchers, per-message workbook and selection context, and a sign-in dialog helper. `createOfficeWorkbookTicket` and `listOfficeWorkbooks` connect and list workbooks per workspace.

  A connected workbook now belongs to one person in one workspace, so agents reach it only from that workspace, and products whose users share one credential stay isolated. The ticket and list routes moved under `/v1/workspaces/{workspaceId}/office/`. `OPENGENI_OFFICE_ADDIN_NAME` and `OPENGENI_OFFICE_ADDIN_INSTALL_URL` set the add-in name and install link agents give when no workbook is connected.

- a75f55e: A lost sandbox now recovers by itself on every managed backend, not only Modal. Docker, compute and the other hosted providers restore their latest verified checkpoint automatically, with the same "files may be older" warning Modal already gives. A session continues on an empty workspace only with proof that the lost sandbox is really gone: the compute control plane's own answer, a Docker workspace directory that the same daemon shows deleted, or a provider lifetime that has run out. A single transient or false "not found" (for example during host memory pressure) can therefore at most restore a checkpoint and never empties a workspace by itself. A failed rebuild after a loss keeps that loss on record instead of silently starting the session on an empty workspace, so the person who controls the chat can still choose Retry or an empty workspace without any database repair. `SandboxRecoverySelection.artifactId` is now nullable, because a portable checkpoint has no native artifact.
- Updated dependencies [e697879]
- Updated dependencies [11e56da]
- Updated dependencies [25d1500]
- Updated dependencies [dbc847f]
- Updated dependencies [81a516c]
- Updated dependencies [9c0c6d1]
- Updated dependencies [a75f55e]
- Updated dependencies [84b1a18]
  - @opengeni/contracts@4.4.0
  - @opengeni/codex@4.4.0
  - @opengeni/xai-subscription@4.4.0

## 4.3.1

### Minor Changes

- 03947ed: Keep idle session sidebars quiet using authorized commit-level invalidations on
  the existing workspace live stream. Web and desktop refresh dirty loaded scopes
  within the existing 15-second cadence and reconcile on reconnect/focus. Private
  session IDs are filtered with the same RLS and membership fence as list reads.

  Database hosts using a transaction pooler may configure a separate direct/session
  notification URL. Older servers, external host ACLs, injected database handles
  without a listener, and finite HTTP/1 streams keep their polling fallback. The new
  SDK workspace event is transient and does not advance either durable stream cursor.

- 5e32e0f: Improve deferred tool discovery with field-aware retrieval, best-match-first schema
  loading and compact alternatives, an optional generic decision model for ambiguous
  queries, exact-name loading,
  and a paginated tool-group directory. Freeze disclosures in append-only history and
  keep the first-request tool block stable. Preserve native Responses search and direct
  function loading. Add retrieval and live generic discovery evaluations.

  Introduce a shared typed decision-model category for tool discovery and code search,
  with the existing Jev client and OpenAI/OpenRouter Decisions adapters. Use explicit
  deployment credentials, preserve legacy code-search configuration, and retain
  provider usage provenance without customer-credit debits. Code-search stats, usage
  events and metrics use decision rather than Jev names.

- 2acb52c: Add deployment-wide environment instructions that survive workspace and session persona overrides.
- 67262de: Adds the Ultrafast speed for GPT-6 Astra and GPT-6.1 Sol. When a model offers it, the model picker replaces the Fast toggle with a Speed choice (Standard, Fast, Ultrafast) and shows what the faster speeds cost: 8× usage on a ChatGPT/Codex plan, or the rate multiple on metered routes. A Codex account offers Ultrafast only when its own model list advertises the tier, so the picker shows it only when some account serving the workspace can run it, and an Ultrafast turn is placed only on such an account. Ultrafast requests use `service_tier: "ultrafast"`, and a response served at a lower tier is not counted as Ultrafast. Turns accepted before a model declared Ultrafast keep running unchanged.

### Patch Changes

- 3d83bfd: On Claude Opus 5.5 and Sonnet 5.5, a note the agent writes for the person right before a tool call now shows as a normal assistant message and counts as a visible reply. Before, it showed as a collapsed thought. These models request Claude's progress-update thinking display, and each update's signed block is replayed unchanged in its original position.
- e4915c1: Expose lightweight defaults, workspace-control event, and durable-fanout entry points without changing the existing root exports. Index timeline tool-call lookups by ID to avoid repeated scans while preserving event ordering and fallback behavior.
- 7517fbc: Organization owners and admins can now connect OpenAI and Azure OpenAI once for the whole organization in Organization settings → Models, next to the other organization providers. OpenAI stores an encrypted API key; Azure OpenAI stores an encrypted key plus the Azure resource endpoint. Admins add the organization's OpenAI model IDs or Azure deployments as its models, and each is checked with the organization's key (and Azure endpoint) before it is saved. The models (`organization-openai/<model>` and `organization-azure-openai/<deployment>`) inherit into the organization's current and future shared workspaces (Personal workspaces stay local), work for sessions created through the web app and the public API, and are billed to the organization's own provider account with no Opengeni credits. `OrganizationModelProviderKind` and `ModelConnectionAccessKind` gain `openai` and `azure_openai`; organization provider connection requests and responses gain an optional `endpoint` (Azure only). A missing or revoked connection fails closed and never falls back to deployment credentials. Host `OPENGENI_MODEL_PROVIDERS_JSON` can no longer use the reserved `organization-openai` or `organization-azure-openai` provider ids. Rolling migration `0898_organization_direct_openai_model_providers.sql` widens the provider-kind, lifecycle-fact and analytics allow-lists and adds the nullable endpoint columns.

  An organization ElevenLabs key no longer counts as an OpenRouter access policy when a workspace's model restrictions are read.

- 017121f: An idle sandbox now stops one minute after its last use instead of fifteen. The workspace is still saved before the box stops, and a later turn restores it from that save, so a long warm tail mostly paid for an idle box. Deployments that prefer warm resumes after longer pauses can raise `OPENGENI_SANDBOX_IDLE_GRACE_MS`.
- Updated dependencies [f1fd83b]
- Updated dependencies [659c01a]
- Updated dependencies [2963eca]
- Updated dependencies [374dd81]
- Updated dependencies [91329fc]
- Updated dependencies [46a2ef3]
- Updated dependencies [579239a]
- Updated dependencies [ffe09c2]
- Updated dependencies [1b57d74]
- Updated dependencies [277c99c]
- Updated dependencies [b20c9b2]
- Updated dependencies [70f0522]
- Updated dependencies [23fed2a]
- Updated dependencies [e4915c1]
- Updated dependencies [16781e5]
- Updated dependencies [7517fbc]
- Updated dependencies [6f150d1]
- Updated dependencies [9976132]
- Updated dependencies [724b529]
- Updated dependencies [3915617]
- Updated dependencies [4fadd37]
- Updated dependencies [9508318]
- Updated dependencies [b95784c]
- Updated dependencies [b603f10]
- Updated dependencies [67262de]
  - @opengeni/contracts@4.3.0
  - @opengeni/codex@4.3.0
  - @opengeni/xai-subscription@4.3.0

## 4.2.0

### Minor Changes

- 641e179: Add an opt-in `compute` sandbox backend for Opengeni compute. Each compute sandbox runs the Opengeni machine agent with no credential; its host carries the agent's traffic over one link to a new agent gateway in the API, so the sandbox gets the same session as a Connected Machine and a message to a sleeping sandbox wakes it. Opengeni creates the sandbox's enrollment itself (kind `sandbox`, bound to its sandbox group, never listed or attachable as a Connected Machine), treats the sandbox as a managed sandbox, and deletes it and revokes the enrollment when its group ends. Configure it with `OPENGENI_COMPUTE_API_URL`, `OPENGENI_COMPUTE_API_KEY`, `OPENGENI_COMPUTE_LINK_URL` and `OPENGENI_COMPUTE_IMAGE`; the default backend is unchanged.

### Patch Changes

- Updated dependencies [641e179]
- Updated dependencies [e018445]
- Updated dependencies [5715a3e]
- Updated dependencies [47eeb80]
  - @opengeni/contracts@4.2.0
  - @opengeni/codex@4.2.0
  - @opengeni/xai-subscription@4.2.0

## 4.1.3

### Patch Changes

- @opengeni/codex@4.1.2
- @opengeni/contracts@4.1.2
- @opengeni/xai-subscription@4.1.2

## 4.1.1

### Patch Changes

- cf899f4: The e2b sandbox backend now works and can point at any E2B-compatible API. The E2B SDK (2.56.0) is installed, and the API key, now with `OPENGENI_E2B_DOMAIN`, `OPENGENI_E2B_API_URL` and `OPENGENI_E2B_SANDBOX_URL`, is passed to it explicitly on every create and resume instead of relying on ambient `E2B_*` variables. Before, the key was checked but never reached the SDK, and the SDK itself was missing. The connection is kept out of saved session state.
- Updated dependencies [afff3f9]
- Updated dependencies [84688e2]
- Updated dependencies [57e3a3e]
- Updated dependencies [9be9a82]
  - @opengeni/contracts@4.1.0
  - @opengeni/codex@4.1.0
  - @opengeni/xai-subscription@4.1.0

## 4.0.4

### Minor Changes

- 0ce7609: The idle-session archive is now on by default (`OPENGENI_SESSION_ARCHIVE_ENABLED`, Helm `sessionArchive.enabled`). Sessions with no activity for 30 days move their bulky content to object storage and become read-only, which keeps PostgreSQL from growing without bound. Deployments without object storage never archive. Set `sessionArchive.enabled: false` (or `OPENGENI_SESSION_ARCHIVE_ENABLED=false`) to keep every session in PostgreSQL; an explicit `false` in a values file is respected.

### Patch Changes

- a34aebb: Responses WebSocket requests continue the previous response on the same connection: when a request extends the last completed response exactly, it sends `previous_response_id` and only the new input items, and falls back to the full request otherwise or when the provider no longer holds that response. The transport now serves the OpenAI API (`/v1/responses`) and Azure OpenAI's v1 API (`/openai/v1/responses`) as well as the Codex subscription, with one connection per conversation (`OPENGENI_OPENAI_RESPONSES_WEBSOCKET_ENABLED`, default on). Other OpenAI-compatible hosts stay on HTTP. Each request's transport label and the model-request phase metrics say whether the input was full or incremental.

  Share lifecycle and failure policy in the network package. Use the JavaScript WebSocket implementation to release sent buffers, retain only continuation fingerprints, coalesce concurrent handshakes, and retire idle connections when credentials change. The existing durable model-step retry budget owns dropped responses; its final retry uses HTTP, with no additional retry budget or timer-based cooldown. HTTP remains selected through turn recovery and subsequent successful steps, but a new turn tries the socket again. Definitive continuation refusal settles and re-admits request custody before a full-input resend. Transport diagnostics distinguish first-request cache behavior and final-prefix startup overlap; no speculative model prewarm is sent.

- 5927aae: The retained-image limit per workspace is now configurable. `OPENGENI_RETAINED_IMAGE_WORKSPACE_QUOTA_BYTES` sets the deployment default (5 GiB, unchanged), and `OPENGENI_RETAINED_IMAGE_WORKSPACE_QUOTA_OVERRIDES` gives individual workspaces their own limit as a JSON object of workspace id to bytes. The hard-coded `COMPUTER_SCREENSHOT_WORKSPACE_QUOTA_BYTES` contract constant is removed.
- Updated dependencies [e7113e3]
- Updated dependencies [958d157]
- Updated dependencies [b4a3b7f]
- Updated dependencies [88459ff]
- Updated dependencies [2f6b8bd]
- Updated dependencies [9482fe0]
- Updated dependencies [2a81601]
- Updated dependencies [71dfe30]
- Updated dependencies [f010292]
- Updated dependencies [9fb9db3]
- Updated dependencies [79ec9fd]
- Updated dependencies [1d24639]
- Updated dependencies [7bac0d9]
- Updated dependencies [a34aebb]
- Updated dependencies [5927aae]
- Updated dependencies [6ab7b55]
- Updated dependencies [3e061d6]
- Updated dependencies [a22ed79]
  - @opengeni/contracts@4.0.0
  - @opengeni/codex@4.0.0
  - @opengeni/xai-subscription@4.0.0

## 3.4.0

### Minor Changes

- 7998676: Add default-off organization subscription checkout, paid-invoice plan synchronization, immediate paid upgrades, period-end changes/cancellation, and hosted portal endpoints with typed SDK methods. Serialize Stripe customer creation across billing entry points and recover duplicate subscriptions without treating their payments as prepaid credit purchases.

### Patch Changes

- 2f370c3: Direct database connections now use named prepared statements. Before, every parameterized query was sent unprepared, so it cost two round trips (postgres-js waits for a Describe reply before it can bind) and Postgres parsed and planned it again each time. Pools now prepare by default, except when the URL targets port 6432 (PgBouncer, including Azure Flexible Server's built-in pooler). Set `OPENGENI_DATABASE_PREPARED_STATEMENTS=false` for any other transaction-pooling proxy.
- Updated dependencies [28844d8]
- Updated dependencies [ceaf911]
- Updated dependencies [42caae1]
- Updated dependencies [c594c1d]
- Updated dependencies [7998676]
- Updated dependencies [7998676]
  - @opengeni/contracts@3.4.0
  - @opengeni/codex@3.4.0
  - @opengeni/xai-subscription@3.4.0

## 3.3.0

### Patch Changes

- Updated dependencies [38ac98e]
  - @opengeni/contracts@3.3.0
  - @opengeni/codex@3.3.0
  - @opengeni/xai-subscription@3.3.0

## 3.2.2

### Patch Changes

- 7e50b4a: Add an optional deployment-wide override for margins applied to provider-rate credit charges.
- Updated dependencies [a0c35a1]
  - @opengeni/contracts@3.2.0
  - @opengeni/codex@3.2.0
  - @opengeni/xai-subscription@3.2.0

## 3.1.2

### Patch Changes

- Updated dependencies [17d61c6]
- Updated dependencies [1e67711]
- Updated dependencies [0bdb953]
- Updated dependencies [79af429]
- Updated dependencies [877c70d]
  - @opengeni/contracts@3.1.0
  - @opengeni/codex@3.1.0
  - @opengeni/xai-subscription@3.1.0

## 3.0.0

### Minor Changes

- db3efc5: Sites can now be published to the web. A Site's owner or a workspace admin can give it its own address under the deployment's Sites domain (for example `team-crm-4k9x.opengeni.site`) and choose who can open it: workspace members, invited people who sign in with their email, or anyone, with anonymous visitors as guests. Published Sites keep their Site Data and embedded agent, but their direct tool calls return 403 (tools need a person's session in the console), and only a workspace admin can give the embedded agent workspace tools (guests get them only with `agent.guestTools`). Site code reads the viewer with `site.viewer` and starts sign-in with `site.auth.signIn()`, and no Opengeni credential reaches the Site. Collections gain a guest rule (`none`, `read`, `append`, `own`). Embedded agent use is paid by the organization under a limit profile (free, credits, unlimited or custom) per workspace and per Site. Visitors can report a Site, and managers can take it down and restore it. Breaking: Site HTTP is limited to an explicit operation allowlist (`SITE_OPERATIONS`) in every host, so a console Site that called other API routes through the bridge is now refused; an agent started from a Site page may send workspace API writes only to its tools, its conversations, files and content, and other writes return 403. The SDK adds `getSitePublication`, `updateSitePublication`, `unpublishSite`, `checkSiteHostname`, `takeDownSite`, `restoreSite`, `listSiteAbuseReports`, `updateSiteAbuseReport`, `getSiteLimitProfile`, `updateSiteLimitProfile` and `authorizeSiteViewer`; `ArtifactSandbox` and `SiteView` accept a `viewer`; agents get `site_publication_get`, `site_publication_update` and `site_hostname_check`. Publishing is off until `OPENGENI_SITES_DOMAIN` is set.
- 957f6ee: Sites can have their own SQL database. Where a deployment turns on Cloudflare storage (`OPENGENI_SITES_CLOUDFLARE_STORAGE_ENABLED`, `OPENGENI_SITES_GATEWAY_INTERNAL_ORIGIN` and the gateway secret), a Site's owner can enable a per-Site SQLite database, one Durable Object per Site in the Sites gateway, next to Site Data. Agents define schema migrations and named queries with the new `site_sql_*` tools (`site_sql_inspect`, `site_sql_enable`, `site_sql_migrate`, `site_sql_define_query`, `site_sql_query`, `site_sql_run`, `site_sql_execute`, `site_sql_export`, `site_sql_import`, `site_sql_reset`), and Site code runs those queries with `site.sql.run(name, params)` from `@opengeni/sdk/site`. Sites never send SQL; each query has an audience (`everyone`, `signed_in` or `managers`), and `:viewer` is bound from the verified viewer. Statements are checked against an allowlist (one statement per named query; no ATTACH, VACUUM, extensions or PRAGMA writes; no recursion in named queries; no reserved `_cf_`/`_og_` names, even as string literals; schema changes only through migrations), results are bounded, unique and primary-key violations return `conflict`, and rows read, rows written and storage are metered in `usage_only` mode under the Site's limit profile (`OPENGENI_SITES_SQL_*` settings). Data can always be exported as SQL, CSV or JSON, in pieces with a cursor for large databases (`exportSiteSql` takes `cursor` and `maxBytes` and returns `nextCursor`); export, inspect and dropping a database keep working after the flag is turned off while the gateway stays configured. `signed_in` queries need a viewer signed in as a person, guests' write queries count against the Site's guest write limit, and only Site page calls count toward the monthly caps. An agent started from a Site page gets the page's reach: it cannot manage Site SQL and `site_sql_run` runs only the named queries the page itself could run. Postgres keeps the settings, migrations and queries in new FORCE-RLS `site_sql_*` tables so a database can be rebuilt. The SDK client adds `getSiteSql`, `updateSiteSqlSettings`, `migrateSiteSql`, `defineSiteSqlQuery`, `deleteSiteSqlQuery`, `runSiteSqlQuery`, `querySiteSql`, `executeSiteSql`, `inspectSiteSql`, `exportSiteSql`, `importSiteSql` and `resetSiteSql`. Without the settings nothing changes.
- 6339cec: Published Site limits now follow the viewer. Workspace members have no Site caps, only the flood brakes, and keep the embedded agent even when it is off for everyone else. Invited and signed-in people share one Site spend limit ($10 a month by default, or a daily limit) with an optional per-person limit; guests also meet the bot guards (20 conversations per visitor per day, 500 per Site per day, 50 turns and $1 per conversation). Workspace tools reach only members who may use connections, and outsiders never get a subscription-billed model: they use the workspace's credit-billed default or are refused. Sites also meter platform usage (gateway requests, Site SQL rows read and written, stored bytes) against a monthly workspace allowance with overage prices, in `usage_only`, `shadow` or `credits` billing mode, and a deployment-wide monthly spend brake an operator can lift with `scripts/operator/site-platform-brake.ts`. Managers see what each audience can use, readiness warnings with one-click fixes and a View as visitor preview; Site code reads `site.capabilities`. The SDK adds `applySitePublicationFix` and `getSitePlatformUsage`, and agents get `site_publication_apply_fix`.

  Breaking: `agent.guestTools` is accepted but ignored. On published hosts, `not_available_for_viewer` (with the feature name) replaces `site_agents_unavailable`, `site_tools_unavailable` and audience-only Site Data and Site SQL forbidden errors. `details.legacyCode` retains the earlier code for migration; clients must explicitly adopt the new code or read that alias. Ownership refusals keep their own code. `effectiveLimits` now describes non-member limits, never a member's budget. The `free` profile is now `standard` (`free` remains an accepted alias). Limits follow the viewer. These immediate user-directed semantic changes are recorded in the API compatibility exception log, not claimed as a 90-day transition or security exception.

  Migration 0790 adds platform metering, spend windows and verified conversation viewer emails. Migration 0791 is a no-write compatibility checkpoint: legacy stored kinds and overrides stay readable by old releases, with no locked backfill. New writers store standard as free. Request-time normalization ignores old-free defaults in unmarked custom overrides and preserves other owner values; new explicit overrides carry an internal version marker so intentional old-default values are preserved. Existing Sites and old-pod writes pick up the new defaults without republishing. See `docs/published-sites.md` for the exact values and compatibility mapping.

  Members receive no Site budget or session usage-limit stamp. Every published-host conversation gets its own Site Data tools, viewer-bound Site SQL named queries when enabled, and member-only read-only SQL, never management tools. Site agents have no sandbox; publication settings expose no sandbox opt-in. Console-frame tools are narrowed per tool name. Non-member models are explicit and existing subscription conversations are refused. A configurable $0.25 per-turn reservation avoids consuming entire conversation caps; reservation contention returns retryable 429 `site_budget_busy`. React renders audience, budget and platform-brake refusals inline.

  Migration 0790 also adds nullable pending-admission tokens. Funding stays reserved across dispatch, and enqueue transactions verify the token. Crash/unknown-outcome recovery revokes delayed requests and reconciles the locked canonical queue before refunding; neither an idle label nor a timeout can double-allocate funds.

  Keyed Site Start retries also repair sessions whose shell committed but whose first turn did not. Repair reuses the original prompt/model, acquires fresh funding without duplicating conversation or turn counts, and invokes the existing core initialization path.

  Platform usage excludes model spend and defaults to metering only. Site SQL has no monthly row quotas by default and 5 GiB storage per Site. Publishing can return 402 `site_platform_quota_exhausted` only in credits mode and 503 `site_platform_brake_engaged` while the global brake is engaged. The `OPENGENI_SITES_FREE_*` agent settings are deprecated fallbacks for `OPENGENI_SITES_AGENT_*` and `OPENGENI_SITES_GUEST_*` settings.

### Patch Changes

- Updated dependencies [501bb83]
- Updated dependencies [2077293]
- Updated dependencies [db3efc5]
- Updated dependencies [957f6ee]
- Updated dependencies [6339cec]
- Updated dependencies [37169cd]
- Updated dependencies [d367818]
  - @opengeni/contracts@3.0.0
  - @opengeni/codex@3.0.0
  - @opengeni/xai-subscription@3.0.0

## 2.0.1

### Patch Changes

- Updated dependencies [2ea5f7b]
  - @opengeni/contracts@2.0.1
  - @opengeni/codex@2.0.1
  - @opengeni/xai-subscription@2.0.1

## 2.0.0

### Minor Changes

- 945c247: Add `@opengeni/vaults-onepassword`, a 1Password service-account vault provider on the pinned `@1password/sdk` 0.5.0: live value reads with a per-attempt cache, a metadata mirror, two-way item writes (generated passwords and TOTP), archive, managed-vault creation, error mapping and a plan-aware request quota. Embedders can supply their own password manager as `connectionCredentials.vaultProvider`, linked as vaults with `source: "host"`. `OPENGENI_ONEPASSWORD_FAKE_TOKENS` enables fake 1Password tokens for local development and is refused by the managed runtime.
- 3a4a435: Organization privacy settings: owners and admins choose whether new chats and schedules start as Workspace or Only me, and whether admins see Only me schedule summaries. Deployment settings can turn Only me off, require the Workspace default, or require admin summaries, and organizations cannot widen past them.
- 11779ba: Add optional per-task usage limits. A root session can carry a limit in USD micros of API-equivalent model usage (the pre-margin provider list-price estimate) shared by all of its child agents. New model requests are refused once recorded usage reaches it; requests already running finish, so usage can go above it. Set it with `usageLimitMicros` on create or `setSessionUsageLimit`, read it with `getSessionUsageLimit`; both verify the server's echo. A reached limit is a typed `session_usage_limit_reached` refusal and a `segmentLimit: "session_usage_limit"` stop, never a credits error. New producers are gated by `OPENGENI_SESSION_USAGE_LIMITS_ENABLED` (default off); persisted limits are always enforced.
- 844c089: Sites can now save data. Every published Site gets persistent collections of JSON records and files that survive new versions: Site code uses `site.data` (list, get, insert, put, patch with conflict detection, delete, increment, count, batch) and `site.files` (upload, list, url, delete) from `createOpenGeniSiteClient()`, with no credentials in the Site. Each collection's access mode decides what viewers may do (shared, shared read, per viewer, append only), enforced by the server; the Site page itself always acts as a viewer, and an Only me Site's data stays its owner's. Agents and scheduled tasks manage data with new `site_data_*` and `site_files_*` tools, and the Site page has a Data tab for the people who manage the Site. Quotas, write limits, per-Site and per-workspace limits on schema-checking time, and usage metering (usage only, no charge yet) apply. Hosts opt in by giving `createSiteToolBridge` a pinned Site and `fetchResponse`; older hosts report `site_data_unsupported`.
- 7bf1a02: Add per-workspace, exact-model compaction preferences with atomic independent
  reset, shared effective-limit projection and a discoverable Models settings page.
  Add the verified native Haiku 5.5 profile with a 95k compaction default and tiered
  comparison pricing. Keep request-byte safety independent of token preferences.

### Patch Changes

- dbb2cb6: Connected Machines now update to their channel's promoted agent build without anyone clicking "Update now". Each live machine behind its promoted build is asked to update from its next heartbeat. The agent applies the update only at an idle point, so running work is never interrupted. An older agent that postpones because it is busy is asked again every 10 minutes, an unanswered request is re-sent after 10 minutes, and other retryable failures are retried hourly. Non-retryable failures, rollbacks to an older build, and Macs that need the whole-app installer still need an explicit request. Set `OPENGENI_AGENT_AUTO_UPDATE=false` to update only on request. "Update now" no longer re-requests the build a machine already runs after an earlier attempt failed.
- e8a3d83: Bound Claude's final serialized request and inline image bytes. Recover a first
  request-size rejection through one durable checkpoint while preserving the
  latest complete input/tool batch, signed thinking, and original history. Keep
  the recovery allowance across attempt restarts and report content-free size
  diagnostics instead of retrying an unchanged oversized request.
- ab1ea00: Connecting a Claude account now adds Claude Opus 5.5, Sonnet 5.5 and Haiku 5.5 by default, instead of starting with no models. This only happens where no Claude model of that kind was ever configured, so existing and trimmed lists are kept. Claude Haiku 5.5 is also offered among the Claude models you can add, and a rolling migration adds it where Claude models are already in use and Haiku 5.5 was never added or removed.
- f5ad69f: Claude models get Anthropic's server-side web search when web search is enabled. Searches, results and citations are kept in history and sent back exactly as Anthropic requires, deferred and paused searches continue correctly, other providers and compaction see readable search facts, and the search tool is part of the stable cached prefix. A cited answer is one reply, a paused turn's context size is its last request, failed searches never wait as pending tool calls, and billed searches are counted.
- 92b6aef: Reviewed Codex GPT-6 models declare runnable structured output (JSON-schema `text.format`, as the Codex CLI's `--output-schema` sends it), so single calls can request `json_schema` on them. A turn accepted before a model's structured output was enabled from the unknown/off declaration stays runnable; agent turns never request structured output. Docs note that the Codex backend ignores sampling and output-length controls.
- 17b262f: Changing a model's default compaction threshold no longer fails turns that were already running. These turns resumed after a deployment and then stopped with "Turn execution policy does not match the current provider definition". The compaction threshold is no longer part of a model's frozen definition, and turns accepted before this change keep running.
- adf96dc: Shell commands in managed sandboxes now honor a model-requested foreground wait up to 4 minutes (was 30 seconds; Connected Machines keep their 30-second background yield), so a long build or test run returns its result in one `exec_command` call instead of repeated empty `write_stdin` polls. A command that printed output and then went quiet still returns after the ordinary 30-second window, and one that ends in an input prompt returns after 2 seconds of silence. `exec_command` also uses a lean non-strict schema that requires only `cmd` and `max_output_tokens`; omitted `login`, `tty` and `yield_time_ms` run as `false`, `false` and `10000`. Both are on by default; set `OPENGENI_EXPERIMENT_CUT_POLLING=false` or `OPENGENI_EXPERIMENT_OUTPUT_COST=false` to disable either.
- aeabfec: Stop failing turns when the deployment's own API is briefly slow. Opengeni's built-in MCP servers (`opengeni`, `files`, `docs`) inherited the MCP client's 5-second default for `initialize` and `tools/list`, so during a rolling restart or a busy period every turn start timed out, and turns exhausted their recovery budget within a few minutes. MCP server configs now accept `setupTimeoutMs`, which bounds only session setup (and the outer connect fence); the built-in servers use 30 seconds. Tool-call timeouts are unchanged.
- ce7b403: Track built-in tool default inheritance independently of connector selection. New sessions and explicit resets follow current workspace defaults on the next attempt, while explicit lists, exclusions, deployment ceilings, capability restrictions, and frozen catalogs remain authoritative. A rolling migration adopts default intent only for older root sessions whose latest retained policy event proves a full reset and still matches their stored selection; ambiguous legacy selections remain pinned.
- c502add: The save before a sandbox's provider deadline is now mandatory. Before, the deadline backstop waited until every background command had received and outlived its stop request, every owner turn had written its quiescence receipt and no sibling session had a recent attempt, and the zero-holder drain waited for every open request. When any of those could not finish, the box died at the provider deadline without being saved. Inside a fixed window before the deadline (the command stop grace, the drain capture budget and two reaper periods, at most the rotation lead) the reaper now saves and stops the box anyway. Only a live turn, viewer, direct request or interaction on the box, or a supervised command, still blocks it. Requests still open on the box are recorded by rolling migration 0676, left out of the saved checkpoint and settled only after the box is stopped. A file being written at that moment can be saved half-written. Enrollment through this path is counted as `opengeni_sandbox_command_containment_total{outcome="forced_deadline_enrolled"}`.
- 72b0312: MCP OAuth always sends providers the short reference `state`, so connecting Stripe and other providers that cap `state` length works on every deployment. `OPENGENI_INTEGRATIONS_OAUTH_SHORT_STATE_ENABLED` is retired: it is ignored with a one-time startup warning and can be removed from deployment configuration.
- 9ffe528: Select native agent 0.1.52 as the default stable installer and update release. Explicit operator version settings remain authoritative.
- c7f468c: Select native agent 0.1.53 as the default stable installer and update release, including macOS screen-control consent discovery before OS permissions are granted. Explicit operator version settings remain authoritative.
- 4435af0: Select native agent 0.1.54 as the default stable installer and update release. It fails page commands on a crashed browser tab promptly with a clear error instead of hanging. Explicit operator version settings remain authoritative.
- 38b1ba1: Use Opengeni in product copy and Slack manifest defaults, add a clearly labeled staging icon, and accept both current and historical Slack installation names without rewriting saved credentials or receipts. Expose the Opengeni chat facade while preserving the existing `OpenGeni` export and public identifiers.
- 1da17d9: The deployment Opper rail now offers Claude Opus 5.5 (EU) (`opper/aws/claude-opus-5-5`, AWS Bedrock eu-north-1, no provider logging) instead of the Gemini 3.8 Flash and Claude Sonnet 4.6 EU starters. Reasoning is runnable (`low` through `max`, default `medium`), image input is enabled, and every Opper request without its own output cap gets the route's `maxOutputTokens`, because Opper otherwise stops at 4,096 tokens, which hidden thinking can use up. Opper streams use a 60-minute keepalive-only progress bound, because hidden thinking sends only keepalives and `max` effort exceeded the default 10 minutes. Billing still uses Opper's reported cost +5%. Workspace and organization custom Opper ids now get runnable reasoning, image input for the Claude and Gemini families, and a Claude output cap; an id that names a configured route inherits that route's definition. New `OPENGENI_MANAGED_MODELS_JSON` replaces the managed Gateway, OpenRouter, and Opper model lists in code catalog mode without a code deploy, using the catalog document's entry schemas. Database catalog mode ignores it.
- 6960770: Opper is a first-class model provider with the same three rails as OpenRouter and Vercel AI Gateway. `OPENGENI_OPPER_API_KEY` adds reviewed EU-pinned `opper/vertexai/gemini-3.8-flash-eu` and `opper/aws/claude-sonnet-4-6-eu` routes billed in Opengeni credits at the exact Opper-reported cost +5% (reviewed list price as fallback); workspace admins can connect their own Opper key (`workspace-opper/…`, billed to their Opper account) and add exact custom Opper ids; organization owners can connect Opper once for every shared workspace (`organization-opper/…`). The SDK adds `listWorkspaceOpperCustomModels`, `createWorkspaceOpperCustomModel`, `deleteWorkspaceOpperCustomModel`, `ModelConnectionAccessKind`, and `"opper"` as an organization model provider kind. Opper management keys (`op-mak-…`) are rejected with an explanation. Deployment catalog documents accept a reviewed `opperModels` list. Host `OPENGENI_MODEL_PROVIDERS_JSON` can no longer use the reserved `opper`, `workspace-opper`, or `organization-opper` provider ids; move a hand-written Opper registry entry to `OPENGENI_OPPER_API_KEY`. Rolling migration `0636_opper_model_providers.sql` widens the provider-kind, lifecycle-fact, and analytics allow-lists.
- 4c73e2e: Claude Opus 5.5 now starts automatic compaction at 300,000 tokens by default, on native Claude connections and the Opper route (previously 800,000). Thresholds a workspace has set for a model are unchanged.
- ce61681: Compare the shared subscription core with the legacy Codex, Claude and SuperGrok
  account selection on every subscription turn. A legacy adapter that issues
  only reads builds the core's placement world from today's tables under the
  turn's own session access, and the worker records content-free metrics: security parity of the
  legacy account, the reference checker's violations of the core's decision,
  would-switch, and the legacy decision inputs. The comparison runs in the
  background (at most two at once per worker), fails open, is bounded by
  `OPENGENI_SUBSCRIPTION_CORE_SHADOW_TIMEOUT_MS` (default 250 ms, at most
  1000 ms), is on by default and can be turned off with
  `OPENGENI_SUBSCRIPTION_CORE_SHADOW_ENABLED=false`. Placement is unchanged; no
  migration is required.
- 51c2be9: Add notification-specific regression coverage for default-following sessions and existing or reusable schedule targets. Verify current defaults reach fresh selections without changing stored pins or already accepted occurrences, and document how to inspect hydrated attempt catalogs. Runtime behavior is unchanged.
- Updated dependencies [fc57bd2]
- Updated dependencies [04ebc42]
- Updated dependencies [e03f1ff]
- Updated dependencies [c2f4153]
- Updated dependencies [de2d721]
- Updated dependencies [055015d]
- Updated dependencies [1ee99c1]
- Updated dependencies [1756cfe]
- Updated dependencies [40e2542]
- Updated dependencies [6861501]
- Updated dependencies [bfed4f1]
- Updated dependencies [4532435]
- Updated dependencies [851cbdc]
- Updated dependencies [d393b9b]
- Updated dependencies [6d5f287]
- Updated dependencies [0eae048]
- Updated dependencies [f96605f]
- Updated dependencies [496ce55]
- Updated dependencies [3822e5f]
- Updated dependencies [3962da3]
- Updated dependencies [c4dd318]
- Updated dependencies [ce7b403]
- Updated dependencies [445baf4]
- Updated dependencies [5b4a738]
- Updated dependencies [334c470]
- Updated dependencies [96d7167]
- Updated dependencies [f7d53b2]
- Updated dependencies [c13d080]
- Updated dependencies [061ae01]
- Updated dependencies [810d1d9]
- Updated dependencies [8e7cb8d]
- Updated dependencies [6313dd8]
- Updated dependencies [945490f]
- Updated dependencies [8e878ac]
- Updated dependencies [9701372]
- Updated dependencies [bc40348]
- Updated dependencies [5eb1c32]
- Updated dependencies [da01634]
- Updated dependencies [ab3306a]
- Updated dependencies [4cb80a9]
- Updated dependencies [eb68b58]
- Updated dependencies [38b1ba1]
- Updated dependencies [6960770]
- Updated dependencies [3426850]
- Updated dependencies [412671a]
- Updated dependencies [63bf721]
- Updated dependencies [3a4a435]
- Updated dependencies [14343e4]
- Updated dependencies [2b8ee21]
- Updated dependencies [71c42bf]
- Updated dependencies [a390b9e]
- Updated dependencies [6861501]
- Updated dependencies [a81a567]
- Updated dependencies [6861501]
- Updated dependencies [6861501]
- Updated dependencies [322f26c]
- Updated dependencies [945c247]
- Updated dependencies [e8c3557]
- Updated dependencies [5cdfbaa]
- Updated dependencies [5cb6d71]
- Updated dependencies [732a788]
- Updated dependencies [8cf9e0a]
- Updated dependencies [726bdc1]
- Updated dependencies [11779ba]
- Updated dependencies [66b3026]
- Updated dependencies [844c089]
- Updated dependencies [7ce535f]
- Updated dependencies [35fb6fd]
- Updated dependencies [35fb6fd]
- Updated dependencies [9975001]
- Updated dependencies [7bf1a02]
- Updated dependencies [a13bf1a]
- Updated dependencies [a91718c]
  - @opengeni/contracts@2.0.0
  - @opengeni/codex@2.0.0
  - @opengeni/xai-subscription@2.0.0

## 1.4.4

### Patch Changes

- Updated dependencies [6384dbd]
  - @opengeni/contracts@1.4.4
  - @opengeni/codex@1.4.4
  - @opengeni/xai-subscription@1.4.4

## 1.4.3

### Patch Changes

- 1a05862: A model stream that stalls mid-response no longer leaves a turn `running` indefinitely. Generic OpenAI-compatible streams (built-in OpenAI/Azure and registry chat/responses providers) now fail after 5 minutes without a response byte, or 10 minutes of keepalive-only traffic without model progress, measured only while the consumer is waiting. Both reset on activity and are configurable (`OPENGENI_MODEL_STREAM_IDLE_TIMEOUT_MS`, `OPENGENI_MODEL_STREAM_PROGRESS_TIMEOUT_MS`, or per registry provider `streamIdleTimeoutMs` / `streamProgressTimeoutMs`). The stall, and a fetch-layer "The operation timed out." error, now classify as retryable provider failures, so the same turn recovers within the existing finite five-attempt budget instead of failing terminally.
  - @opengeni/codex@1.4.3
  - @opengeni/contracts@1.4.3
  - @opengeni/xai-subscription@1.4.3

## 1.4.2

### Patch Changes

- @opengeni/codex@1.4.2
- @opengeni/contracts@1.4.2
- @opengeni/xai-subscription@1.4.2

## 1.4.1

### Patch Changes

- 9145bad: Connector catalogs no longer offer connectors that cannot connect on the current deployment. Some providers refuse OAuth self-registration (Asana, HubSpot, Front, Box, Dropbox, Canva, Vercel, and others). When the deployment has no operator-registered OAuth client for such a provider, the catalog reports `runtime.operatorOAuthClient.configured: false` and connector discovery hides the row. Rows that are already connected stay visible.
- Updated dependencies [9145bad]
- Updated dependencies [f290348]
  - @opengeni/contracts@1.4.1
  - @opengeni/codex@1.4.1
  - @opengeni/xai-subscription@1.4.1

## 1.4.0

### Minor Changes

- 664eabf: Stop offering features whose backend this deployment does not run. The new `OPENGENI_ARTIFACT_MATERIALIZER_DEPLOYED` setting (default `false`; Helm sets it from `artifactMaterializer.enabled`) removes `editable_artifact_export` and `editable_artifact_export_status` from the first-party tool ceiling when no materializer drains export jobs, and an explicit session request for them is dropped rather than rejected. The Gmail bridge offers `watch_mailbox` only when `OPENGENI_GMAIL_WATCH_TOPIC_NAME` is set.
- 673bb53: Add provider-agnostic web search. When a deployment names a search provider (TinyFish, Exa, Tavily, Firecrawl, Brave, Jina, or self-hosted SearXNG), models without hosted search receive `web_search` and `web_fetch` tools; hosted search stays the default where it exists, and `replace` mode can swap it. Priced calls are credit-billed at provider cost plus 5%. Off until configured.

### Patch Changes

- 2a65d6e: Turning on hosted web search for an existing model no longer fails turns accepted under the old definition. An accepted turn whose digest matches the current model with `capabilities.hostedTools.webSearch` set back to `{ upstream: "unknown", runnable: false }` still verifies, and it keeps running without the tool; the next accepted turn gets web search. New export: `configuredModelForAcceptedTurnExecutionPolicy`. Turning web search off and every other definition change still fail closed.
- Updated dependencies [bd9521c]
- Updated dependencies [08ce841]
- Updated dependencies [673bb53]
  - @opengeni/contracts@1.4.0
  - @opengeni/codex@1.4.0
  - @opengeni/xai-subscription@1.4.0

## 1.3.0

### Patch Changes

- Updated dependencies [178b5ae]
- Updated dependencies [414d416]
  - @opengeni/contracts@1.3.0
  - @opengeni/codex@1.3.0
  - @opengeni/xai-subscription@1.3.0

## 1.2.0

### Minor Changes

- d870f32: Support model-scoped signup and coupon credits with a shared operator default and
  per-offer overrides. Update coverage at runtime, spend eligible promotions before
  general credits, and preserve allocation and retry accounting. Keep scoped coupon
  redemption separate from paid top-ups. Show credit funding in model selection and
  current coverage on demand in billing. Legacy unrestricted grants stay unrestricted.

### Patch Changes

- 21c8904: Support optional HTTPS model catalog logos with safe image fallbacks, and declare the item type of the SDK filesystem function tool's command tuple.
- Updated dependencies [21c8904]
- Updated dependencies [d870f32]
  - @opengeni/contracts@1.2.0
  - @opengeni/codex@1.2.0
  - @opengeni/xai-subscription@1.2.0

## 1.1.0

### Patch Changes

- 4cd01cd: Every organization is now session-tenancy activated (rolling migration 0611): private ("Only me") sessions, visibility changes, forks, and personal-resource grants no longer require a per-organization activation receipt, and the owner/admin Only-me setting defaults to enabled when an organization has never changed it (owners and admins can still turn it off). `OPENGENI_ORGANIZATION_TENANCY_CANONICAL_ACTIVATION_ENABLED` and `Settings.organizationTenancyCanonicalActivationEnabled` are retired (the variable is accepted and ignored with a warning), the runtime posture no longer has an activation startup interlock, and the `db:activate-session-tenancy` operator command is removed.
- Updated dependencies [5fd6c55]
- Updated dependencies [c600e3a]
- Updated dependencies [411b3b5]
- Updated dependencies [208dec1]
  - @opengeni/contracts@1.1.0
  - @opengeni/codex@1.1.0
  - @opengeni/xai-subscription@1.1.0

## 1.0.2

### Patch Changes

- Updated dependencies [4476ca7]
- Updated dependencies [e16aa17]
  - @opengeni/contracts@1.0.1
  - @opengeni/codex@1.0.1
  - @opengeni/xai-subscription@1.0.1

## 1.0.0

### Major Changes

- Reset package versioning: every published `@opengeni/*` package now releases together at one shared version, starting at 1.0.0. Install all `@opengeni` packages at the same version. Earlier versions are retired.

## 3.4.0

### Minor Changes

- a651f55: Complete the reviewed Gmail tool surface under the existing OAuth scopes: exact attachment and original message downloads, individual message search, draft updates/deletion, label lifecycle, atomic and batch organization, trash/restore, imports, history, optional operator-configured watches and settings reads. Bind draft sends and workspace-file attachment inputs to reviewed hashes, preserve MIME metadata and report bounded body projections explicitly.
- 746464c: Add a launch-load safety switch that pauses new managed account sign-ups without affecting existing users. Rolling migration 0585 adds an append-only, operator-only runtime switch (`set_managed_auth_new_signups_enabled`, read by the API on every sign-up decision, so a flip applies to the next request with no restart), and `OPENGENI_MANAGED_AUTH_NEW_SIGNUPS_ENABLED=false` remains the deployment ceiling. While paused, email sign-up returns `403` with code `NEW_SIGNUPS_PAUSED` and Google/GitHub refuse unknown provider accounts with `error=signup_disabled`; sign-in, sessions, password reset, email verification, and invitation-bound account setup keep working. The managed-session client config gains an additive `newSignupsEnabled` field (absent means `true`), `@opengeni/contracts` exports `MANAGED_AUTH_NEW_SIGNUPS_PAUSED_CODE`, `@opengeni/db` exports `readManagedAuthNewSignupsSwitch`, and the control worker publishes `opengeni_managed_auth_new_signups_runtime_enabled`.

### Patch Changes

- aa41b15: Use hosted Atlassian MCP for Jira and Confluence agent access. Retire native API tools and Knowledge sync admission while preserving historical wire types, encrypted grants, imported Documents and cleanup paths. Existing native schedules no longer fetch provider content; pending authorization attempts settle without exchanging a native grant. Google Drive integration is unchanged.
- af57cf9: Use canonical ComputerSession frames and actions for screen and window viewers. Preserve the painted frame fence, reflect authorized human input availability, and enforce human sandbox input policy on each action while retaining separate agent tool authority. Older controllers keep frame viewing behind an encrypted proxy without receiving RFB input grants.

  App-only viewers require an explicit current input posture before enabling mutations. Refresh rechecks permission without starting a stream or native action, and physical machine screen-control consent remains separate from viewing.

- 8ce490f: Support multiple Claude subscription accounts with shared workspace, organization and owning-user account controls, verified browser sign-in profiles, usage windows, exact credential leases and quota-aware rotation. Preserve accepted work during capacity waits and recovery. Upgrade existing encrypted subscription credentials through the documented maintenance migration before starting matching runtime binaries.
- fa0a9ef: Allow `OPENGENI_SANDBOX_IDLE_COMMAND_CONTAINMENT_MS=0` to explicitly disable new idle-command containment. Preserve the existing unset and positive-window behavior, provider-deadline containment, and already enrolled drains.
- 6cdc0aa: Agent configuration is always on. The `OPENGENI_AGENT_CONFIG_ADMISSION_ENABLED` and `OPENGENI_AGENT_CONFIG_DEFAULT_FOR_NEW_SESSIONS` settings are removed: `agent` is admitted on every surface, and a top-level session that omits it resolves to the workspace default or `{ capabilities: "all" }`. The client config still reports `agentConfig.enabled` and `defaultForNewSessions` (deprecated, always `true`).
- b32b5f6: Fill verified GPT-6.1 Sol, Grok 4.5–4.7, and native Claude comparison-only list-price schedules. Keep the original debit-default table unchanged and gate new rates by trusted provider routes, including bare models. Preserve native and Gateway tier boundaries separately without changing external payer classification, debit authority, or accepted model definitions.

  Add forward-only list-cost class snapshots with explicit provenance, observed counters, native Claude TTL rates, and disclosed latency rounding. Add an explicitly approximate historical class allocator that uses current class rates only as weights and preserves each stored list total exactly. Missing historical prices or class counters remain null; no historical total repricing or charged-class attribution is inferred.

- 8323e90: Run Slack account MCP tools through a reviewed Web API bridge while preserving OAuth, exact account authority, and tool approvals. Add scope-aware discovery and shared app/workspace request quotas for unlisted pilots. Preserve bot reaction and message tasks under throttled optional context, and remove unavailable generic Real-time Search.

  Migration 0597 requires stopped application processes and matching role provisioning before starting this release.

- Updated dependencies [aa41b15]
- Updated dependencies [af57cf9]
- Updated dependencies [8ce490f]
- Updated dependencies [692a1f5]
- Updated dependencies [e0d4bd4]
- Updated dependencies [c7c09fd]
- Updated dependencies [2f09c54]
- Updated dependencies [303ed6c]
- Updated dependencies [9ca494c]
- Updated dependencies [3395acc]
- Updated dependencies [18216d2]
- Updated dependencies [746464c]
- Updated dependencies [6cdc0aa]
- Updated dependencies [0fba21e]
- Updated dependencies [97d4f07]
- Updated dependencies [14e95e9]
- Updated dependencies [8323e90]
  - @opengeni/contracts@5.8.0
  - @opengeni/codex@0.2.33
  - @opengeni/xai-subscription@0.1.6

## 3.3.0

### Minor Changes

- 70af8bb: Fence subscription lease renewal against expired ownership under lock contention. Share account selection and worker lease deadlines between subscription providers. Preserve Claude model-specific quota evidence and exact dispatched-token identity through concurrent responses, refreshes and delayed finalization.

### Patch Changes

- 76ff363: Support workspace OpenAI and Azure OpenAI API keys with provider verification, isolated encrypted credentials, and externally billed model selection. Add the optional model verification flag to connection creation and preserve shell cancellation on macOS local sandboxes.
- 4a63d4f: A Modal box kept warm only by legacy background commands (a dev server, a command whose large output is still draining, a stopped command the provider no longer answers for) is no longer held until the provider deadline kills it uncaptured, which left the session unable to restore. Once every session of the sandbox group has been unused for `OPENGENI_SANDBOX_IDLE_COMMAND_CONTAINMENT_MS` (default 30 minutes; above the idle grace, below the rotation lead, and before an explicit Modal idle timeout), the reaper checkpoints the current workspace excluding exactly those commands, stops the box, and settles the commands `lost` with reason `idle_containment`. The next turn restores the saved workspace. "Unused" comes from durable facts only: no open turn or pending approval or human-input request, no pending quiescence, no `wait_for_input` or unclaimed turn-starting input within the window (counted from the wait deadline and the input creation), no other holder or writer, and the newest turn, holder change and write older than the window. A command the agent is waiting on keeps running until the provider-deadline backstop. That backstop now also captures behind a cancelled, failed or superseded owner without a quiescence receipt, instead of letting the box die uncaptured. Rolling migration 0547 stamps holder changes on the lease and adds a health-independent containment inventory, replacing the separate unobservable-command and stopping-with-provider-errors predicates; pre-0547 workers keep their unchanged inventory. Commands settled by containment, by provider-deadline rotation (`provider_deadline_containment`), by provider loss during that drain, by provider loss seen while routing, or by the operator cold-loss reconciliation now get `session.command.finished` and the agent notice in the same transaction, for example "`bun run dev` was stopped because nobody used this session for 30 minutes and nothing was waiting on it; the workspace was saved. Restart it if you still need it." Previously those settlements were silent. Supervised commands keep their own proof gate. The reaper exports `opengeni_sandbox_command_containment_total{outcome}`.
- 91cc03e: Correct native Claude model effort levels and defaults, apply per-model context
  and output limits, and preserve terminal provider rejections and prompt stream
  cancellation.
- Updated dependencies [12ef019]
- Updated dependencies [45e1b4f]
- Updated dependencies [da4ba6f]
- Updated dependencies [697263e]
- Updated dependencies [56584f9]
- Updated dependencies [31e3771]
- Updated dependencies [76ff363]
- Updated dependencies [d2fe11d]
- Updated dependencies [cbb3e36]
- Updated dependencies [479ec20]
- Updated dependencies [70af8bb]
- Updated dependencies [3a921bf]
  - @opengeni/contracts@5.7.0
  - @opengeni/codex@0.2.32

## 3.2.1

### Patch Changes

- Updated dependencies [e5b0123]
- Updated dependencies [4762e1a]
  - @opengeni/contracts@5.6.0
  - @opengeni/codex@0.2.31

## 3.2.0

### Minor Changes

- f874217: Make browser sign-in the default Claude subscription connection flow, with profile access for current usage/reset times and encrypted automatic token renewal. Reuse native workspace/organization connection ownership and access policy, bind one-use PKCE attempts to the human/browser/current generation, and preserve original model-request bindings across token renewal. Keep inference-only setup tokens as a clearly labelled fallback, and send JSON for browser usage-refresh mutations.

### Patch Changes

- Updated dependencies [a6ff780]
- Updated dependencies [0bbe2e7]
- Updated dependencies [45d1301]
- Updated dependencies [45d1301]
- Updated dependencies [04640d1]
- Updated dependencies [fd5fb34]
- Updated dependencies [b45621d]
- Updated dependencies [45d1301]
- Updated dependencies [f874217]
- Updated dependencies [45d1301]
- Updated dependencies [0bbe2e7]
- Updated dependencies [3545ca3]
- Updated dependencies [45d1301]
- Updated dependencies [0bbe2e7]
- Updated dependencies [0bbe2e7]
- Updated dependencies [45d1301]
- Updated dependencies [5b48f00]
- Updated dependencies [5b48f00]
- Updated dependencies [5b48f00]
- Updated dependencies [6a97313]
  - @opengeni/contracts@5.5.0
  - @opengeni/codex@0.2.30
  - @opengeni/xai-subscription@0.1.5

## 3.1.1

### Patch Changes

- aad6598: Claude subscription setup and replacement require only the setup token. Observe
  provider usage and reset windows from ordinary model responses, including quota
  errors, and expose scoped cached reads and authorized refreshes. Preserve the last
  reading when inference-only tokens cannot use the separate usage endpoint; fence
  cached readings against credential replacement and revocation.
- b591ea1: Support native Claude Messages with separate encrypted Anthropic API-key and Claude subscription setup-token connections, workspace access policies, streaming tools and thinking, prompt caching and usage accounting. Add connection UI and payment-source labels. Migration 0544 expands organization connection kinds and lifecycle validation.

  Pin the Claude subscription client identity headers, persist account/device metadata with encrypted credentials, and add request-scoped attribution. Existing token-only connections require replacement with identity metadata. The captured billing checksum remains unverified and is not replayed.

  Preserve Claude session identity across worker turns and recovery while keeping prompt lineage scoped to each run.

  Admit organization Claude models through session creation and lock their correct connection kind. Preserve Claude provider labels in the client catalog. Project initial system/developer instructions into Anthropic’s top-level system field so full agent sessions with skill instructions execute successfully.

  Polish Claude setup with local settings import, full-page token renewal, named model choices, provider marks, accurate subscription payment labels, and workspace discovery of organization-owned connections.

  Support workspace-owned Claude credentials, model generations, access controls and setup/account screens alongside organization connections. Migration 0545 expands workspace custom-model provider kinds. Gate Claude subscriptions behind OPENGENI_CLAUDE_SUBSCRIPTION_ENABLED (default off), leaving Anthropic API keys and other providers unchanged.

- 126a395: Make agent effort proportional to the request. The operational contract now asks for a direct answer with minimal tool use on simple asks, reuse of the earlier approach on repeat asks, one-sentence progress updates without a forced opening update, answer-first final responses, answers from web or published sources that are short but not partial (the best-supported finding, figures in the user's terms, and a source link beside each study or figure), and reading each Skill once without announcing it. A question asked mid-run gets an answer instead of restarting work; while work is still in flight the agent answers in one or two sentences in the user's terms, naming a blocker only when the user must act on it, and registers the wait again with the earlier reason and remaining time, even with an active goal, so its result still resumes the agent without pushing back a timed recheck, and a question alone no longer resumes a paused goal. Answers stay in chat by default; a document Artifact is created only when the user asks for one or the deliverable is large or meant to be kept or shared, and a session no longer creates a goal only to declare a document. The default persona is a general assistant; it works on a branch with a pull request only when the repository has a remote and git provider credentials, and otherwise leaves changes in the working tree without branch or pull request talk unless the user asks, saying only that the changes are not pushed when the repository has a remote, and the Sites and visualize Skill descriptors apply when the user asks or clearly benefits.
- 2088678: Support an optional exact email allowlist for native human account admission.
- Updated dependencies [01f50bf]
- Updated dependencies [3f9c757]
- Updated dependencies [378327b]
- Updated dependencies [872391f]
- Updated dependencies [aad6598]
- Updated dependencies [6146167]
- Updated dependencies [8019cac]
- Updated dependencies [e14db2a]
- Updated dependencies [e917ce3]
- Updated dependencies [3f9c757]
- Updated dependencies [9732749]
- Updated dependencies [6f28afd]
- Updated dependencies [a6854a7]
- Updated dependencies [b591ea1]
- Updated dependencies [a82657f]
- Updated dependencies [cabfc5e]
- Updated dependencies [8669490]
- Updated dependencies [7a08660]
- Updated dependencies [57f030c]
- Updated dependencies [3f9c757]
- Updated dependencies [3f9c757]
- Updated dependencies [f986809]
- Updated dependencies [1ea4c69]
- Updated dependencies [11151c6]
- Updated dependencies [30414a0]
- Updated dependencies [514f8ea]
- Updated dependencies [b28d5fa]
- Updated dependencies [e193b13]
- Updated dependencies [14990d0]
- Updated dependencies [bcd9988]
- Updated dependencies [d1f4724]
  - @opengeni/contracts@5.4.0
  - @opengeni/codex@0.2.29

## 3.1.0

### Minor Changes

- 585f2c1: Add an operator-disabled ephemeral Chromium BrowserSession mode for disposable sandbox verification. Explicit requests use isolated browser contexts within a trusted actor and placement partition, preserve existing private-profile defaults, and become terminal after shared process loss instead of silently recreating or replaying work.

### Patch Changes

- 74e0dfb: Refresh the default Modal desktop image to the verified publication supporting
  viewport actions and focused DOM reads. Report exact legacy controller schema
  and route mismatches as unsupported controller features without replaying browser
  actions or restarting live sessions.
- Updated dependencies [1842911]
- Updated dependencies [585f2c1]
- Updated dependencies [ec707de]
- Updated dependencies [3aab8f9]
  - @opengeni/contracts@5.3.0
  - @opengeni/codex@0.2.28

## 3.0.0

### Major Changes

- f48191e: Key managed sign-in, sign-up, verification, and password-reset rate limits, the address recorded on auth sessions, and every other API abuse quota on one trusted request source address, with IPv6 clients keyed on their /64. Managed auth adds explicit per-client-address limits and two-tier per-email throttles (per email and address, then per email), the browser session-set sign-in returns `Retry-After` on a per-email refusal, and the managed-auth database pool keeps serving when the server closes its connections instead of crashing the API.

  Breaking: `OPENGENI_API_TRUSTED_PROXY_HOPS` (optionally narrowed by `OPENGENI_API_TRUSTED_PROXY_CIDRS`) replaces `OPENGENI_MCP_OAUTH_TRUSTED_PROXY_HOPS` and `Settings.mcpOauthTrustedProxyHops` is now `Settings.apiTrustedProxyHops`. API startup and runtime-artifact generation fail while the old variable is set to anything but `0`; rename it. Managed deployments behind a proxy must now set `OPENGENI_API_TRUSTED_PROXY_HOPS`: Better Auth previously read a single-value `X-Forwarded-For` by default and now ignores forwarding headers unless the hop count is declared, so without it every user shares the proxy's address and its sign-in and sign-up limits.

### Minor Changes

- b6d65a1: Add `OPENGENI_API_METRICS_PORT`. When it is set, the API serves `GET /metrics` only on that dedicated internal listener and never on the public API port, so an ingress that forwards every path to the API cannot publish Prometheus metrics. The listener applies the same deployment-key rules as before. Leaving it unset keeps the existing single-port behavior. The Helm chart now sets it by default (`api.metricsPort: 9464`). Upgrade note: on a cluster that enforces NetworkPolicy, only the bundled collector and `networkPolicy.monitoring` reach that port, so set `networkPolicy.monitoring` for any other Prometheus that scrapes the API. Managed-auth email verification now signs the user in on the first successful link click in the default `legacy` session-set mode, and every verification email tells a recipient who did not sign up to ignore it.
- 1a427e0: Add the optional Jev-backed `code_search` agent tool. It finds where something is implemented, configured or decided in the workspace in one call and returns verbatim, line-numbered passages with a coverage status. It is controlled by `OPENGENI_CODE_SEARCH_MODE` (`off` by default, `opt_in`, `default_on`, or `experiment` for a fixed per-session half), the `OPENGENI_JEV_*` settings, and a per-workspace `codeSearchEnabled` setting (`null` follows the deployment). Each session freezes its decision when it is created (`sessions.code_search_enabled`, rolling migration 0520, exposed as `codeSearchEnabled` on the session), and children keep their parent's, so later setting changes never add the tool to a running session's cached prompt; only the deployment switch-off and a workspace Off, and undoing them, reach running sessions. Each call records Jev usage per workspace. The Jev key stays on the server (API and worker processes) and never reaches a sandbox or Connected Machine, which only run allowlisted read-only ripgrep and file reads. Windows Connected Machines do not get the tool. `tool_search` now lists every tool the query names exactly before BM25 results.
- d582db0: Guard the unauthenticated local development API against browser attacks. In `local` access mode with `OPENGENI_ENVIRONMENT=local`, the API now answers only requests whose `Host` names this computer, which blocks DNS rebinding: loopback and the hosts of `OPENGENI_WEB_BASE_URL`, `OPENGENI_PUBLIC_BASE_URL`, `OPENGENI_GITHUB_APP_MANIFEST_BASE_URL`, and the new `OPENGENI_LOCAL_ALLOWED_ORIGINS` for browsers, plus sandbox-only names (`host.docker.internal` with the Docker sandbox, and the hosts of `OPENGENI_MCP_URL` and `OPENGENI_MCP_INTERNAL_URL`) that serve only the Codemode, first-party MCP, and Git broker routes and refuse browser requests. Refused requests are logged once per distinct `Host` or `Origin`. Browser requests are accepted only from the configured web origin, the API's own address, or an exact origin listed in `OPENGENI_LOCAL_ALLOWED_ORIGINS`; any other `Origin` gets 403, and local mode no longer answers with wildcard CORS. Requests without an `Origin` (the SDK, servers, sandbox callbacks) are unaffected. Managed and configured access modes, and local access mode under any other `OPENGENI_ENVIRONMENT`, are unchanged.

### Patch Changes

- 084616e: Advertise the product documentation the web console links from its Help menu.
  `ClientConfig` gains an optional `documentationUrl` field (an absolute http(s)
  URL, or `null` when the deployment hides the link) served by
  `/v1/config/client`, and `@opengeni/contracts` exports
  `DEFAULT_OPENGENI_DOCUMENTATION_URL`. Operators set it with the new
  `OPENGENI_DOCUMENTATION_URL` setting: unset means `https://docs.opengeni.ai`,
  `none` hides the link, and any other value fails startup. An absent
  field means a server that predates it, so clients show no link.
- 48a8774: Generate automatic session titles on chat-completions providers, such as OpenRouter connections, through one direct request outside the agent runner instead of a runner-only traced call that always failed. Routes without a resolved provider client now take the same direct path. The title request uses the model's lowest runnable reasoning effort and a larger output budget, a response stopped by the output limit keeps only whole words, and inline `<think>` reasoning before the answer is dropped. Automatic titles no longer keep a dangling closing quote or markdown mark from a wrapped title such as `"Pod Crash Debugging"` or `**Pod Crash Debugging**`. The managed OpenRouter free route (`isManagedOpenRouterFreeRoute`: the deployment-funded OpenRouter provider serving a `:free` variant) sends no title request, because it would spend the deployment key's shared per-minute and per-day request limits that users' turns need; those sessions keep the prompt preview until a turn on another route titles them.
- Updated dependencies [084616e]
- Updated dependencies [1a427e0]
- Updated dependencies [6eb431b]
- Updated dependencies [48a8774]
- Updated dependencies [e422b62]
- Updated dependencies [bd365b7]
  - @opengeni/contracts@5.2.0
  - @opengeni/codex@0.2.27

## 2.1.1

### Patch Changes

- 31cf6ac: Preserve accepted Codex Astra turns across the implicit prompt-caching metadata
  rollout. Recover typed model-definition setup mismatches with bounded same-turn
  retries and truthful failure diagnostics, without changing accepted model authority
  or replaying completed external work.
- c41aecd: Use the Codex subscription's 272K context limits for GPT-6 models instead of the direct API limits.
- Updated dependencies [23f4717]
- Updated dependencies [d0b5efd]
  - @opengeni/contracts@5.1.1
  - @opengeni/codex@0.2.26

## 2.1.0

### Minor Changes

- a11d810: Support explicit database Codex model membership and capabilities while preserving existing subscription credential and policy boundaries.
- a11d810: Allow Codex catalog entries to retire from new selection while retaining exact already-accepted execution under unchanged live authorization checks.

### Patch Changes

- 793a6c9: Use the Codex subscription's 272K context limits for GPT-6 models instead of the direct API limits.
- ab3adb3: Allow provider-only database model catalogs with an explicit valid default and no dummy built-in models, preserving executable-default and retirement validation.
- 90e089a: Add a rollout-gated short MCP OAuth state that stores encrypted, time-limited callback context in Postgres. Preserve legacy in-flight callbacks and one-use replay protection.
- Updated dependencies [a642885]
- Updated dependencies [d92af11]
- Updated dependencies [f60ca2b]
- Updated dependencies [86c710a]
- Updated dependencies [2f8bc58]
  - @opengeni/codex@0.2.25
  - @opengeni/contracts@5.1.0

## 2.0.0

### Major Changes

- 1bfb6a4: Remove Packs and their Workflow templates from the application, public clients,
  runtime, and active database schema. Plugins, Skills, Connections, sandbox
  environments, Knowledge, scheduled tasks, and event automations remain independent.

  PR Review now has its own setup authority and fixed automation template. Generic
  automation routes cannot mutate review-owned sources or triggers. The API contract
  revision changes; deploy matching server and client versions together.

  Migration 0482 is a destructive maintenance cutover: drain all API and worker
  database clients, settle Pack-related operations and queued Pack automation work,
  then apply migrations and provision roles before starting only matching binaries.
  It removes Pack data without a compatibility layer or data-preservation migration.
  Historical events mixing Pack and independent automation work block the cutover
  for explicit operator resolution; independent execution history is never silently deleted.
  Customized, shared, and re-scoped Skills, Connections, and session history are
  preserved; source-only Skills lose their active distribution owner.

- c66ba31: Unify interactive and trusted-backend OAuth setup on native workspace connections
  with optional canonical-user ownership, persisted lifecycle bindings, native
  credential refresh, and captured execution authority.

  Remove the superseded host binding, delegation, and credential-resolver API/SDK
  surfaces and runtime configuration. Migrate integrations to ordinary OAuth
  connections before upgrading; retired host selections are rejected rather than
  translated or silently replaced. Apply the matching database migrations and role
  provisioning with the runtime. Historical records remain preserved. See
  `docs/remote-mcp-credentials.md` for the cutover contract.

  Share connection setup, provider identity, loading states, conversation cards,
  composer, and activity surfaces between the console and React SDK. Preserve
  personal-account consent and native sharing authority, and keep interaction-only
  connection and command panels outside the initial session bundle.

### Patch Changes

- c702159: Stop retrying permanent runtime database posture and configuration failures as
  connection errors. Validate local startup prerequisites, prevent overlapping
  launchers from rotating live database credentials, and check database posture
  before building the development sandbox.
- 9d9b94b: Keep the published dependency closure aligned with the updated plugin removal
  contracts. The SDK exposes named removal outcomes and optional preview-token
  confirmation alongside the existing installation-version check.
- f90d628: Add durable native supervision for supported stock Modal non-PTY commands. Retain
  the idle invocation before provider dispatch and user-code release, verify native
  capability on the exact warm instance, persist descendant-quiescence proof
  before supervisor acknowledgment, and fence canonical settlement on provider exit
  plus captured output. Deadline cancellation keeps a monotonic stdin fence without
  cancelling ordinarily adopted background commands. Unsupported and legacy paths
  remain explicit and cannot manufacture supervision proof.
- a6251eb: Add isolated async trace context, parent/link export, bounded trace batching and
  retry health, and opt-in protected failure diagnostics independent of the
  application database. Preserve the public telemetry privacy projection.
- ac006ef: Add opt-in durable GPT-6 Astra reasoning effort updates with a stable request-level baseline, retry fencing, SDK replay, and explicit compaction restoration. Disabled by default pending live backend verification.
- c2b66d5: Parse artifact dispatcher and materializer settings independently from API and agent settings. Preserve database, telemetry, broker, and storage validation without requiring unrelated authentication or sandbox secrets in least-privilege sidecars.
- Updated dependencies [6d0a4de]
- Updated dependencies [c64a94f]
- Updated dependencies [c387603]
- Updated dependencies [1c924ed]
- Updated dependencies [c31a951]
- Updated dependencies [f90d628]
- Updated dependencies [aa09567]
- Updated dependencies [d1ab270]
- Updated dependencies [c8bb974]
- Updated dependencies [3fa175e]
- Updated dependencies [332a02d]
- Updated dependencies [132b945]
- Updated dependencies [779b16b]
- Updated dependencies [1cb688d]
- Updated dependencies [621201d]
- Updated dependencies [f90d628]
- Updated dependencies [ac006ef]
- Updated dependencies [1bfb6a4]
- Updated dependencies [7e2436a]
- Updated dependencies [9d9b94b]
- Updated dependencies [c66ba31]
- Updated dependencies [f7c9169]
- Updated dependencies [0ea365c]
  - @opengeni/contracts@5.0.0
  - @opengeni/codex@0.2.24

## 1.2.2

### Patch Changes

- Updated dependencies [7746251]
- Updated dependencies [85cafd0]
  - @opengeni/contracts@4.1.0

## 1.2.1

### Patch Changes

- 50ac837: Add explicit accepted-turn host binding selection for shared conversations. Capture each participant's exact owner delegation without changing the configured destination or borrowing creator credentials, preserve fixed bindings and scheduled/child live authority checks, and apply session-local server configuration to follow-up selection. Document the supported empty-session then first-text admission flow.
- Updated dependencies [50ac837]
- Updated dependencies [ad9dc2f]
- Updated dependencies [750060c]
- Updated dependencies [da4a85f]
- Updated dependencies [123cf57]
- Updated dependencies [efeaa9c]
  - @opengeni/contracts@4.0.0
  - @opengeni/codex@0.2.23

## 1.2.0

### Minor Changes

- e41027c: Add opt-in MCP operation outcome recovery through a configured read-only provider receipt tool. Persist exact operation identity before dispatch, retain original invocation outcomes separately from late receipts, and revalidate current authority across accepted attempts without replaying mutations. Preserve arbitrary SDK call IDs as correlation rather than replacing UUID operation identity.

  Apply the additive operation-ledger migration and runtime-role provisioning, and upgrade all claim-capable workers to the membership-first lock order before enabling provider mappings. Providers must implement the documented observation contract; unsupported providers and historical operations without captured authority are not automatically recoverable.

### Patch Changes

- Updated dependencies [4e2b59d]
- Updated dependencies [488a69b]
- Updated dependencies [935af4e]
- Updated dependencies [d08dbb6]
  - @opengeni/contracts@3.1.0

## 1.1.2

### Patch Changes

- Updated dependencies [e1a50ba]
  - @opengeni/contracts@3.0.2

## 1.1.1

### Patch Changes

- Updated dependencies [6a60a58]
  - @opengeni/contracts@3.0.1

## 1.1.0

### Minor Changes

- cffd21b: Add organization-scoped external users, explicit native identity linking, shared
  white-label Connect flows and Site lifecycle/bridge surfaces. Add opt-in durable
  host-MCP delegation and renewal while preserving simple short-lived credentials,
  existing schedule authority and approval behavior. Share native/embedded device
  polling and setup components, and synchronize developer integration Skills with
  the installable Product Integration Pack.

  Database migrations 0437–0457 require the documented maintenance/cutover procedure;
  older API and worker writers must not be restarted after activation. Provider
  OAuth applications and host resolvers remain deployment configuration, not
  automatic external provisioning. No package is published by this changeset.

### Patch Changes

- Updated dependencies [cffd21b]
- Updated dependencies [f8be7df]
- Updated dependencies [cffd21b]
  - @opengeni/contracts@3.0.0

## 1.0.4

### Patch Changes

- Updated dependencies [1b0f4f2]
  - @opengeni/contracts@2.15.2

## 1.0.3

### Patch Changes

- 2fa33e4: Unify installed and authored workspace Skills behind one versioned text-folder
  store and shared editor. Derive names and descriptions from mandatory SKILL.md
  frontmatter, provide eager sandbox-free reading with exact requested paths, and
  expose lazy search, install, save, checkout, and publish tools under workspace
  Learning policy. Preserve workspace customizations on source updates and let
  embedding hosts narrow bundled guidance independently of lazy tool discovery.

  Migration 0433 is a maintenance cutover: drain old runtimes and use the
  parser-backed migration runner. Preserve historical snapshots and archive legacy
  configuration before conversion; invalid or pinned headerless configuration
  requires explicit repair before migration. See docs/skills-lifecycle.md for the
  deployment procedure and compatibility boundaries.

- Updated dependencies [068be26]
- Updated dependencies [2fa33e4]
  - @opengeni/contracts@2.15.1

## 1.0.2

### Patch Changes

- Updated dependencies [231b103]
- Updated dependencies [392c575]
- Updated dependencies [9827c25]
- Updated dependencies [5904fd1]
- Updated dependencies [14dd6fe]
  - @opengeni/contracts@2.15.0

## 1.0.1

### Patch Changes

- 694c1ff: Add GPT-6 Astra to the static Codex subscription catalog using the current Codex client version and the existing 272k context policy.
- 1c4b707: Expose goal_resume so agents can resume any paused goal without a pause-reason restriction; include it for existing sessions with goal_pause.
- ba890d1: Enable verified Low and Medium reasoning levels for the curated Nemotron 3 Super OpenRouter model, with Medium as its default.
- d8a70ec: Unify first-party and integration tools behind one workspace gateway for MCP, model execution, Codemode, SDK, and browser clients; require host-confirmed SDK approval for human-gated model calls, keep Codemode claims live through gateway preparation, and deduplicate reclaimed tool-created events; add opt-in resource-bound MCP OAuth; ship governed self-contained HTML Sites with retained source, version rollback, an exact-version direct-call tool allowlist, and a native Site-authoring Skill; and default Modal self-hosts to OpenGeni's public digest-pinned desktop runtime image.
- Updated dependencies [22a6704]
- Updated dependencies [4536385]
- Updated dependencies [7dac7e3]
- Updated dependencies [fa2b99a]
- Updated dependencies [694c1ff]
- Updated dependencies [fa12951]
- Updated dependencies [c1dc59b]
- Updated dependencies [1fc0889]
- Updated dependencies [d06450c]
- Updated dependencies [d9dbd5d]
- Updated dependencies [c69ad5f]
- Updated dependencies [1c4b707]
- Updated dependencies [c90f3fc]
- Updated dependencies [414946c]
- Updated dependencies [0c39126]
- Updated dependencies [0c39126]
- Updated dependencies [575af5b]
- Updated dependencies [6de9fe3]
- Updated dependencies [cda46e8]
- Updated dependencies [b1d3673]
- Updated dependencies [2fb17fd]
- Updated dependencies [3a29372]
- Updated dependencies [107aa14]
- Updated dependencies [d8a70ec]
- Updated dependencies [0a81cc8]
  - @opengeni/contracts@2.14.0
  - @opengeni/codex@0.2.22
  - @opengeni/xai-subscription@0.1.4

## 1.0.0

### Major Changes

- 6f84c02: Make durable Codex credential leasing unconditional, preserve rotation-off as an active-account-only capacity policy, and recover definitive credential failures through same-turn failover or durable capacity waiting.

### Patch Changes

- Updated dependencies [6b65383]
  - @opengeni/contracts@2.13.0
  - @opengeni/codex@0.2.21
  - @opengeni/xai-subscription@0.1.3

## 0.23.3

### Patch Changes

- Updated dependencies [d63ee0f]
- Updated dependencies [b420912]
  - @opengeni/contracts@2.12.0

## 0.23.2

### Patch Changes

- 0214875: Price model usage with a 5% default markup and dedicated cache-write rates, and show provider estimates, equivalent OpenGeni credit prices, and actual credit-path prices separately in Insights.
- Updated dependencies [38de50d]
- Updated dependencies [8b42f58]
- Updated dependencies [0214875]
- Updated dependencies [e2a668b]
- Updated dependencies [9c45eae]
  - @opengeni/contracts@2.11.1

## 0.23.1

### Patch Changes

- Updated dependencies [8f81b57]
  - @opengeni/contracts@2.11.0

## 0.23.0

### Minor Changes

- 2d0fad4: Add deployment-defined model catalogs and cost policy, workspace-managed Gateway and OpenRouter credentials plus custom models, a separate deployment-managed OpenRouter rail, live catalog refresh, the `list_models` agent tool, and model-picker/API/SDK support for the new catalog surfaces.
- 9fe5c5b: Add organization-scoped Vercel AI Gateway and OpenRouter BYOK/custom models for shared workspaces while preserving independent workspace connections.

### Patch Changes

- c356468: Add explicit host authority provenance for opaque MCP connection references so embedding hosts can resolve any binding identity, including UUID values, without native delegation, catalog, attachment reauthorization, or reconnect flows reinterpreting it. Preserve the legacy non-UUID host-binding lane during rolling upgrades, retain host provenance after successful credential resolution, make auth-needed events inert in legacy browsers, and gate newly marked refs behind a default-off two-phase fleet activation.
- 5ef0757: Allow zero-holder sandbox drains to use a separate extended provider snapshot timeout without lengthening ordinary periodic or turn-end snapshot finalization, while keeping current and historical Modal rotation admission inside provider-deadline headroom and making opted-in lifecycle waiters honor an in-flight child's persisted bounded capture deadline across rolling configuration changes.
- Updated dependencies [2d0fad4]
- Updated dependencies [9fe5c5b]
- Updated dependencies [c356468]
- Updated dependencies [9af1666]
  - @opengeni/contracts@2.10.0

## 0.22.5

### Patch Changes

- 59b286a: Add optional Modal CPU and memory reservations and preserve them through sandbox creation, exact resume, and snapshot replacement.
- Updated dependencies [4fb337b]
- Updated dependencies [5b9acd1]
  - @opengeni/codex@0.2.20
  - @opengeni/contracts@2.9.2

## 0.22.4

### Patch Changes

- 96624a7: Move agent computer interaction to managed ComputerSession tools. The legacy runtime desktop API remains exported only as a deprecated, fail-closed migration shell; because direct sandbox desktop control and model-bound tools are no longer functional, release `@opengeni/runtime` as the next major. Managed observations now carry bounded native image content for visual model input while preserving viewer control, explicit manual/on-verify recording, and historical contract parsing.
- Updated dependencies [b471a90]
- Updated dependencies [96624a7]
- Updated dependencies [4bacdd3]
  - @opengeni/contracts@2.9.1

## 0.22.3

### Patch Changes

- Updated dependencies [699477a]
- Updated dependencies [ddce5cc]
- Updated dependencies [132c8d3]
- Updated dependencies [88b6b48]
  - @opengeni/contracts@2.9.0

## 0.22.2

### Patch Changes

- 595939e: Add managed Google and GitHub sign-in through fenced browser session-set transactions, server-side OAuth state, provider-aware canonical login bindings, and isolated popup UI flows.
- Updated dependencies [595939e]
- Updated dependencies [80d7594]
  - @opengeni/contracts@2.8.0

## 0.22.1

### Patch Changes

- 17d253b: Complete personal GitHub identity support across managed, self-hosted, and local modes. Add a compact connect-and-repository UI, exact local-human authority persistence, Docker-safe credential brokering, durable child and goal propagation, and reviewed GitHub tools for pull-request reviews and merges without exposing provider tokens to agents.
- Updated dependencies [c116379]
  - @opengeni/contracts@2.7.1

## 0.22.0

### Minor Changes

- 7238fa4: Add permission-scoped advisory work discovery, durable non-exclusive typed work claims, bounded related-work projections, independent rollout controls, observability, and SDK topology filters.

### Patch Changes

- Updated dependencies [7238fa4]
  - @opengeni/contracts@2.7.0

## 0.21.0

### Minor Changes

- a7912ea: Add a one-click, owner-authorized OpenGeni Lens GitHub App installation flow for the PR Review Pack, backed by durable single-use OAuth authority, shared signed-webhook routing, and exact-repository least-privilege installation tokens. Keep bring-your-own GitHub App, GitLab, and Azure DevOps registration as the provider-neutral advanced path.
- 986f5fe: Add provider-neutral browser login session sets with bounded independently revocable slots, explicit actor switching, isolated add and re-authentication, scoped logout, non-enumerating cross-slot deep-link recovery, and rolling legacy/dual/broker compatibility.

### Patch Changes

- Updated dependencies [a7912ea]
- Updated dependencies [9ef491b]
- Updated dependencies [986f5fe]
- Updated dependencies [6e12f3a]
  - @opengeni/contracts@2.6.0

## 0.20.1

### Patch Changes

- Updated dependencies [76d6396]
- Updated dependencies [b5071cf]
  - @opengeni/contracts@2.5.0

## 0.20.0

### Minor Changes

- dc6cfff: Turn per-channel and per-DM Slack workspace routing on by default, and stop counting a personal workspace as a routing choice in a channel.

  A personal workspace is now a candidate only in that person's own bot DM. It is the wrong destination for a channel - a shared thread routed into one member's private space is invisible to everyone else in the channel - and because managed tenancy provisions a personal workspace for every member, counting it meant nobody ever had exactly one candidate. That defeated the sole-candidate rule, so an organization with a single shared workspace would have been asked to choose in every channel despite having no choice to make.

  With that fixed, an organization with one shared workspace sees no change. For an organization with several, an unrouted channel asks the first person who uses it and remembers the answer, and a bot DM goes to that person's own personal workspace. Two things are worth knowing before upgrading: someone who has lost live organization authority in the routed workspace now receives a refusal in their bot DM where the previous code failed silently, and someone whose only workspace is their own personal one is now refused in a channel rather than having channel work land somewhere nobody else can see. Apply migrations through 0342 before running the new image. Set `OPENGENI_SLACK_WORKSPACE_ROUTING_ENABLED=false` to restore the short-circuit to the installation's own workspace.

### Patch Changes

- Updated dependencies [47b88d3]
- Updated dependencies [c5e4684]
- Updated dependencies [977fa0f]
- Updated dependencies [9d251cb]
- Updated dependencies [dc10a36]
  - @opengeni/contracts@2.4.0

## 0.19.1

### Patch Changes

- Updated dependencies [1b21135]
- Updated dependencies [f30555c]
- Updated dependencies [47ccfab]
- Updated dependencies [b74e557]
- Updated dependencies [b2cd0f0]
  - @opengeni/contracts@2.3.0
  - @opengeni/codex@0.2.19
  - @opengeni/xai-subscription@0.1.2

## 0.19.0

### Minor Changes

- 4be2055: Add `OPENGENI_CHILD_LIFECYCLE_NOTICES_ENABLED` (default `false`): produce child lifecycle notices (`child_requires_action`, its resolution, `child_paused`, `child_waiting_capacity`, `child_progress`) for parent sessions. Rolling hazard: a worker from before these kinds existed throws on an unknown `session_system_updates` kind, so enable only once the whole fleet runs an image that understands them. The deployment contract carries it as a valueEnv passthrough (`CHILD_LIFECYCLE_NOTICES_PASSTHROUGH_ENV`).
  Once the flag has produced rows, a pre-notice image must never restart while any new-kind row is still pending in `session_system_updates` or `session_system_update_outbox`; turning the flag back off stops production but does not drain already committed rows.
- e6ffdc7: Add `OPENGENI_GOAL_IDLE_BACKOFF_MS` (comma-separated pacing delays before the n-th consecutive no-input goal continuation, default `3000,30000,120000,300000`) and `OPENGENI_GOAL_IDLE_BACKOFF_MAX_MS` (default `600000`), validated at boot. This is pacing, never a cap: any new input wakes the session immediately.

### Patch Changes

- a9cd9e7: Add the default-off first-party GitHub REST MCP bridge with separate workspace-App and personal-OAuth actors, exact accepted-repository authority, reviewed read/write tools, connector-policy defaults for writes, Codemode parity, bounded credential-free results, and no replay after ambiguous mutations.
- Updated dependencies [4be2055]
- Updated dependencies [de3f376]
- Updated dependencies [e6ffdc7]
- Updated dependencies [0b3b8df]
- Updated dependencies [bbd19e0]
- Updated dependencies [e91d89e]
- Updated dependencies [5d664d8]
  - @opengeni/contracts@2.2.0

## 0.18.1

### Patch Changes

- b2dd2f7: Bound the remaining request-scoped workspace control-row mutations and make the lock budget a first-class setting: `updateWorkspaceSettings`, `deleteSessionTreeIfQuiescent`, queue move/edit/delete, composer draft save, and the MCP agent message accept an optional `controlLockTimeoutMs` that API routes and core commands pass (lifecycle callers keep the unbounded wait), so a busy workspace yields the same typed retryable 503 `WORKSPACE_CONTROL_BUSY`. `OPENGENI_WORKSPACE_CONTROL_LOCK_TIMEOUT_MS` is now parsed and validated once at boot by `@opengeni/config` (`workspaceControlLockTimeoutMs`, positive integer ms, default 20000), installed into `@opengeni/db` by `createApp` through `configureWorkspaceControlRequestLockTimeoutMs`, and rendered by the deployment runtime-env generator as an optional passthrough.
- ab81e47: Allow the managed staging Slack app and bot to use the visibly distinct `OpenGeni Staging` identity. The manifest, runtime configuration, installation verification, durable binding contract, SDK, web projection, and deployment artifacts now preserve one closed environment-qualified display-name setting while production continues to default to `OpenGeni`.
- Updated dependencies [ab81e47]
  - @opengeni/contracts@2.1.1

## 0.18.0

### Minor Changes

- 650d6f9: Add an optional OpenSandbox Kubernetes sandbox backend with exact ID-addressed
  resume, renewable provider TTL, portable workspace archives, private server
  proxy support, pinned upstream deployment artifacts, and Azure sandbox-pool
  capacity isolation. Existing backend defaults, including Modal, remain
  unchanged unless `opensandbox` is selected explicitly.
- f7497fd: Add a disabled-by-default, user-owned personal GitHub OAuth lifecycle with
  separate deployment credentials, signed PKCE state, encrypted token custody,
  verified GitHub identity, typed SDK routes, reconnect fencing, and idempotent
  disconnect.

### Patch Changes

- 438e476: Add explicit anonymous OpenAI-compatible model providers with credential-free
  transport, external billing attribution, catalog readiness, and an External
  picker rail while preserving older client parsing by classifying the route from
  existing billing metadata instead of widening closed client enums. Anonymous
  providers reject all configured request headers and query parameters, and the
  runtime strips credential-like headers as a defense in depth. Document the
  temporary OpenCode Zen free-preview configuration.
  Generic Chat Completions routes also reject an `unknown` finish reason before
  accepting a terminal response, so the same accepted turn recovers from durable
  history without executing tools from ambiguous output.
- 3999dd5: Fail closed when Modal Computer/Browser is enabled without a digest-pinned desktop image, and classify a missing `opengeni-browserd-up` as unsupported instead of a retryable driver failure.
- Updated dependencies [3e1ad07]
- Updated dependencies [438e476]
- Updated dependencies [1cd0eb0]
- Updated dependencies [ebb3669]
- Updated dependencies [dc8c73f]
- Updated dependencies [9b4d5d5]
- Updated dependencies [492fb71]
- Updated dependencies [fbc760e]
- Updated dependencies [650d6f9]
- Updated dependencies [650d6f9]
- Updated dependencies [fe54954]
- Updated dependencies [f7497fd]
- Updated dependencies [ff011e6]
- Updated dependencies [ba0be3d]
- Updated dependencies [5b509be]
- Updated dependencies [c7cafb1]
- Updated dependencies [5a651c8]
- Updated dependencies [29a44c2]
- Updated dependencies [48b9f09]
  - @opengeni/contracts@2.1.0
  - @opengeni/codex@0.2.18

## 0.17.1

### Patch Changes

- 81d2da0: Pin billed GPT-5.6 Sol/Terra/Luna to Codex's 272k/258.4k/244.8k context catalog instead of the 1.05M deployment default.

## 0.17.0

### Minor Changes

- 4541ab2: Named pre-activation opt-out for canonical organization-tenancy authority: `OPENGENI_ORGANIZATION_TENANCY_CANONICAL_ACTIVATION_ENABLED` (`organizationTenancyCanonicalActivationEnabled`) defaults to `false`, the reversible pre-activation posture, and is parsed with `EnvBoolean` so an explicit `false` cannot be coerced into activation. Leaving it unset or false is the supported way to decline or defer the one-way tenancy cutover; it is not a kill switch, and setting it back to false after an activation migration commits restores nothing. The chart's `config` map and `.env.example` pin the same safe default. The rollback boundary, activation preconditions, and operator procedure are documented in `docs/organization-tenancy.md` and `docs/deployment.md`.

### Patch Changes

- f4afa19: Advertise SuperGrok image input so Grok and Gateway Kimi receive attachments, `view_image`, and `computer_*` screenshots. DeepSeek stays text-only.
- Updated dependencies [1c78ed0]
- Updated dependencies [f4afa19]
- Updated dependencies [8583779]
- Updated dependencies [79ee99b]
- Updated dependencies [2cb04e0]
- Updated dependencies [6d22ab5]
  - @opengeni/contracts@2.0.0

## 0.16.8

### Patch Changes

- 0a6c577: Keep periodic workspace snapshots off the first provider-request critical path, clarify the overlapping runtime/model-preparation timing in the session timeline, and promote the complete signed Agent 0.1.16 bundle as the default stable installer target.
- f804057: Remove the arbitrary per-turn Codemode call cap. One turn may journal as many Codemode calls as the work needs; recovery still reuses that same journal rather than minting a new budget.
- Updated dependencies [b05130a]
- Updated dependencies [55e0417]
  - @opengeni/contracts@1.4.0

## 0.16.7

### Patch Changes

- Updated dependencies [4c2d958]
- Updated dependencies [4c2d958]
  - @opengeni/contracts@1.3.0

## 0.16.6

### Patch Changes

- 1aa02d4: Ship the branded macOS Connected Machine icon from every control plane and
  promote the existing signed agent 0.1.15 release as the default stable channel.
- 91d5caf: Add a provider-neutral operational instruction contract for consistent agent collaboration, execution safety, file editing, and skill usage across every OpenGeni persona. Keep persistent system instructions prompt-cache stable, project goal continuations once as canonical user messages, let authoritative human input supersede a pending continuation, and remove the unreliable inferred-progress pause.
- 6c45ceb: Start fresh progressive-disclosure turns with only local tools, `tool_search`,
  and MCP servers explicitly marked eager by the session. Prepare every other
  strict or optional MCP concurrently, join the exact catalog only when searched
  or invoked, and keep worker first-party MCP traffic on an internal endpoint
  instead of a sandbox-facing public route while preserving the distinct root,
  documents, and files MCP paths.
- Updated dependencies [ca75ed9]
- Updated dependencies [c297fc0]
- Updated dependencies [91d5caf]
- Updated dependencies [c297fc0]
- Updated dependencies [c297fc0]
- Updated dependencies [c297fc0]
- Updated dependencies [e9aabaa]
- Updated dependencies [1f860f0]
- Updated dependencies [c297fc0]
- Updated dependencies [22c0c21]
- Updated dependencies [4eb7abd]
- Updated dependencies [89d4ab3]
- Updated dependencies [7454580]
- Updated dependencies [16cbd7b]
- Updated dependencies [30ba620]
- Updated dependencies [d168b8f]
- Updated dependencies [6860c5f]
- Updated dependencies [f72563d]
- Updated dependencies [c297fc0]
- Updated dependencies [6c45ceb]
- Updated dependencies [c297fc0]
  - @opengeni/contracts@1.2.0

## 0.16.5

### Patch Changes

- e0e0102: Unify browser, computer, identity, realtime, and Codemode behavior across managed sandboxes and connected machines.
- ec00479: Add provider-free Google Drive release-readiness receipts, configurable persisted sync budgets, bounded request retry and timeout handling, and scoped sync health telemetry, dashboards, and alerts.
- 79f57b5: Close terminal SuperGrok SSE streams deterministically; abort any accepted stream after a configurable interval without a complete valid event; and expose metadata-only durable lifecycle audits, bounded metrics, dashboard panels, and timeout alerting without replaying partial work.
- Updated dependencies [90c0c3e]
- Updated dependencies [9c4e0b8]
- Updated dependencies [e0e0102]
- Updated dependencies [d7dfc01]
- Updated dependencies [ffbbf4c]
- Updated dependencies [d34dd9a]
- Updated dependencies [79f57b5]
- Updated dependencies [eeb7cb6]
- Updated dependencies [c3f0598]
- Updated dependencies [d2f172c]
- Updated dependencies [04b1a1f]
- Updated dependencies [c056063]
  - @opengeni/contracts@1.1.0
  - @opengeni/xai-subscription@0.1.1

## 0.16.4

### Patch Changes

- Updated dependencies [448117d]
  - @opengeni/contracts@1.0.1

## 0.16.3

### Patch Changes

- Updated dependencies [083387e]
- Updated dependencies [11913b7]
  - @opengeni/contracts@1.0.0

## 0.16.2

### Patch Changes

- Updated dependencies [944be7f]
  - @opengeni/codex@0.2.17

## 0.16.1

### Patch Changes

- d86610d: Run published HTML artifacts as exact source in an opaque-origin sandbox, raise their UTF-8 ceiling to 4 MiB, and expose reusable React rendering. Add deployment-configurable default and allowed built-in session tools plus configured shared-key delegation fallback.
- 478d7fe: Add permission-first agent Knowledge search, exact fetch, and cursor-bounded browsing over authorized Documents.
- Updated dependencies [d86610d]
- Updated dependencies [d86610d]
- Updated dependencies [478d7fe]
- Updated dependencies [d86610d]
- Updated dependencies [478d7fe]
- Updated dependencies [478d7fe]
- Updated dependencies [478d7fe]
  - @opengeni/contracts@0.50.0

## 0.16.0

### Minor Changes

- b0b2bed: Add unified browser and computer interaction APIs, reusable browser identities, native input, live streaming, and React viewer controls across managed sandboxes and connected machines.

### Patch Changes

- Updated dependencies [b0b2bed]
  - @opengeni/contracts@0.49.0

## 0.15.1

### Patch Changes

- Updated dependencies [8beed26]
- Updated dependencies [8beed26]
  - @opengeni/contracts@0.48.0

## 0.15.0

### Minor Changes

- 1e78f58: Replace provider presets and nullable integration identities with immutable Integration Definitions. Curated and workspace-authored integrations now share one definition-based contract, provenance model, OAuth callback, SDK route, runtime projection, and maintenance migration with no legacy API alias or fallback authority.

### Patch Changes

- Updated dependencies [1e78f58]
- Updated dependencies [1e78f58]
- Updated dependencies [746bbbe]
- Updated dependencies [9849e25]
- Updated dependencies [1e78f58]
  - @opengeni/contracts@0.47.0

## 0.14.1

### Patch Changes

- Updated dependencies [73d34d6]
- Updated dependencies [3d74340]
  - @opengeni/codex@0.2.16
  - @opengeni/contracts@0.46.0

## 0.14.0

### Minor Changes

- d2def0c: Add the complete browser-native and semantic computer interaction system across managed sandboxes, Connected Machines, attached Chrome, and external browser placements. Ship durable browser identities, authentication repair, network routing, downloads/uploads, shared causal control, public SDK and React workbench surfaces, and one exact MCP/Codemode execution catalog with native Connected Machine access.
- 5215c0e: Add the first-party Fiken connector: a registered-app OAuth flow (`startFikenOAuth` + public callback, Basic-auth code exchange, broker-owned refresh with rotating refresh tokens) and a verified paste-a-token install route, both storing one workspace-owned `fiken.no` connection; explicit-only `fiken_*` first-party MCP tools (reads plus contact-create and idempotent invoice-draft-create); a serialized single-concurrent-request Fiken client; an `api:fiken` capability tile whose connect sheet leads with OAuth and folds the token form behind a toggle; and operator config `OPENGENI_FIKEN_OAUTH_CLIENT_ID`/`_SECRET`.

### Patch Changes

- Updated dependencies [d2def0c]
- Updated dependencies [5215c0e]
- Updated dependencies [d15d3e8]
- Updated dependencies [733c22f]
  - @opengeni/contracts@0.45.0

## 0.13.2

### Patch Changes

- Updated dependencies [b57d61f]
- Updated dependencies [5c5ea4a]
  - @opengeni/contracts@0.44.1

## 0.13.1

### Patch Changes

- 87e9ae6: Add durable Google Drive Changes cursors, Shared Drive-aware delta draining,
  bounded full reconciliation, cursor-invalid repair, and a default-off
  Workspace Events wake seam. Normalize My Drive's root alias before ancestry
  checks and preserve cumulative item, provider-request, and elapsed budgets
  across delta, continuation, and full-repair checkpoints. Carry bounded
  per-object revision floors across delta-to-full and checkpointed full scans so
  older or equal Drive revisions cannot regress accepted metadata/current-version
  state, fail closed on conflicting fallback identities, and keep the first
  observation in one scan generation as a durable monotonic floor. Fence item
  version/metadata writes plus checkpoint and terminal cursor settlement to the
  exact lease, initiating subject, scan, checkpoint generation, and accepted
  floor, so a lost full-page checkpoint cannot replay version 8 as version 7.
- 8b6803a: Make Modal sandbox recovery command-ready and accurately diagnosed, use workspace-only snapshots for new sessions, enforce checkpoint cadence, and publish cached rig images only after an independent cold boot.
- ff7203c: Add a read-only Atlassian Jira and Confluence connector with shared OAuth setup, selected-source live agent search and reads, and optional governed knowledge synchronization.
- Updated dependencies [8b6803a]
- Updated dependencies [aeb07f4]
- Updated dependencies [ff7203c]
  - @opengeni/contracts@0.44.0

## 0.13.0

### Minor Changes

- dcfe6eb: Add canonical attempt-scoped CodeMode, browser and computer interaction, and durable collaborative editable artifacts. Agents and humans now share one artifact head through the same application authority; direct MCP and CodeMode support bounded inspection, fenced edits, trusted Office import, and asynchronous export to workspace files. The session UI gains a first-class Artifacts workspace, and React interaction viewers move to an explicit lazy-loadable subpath.

### Patch Changes

- 2f4ce5e: Add durable Seedance video generation with workspace model and funding policy,
  secure media references, retained video artifacts, sandbox materialization,
  OpenGeni-credit and workspace-gateway funding, and SDK/React playback surfaces.
- 5fcad0a: Expose an agent-safe checkpointed listing of newly indexed documents with source and provenance metadata.
- Updated dependencies [b46f4de]
- Updated dependencies [2f4ce5e]
- Updated dependencies [d55a093]
- Updated dependencies [dcfe6eb]
- Updated dependencies [ad9123b]
- Updated dependencies [31666e2]
- Updated dependencies [bd5514e]
- Updated dependencies [90eea29]
- Updated dependencies [a858835]
- Updated dependencies [5fcad0a]
  - @opengeni/contracts@0.43.0
  - @opengeni/codex@0.2.15

## 0.12.10

### Patch Changes

- Updated dependencies [2cd6dce]
  - @opengeni/contracts@0.42.1

## 0.12.9

### Patch Changes

- Updated dependencies [7b2d5ff]
- Updated dependencies [d1189ba]
  - @opengeni/contracts@0.42.0

## 0.12.8

### Patch Changes

- Updated dependencies [ef78ecf]
  - @opengeni/contracts@0.41.4

## 0.12.7

### Patch Changes

- Updated dependencies [dfcf698]
  - @opengeni/contracts@0.41.3

## 0.12.6

### Patch Changes

- e2edfbc: Add provider-aware image generation with permanent verified artifacts,
  prompt-cache-safe history, sandbox materialization, and SDK/React rendering.
- 7f70d33: Bound long-running service memory, upgrade the OpenAI Agents SDK to 0.14.3, and preserve exact provider, streaming, and durable-resume semantics.
- Updated dependencies [e2edfbc]
- Updated dependencies [7f70d33]
  - @opengeni/codex@0.2.14
  - @opengeni/contracts@0.41.2

## 0.12.5

### Patch Changes

- 2727236: Make sandbox draining crash-safe with durable capture and teardown ownership, idempotent Modal snapshots, scoped operator holds, parallel Temporal reaping, exact lifecycle errors, and verified Local/Docker workspace recovery.
- c8eb465: Add explicit provider-contained lazy-tool transports: preserve Codex native search, use native client tool search for direct OpenAI/Azure Responses, and use a cache-stable ordinary search/invoke dispatcher for other function-calling providers.
- Updated dependencies [2727236]
  - @opengeni/contracts@0.41.1

## 0.12.4

### Patch Changes

- bb9a346: Add token and cache coverage plus nullable provider-rate cost comparisons to Workspace Insights, preserving exact Gateway billing while keeping incomplete configured telemetry unpriced.
- Updated dependencies [bb9a346]
  - @opengeni/contracts@0.41.0

## 0.12.3

### Patch Changes

- dec7ada: Promote the immutable OpenGeni connected-machine agent 0.1.14 release through the default stable install and update channel.

## 0.12.2

### Patch Changes

- 7d13f51: Promote the immutable OpenGeni connected-machine agent 0.1.13 release through the default stable install and update channel.
- 7ac558e: Continuously enforce resource-based turn-worker memory headroom through the existing graceful checkpoint and drain lifecycle.

## 0.12.1

### Patch Changes

- 410835e: Promote the immutable OpenGeni connected-machine agent 0.1.12 release through the default stable install and update channel.
- Updated dependencies [fed43cf]
  - @opengeni/contracts@0.40.0

## 0.12.0

### Minor Changes

- f8eb9f9: Serve signed stable and beta Connected Machine update manifests from each enrolled deployment, with explicit release promotion pointers.

### Patch Changes

- 5dfb93d: Make Connected Machine command duration unbounded by default over replayable op-stream execution, preserve explicit positive deadlines for constrained deployments, wire and finalize streaming across direct and swapped machine routes, remove the generated service's aggregate memory throttle while retaining accounting and OOM isolation, and bound transient reordering memory by bytes without limiting command resources or output.
- 5dfb93d: Let one Connected Machine agent retain and serve independent connections to multiple OpenGeni workspaces and deployments, with additive connection UX and connection-scoped runtime isolation.
- Updated dependencies [200586a]
  - @opengeni/contracts@0.39.5

## 0.11.5

### Patch Changes

- Updated dependencies [70ced80]
  - @opengeni/contracts@0.39.4

## 0.11.4

### Patch Changes

- Updated dependencies [43d45c6]
  - @opengeni/codex@0.2.13

## 0.11.3

### Patch Changes

- af24281: Keep Connected Machine outages inside the agent loop and reserve automatic Toolspace setup for managed sandboxes.
- Updated dependencies [5d8bb99]
- Updated dependencies [34c5cdb]
  - @opengeni/contracts@0.39.3

## 0.11.2

### Patch Changes

- Updated dependencies [7dbd057]
- Updated dependencies [30a0b9a]
- Updated dependencies [23de73b]
  - @opengeni/contracts@0.39.2
  - @opengeni/codex@0.2.12

## 0.11.1

### Patch Changes

- Updated dependencies [ce823ce]
  - @opengeni/contracts@0.39.1

## 0.11.0

### Minor Changes

- 6eb0b23: Add production resumable composer transcription with exact-subject durable
  manifests, idempotent SHA-256 chunk uploads, bounded ffmpeg segmentation, one
  recording-wide provider pin, persisted retryable segment results, deterministic
  assembly, cross-browser SDK recovery, object-ledger cleanup, and expiry purging
  of transcript metadata after every provider object is confirmed deleted. Legacy
  one-shot voice input remains compatible.

### Patch Changes

- 5b6d36e: Enable progressive Codex MCP tool disclosure by default while retaining an explicit operator opt-out.
- Updated dependencies [6eb0b23]
  - @opengeni/contracts@0.39.0

## 0.10.14

### Patch Changes

- 8135dbb: Promote the default stable Connected Machine agent release to 0.1.9.

## 0.10.13

### Patch Changes

- Updated dependencies [69bc207]
- Updated dependencies [c0f8e40]
  - @opengeni/codex@0.2.11
  - @opengeni/contracts@0.38.3

## 0.10.12

### Patch Changes

- Updated dependencies [4502474]
  - @opengeni/contracts@0.38.2

## 0.10.11

### Patch Changes

- Updated dependencies [c9d8b69]
  - @opengeni/contracts@0.38.1

## 0.10.10

### Patch Changes

- b6e39fc: Polish session chrome and apply_patch rendering; clarify realtime voice-end handoff.

  SessionChrome gets denser selected-chip UX and Codex function-tool apply_patch shapes render in the specialized diff UI. Solo goal_continuation machine-input rows are suppressed in favor of the GoalRow landmark. The realtime transcript-tail instruction now keeps in-flight work going after voice ends.

- Updated dependencies [b6e39fc]
- Updated dependencies [bef5920]
  - @opengeni/contracts@0.38.0

## 0.10.9

### Patch Changes

- Updated dependencies [fd13ba9]
  - @opengeni/contracts@0.37.0

## 0.10.8

### Patch Changes

- abe0de6: Persist timesliced composer voice recordings in browser storage with reload-safe document ownership, opener/duplicate-tab fencing, oldest-first recovery, byte-ceiling enforcement, and durable transcript-before-draft handoff. Interrupted audio retries reuse the same recording, uncertain saved transcripts require explicit insertion instead of automatic retranscription or duplicate append, and transient handed-off cleanup failures are retried and garbage-collected owner-safely.
- Updated dependencies [abe0de6]
  - @opengeni/contracts@0.36.1

## 0.10.7

### Patch Changes

- Updated dependencies [00f7d3b]
  - @opengeni/contracts@0.36.0

## 0.10.6

### Patch Changes

- Updated dependencies [b121e7c]
  - @opengeni/contracts@0.35.0

## 0.10.5

### Patch Changes

- Updated dependencies [b83af7a]
  - @opengeni/contracts@0.34.0

## 0.10.4

### Patch Changes

- 74bd3a5: Project image content and image-only tools from the model capability catalogue without mutating durable session history.
- Updated dependencies [d1f0c3d]
- Updated dependencies [1d0f2ae]
- Updated dependencies [3e4842d]
  - @opengeni/contracts@0.33.0

## 0.10.3

### Patch Changes

- Updated dependencies [13b961e]
- Updated dependencies [ecc4288]
- Updated dependencies [e03397d]
- Updated dependencies [4f15920]
- Updated dependencies [3baaebd]
  - @opengeni/contracts@0.32.0
  - @opengeni/codex@0.2.10

## 0.10.2

### Patch Changes

- b4982fa: Pin DeepSeek V4 Flash and Kimi K3 to ordered, approved Vercel AI Gateway
  provider routes, meter managed usage from Gateway-reported cost, and preserve
  Kimi Responses tool continuity without exposing provider details in the UI.
- b4982fa: Expose GPT-5.6 Max reasoning end to end for managed and connected Codex models.
- Updated dependencies [e62495f]
- Updated dependencies [b4982fa]
  - @opengeni/contracts@0.31.2

## 0.10.1

### Patch Changes

- 9c4d73d: Add curated OpenGeni-credit and workspace-key Vercel AI Gateway model paths for
  DeepSeek V4 Flash and Kimi K3, including exact provider routing, cache-aware
  pricing and metering, Responses tool continuity, provider-blind catalog UX, and
  stable remote-compaction cache prefixes.
- Updated dependencies [9c4d73d]
  - @opengeni/contracts@0.31.1

## 0.10.0

### Minor Changes

- 8b3e46f: Allow a digest-pinned capability-pack sandbox image to bind an immutable Modal image ID. OpenGeni now preserves the logical OCI digest on the lease, starts the provider-native image through `ModalImageSelector.fromId`, records the actual ID in the Modal session envelope, clears lower-precedence IDs when a rig overrides the image, and keeps catalog image metadata aligned with the runtime manifest.

### Patch Changes

- Updated dependencies [8b3e46f]
  - @opengeni/contracts@0.31.0

## 0.9.3

### Patch Changes

- Updated dependencies [2321119]
  - @opengeni/contracts@0.30.0

## 0.9.2

### Patch Changes

- Updated dependencies [dd71248]
  - @opengeni/contracts@0.29.0

## 0.9.1

### Patch Changes

- Updated dependencies [659b3ff]
  - @opengeni/contracts@0.28.1

## 0.9.0

### Minor Changes

- ec0bc02: Add an opt-in browser analytics runtime contract with consent-gated, allowlisted
  Reo, PostHog, and GA4 provider configuration. Self-hosted deployments remain
  disabled by default, and public client configuration exposes no provider
  administrative credentials. Third-party modules load lazily, Reo clipboard/AI
  capture is disabled, query-bearing routes are excluded, and consent can be
  withdrawn without destabilizing the console.
- 5a4c559: Add first-party X and Reddit social connectors: OAuth connect flows (X PKCE
  S256, Reddit permanent grant) with encrypted token storage and just-in-time
  refresh, live first-party MCP tools (search, mentions, thread fetch, own-post
  sync, permission-gated reply publishing), a reddit provider in the marketing
  pack, operator config via OPENGENI_SOCIAL_OAUTH_CLIENTS_JSON, and SDK
  startSocialOAuth/listSocialConnections.

### Patch Changes

- Updated dependencies [d4d8960]
- Updated dependencies [ec0bc02]
- Updated dependencies [5a4c559]
  - @opengeni/contracts@0.28.0

## 0.8.1

### Patch Changes

- 8243ffe: Allow browser SDK clients to call the public API from arbitrary origins with explicit bearer credentials while keeping cross-origin cookie sessions limited to operator-configured trusted origins.

## 0.8.0

### Minor Changes

- 1ec9912: Add generic, versioned workspace artifacts with content-addressed HTML storage, a static HTML/CSS renderer, rollback history, and first-party agent publishing tools. JavaScript and active or navigation-capable markup are removed from the initial renderer until executable artifacts have a stronger isolation boundary.

### Patch Changes

- dcc35c5: Add authenticated Slack mentions, commands, message shortcuts, atomically private bot-DM sessions, durable thread continuation, and globally bounded idempotent progress delivery.
- Updated dependencies [dcc35c5]
- Updated dependencies [1ec9912]
  - @opengeni/contracts@0.27.0

## 0.7.22

### Patch Changes

- c52acc0: Ship Fast latency mode with turn-column inheritance, Codex ChatGPT honor-skip for response service_tier, and model picker UX polish.
- Updated dependencies [c52acc0]
  - @opengeni/codex@0.2.9
  - @opengeni/contracts@0.26.1

## 0.7.21

### Patch Changes

- Updated dependencies [f413e6c]
  - @opengeni/contracts@0.26.0

## 0.7.20

### Patch Changes

- b2e975f: Advance the merged knowledge release train to fresh publication identities without changing runtime behavior. This corrective source is derived from current main and does not reuse generated release output.
- Updated dependencies [0199108]
- Updated dependencies [42428a2]
- Updated dependencies [b2e975f]
- Updated dependencies [9f3b931]
  - @opengeni/contracts@0.25.0

## Unreleased

### Minor Changes

- Add declarative voice-input provider registry settings (`OPENGENI_VOICE_INPUT_*`) and
  `resolveVoiceInputProviderRegistry` / `voiceInputDeploymentConfigured` helpers for
  OpenAI, Azure OpenAI, and experimental Codex transcription.
- Ignore template placeholder STT secrets (`your-key`, etc.) and prefer Codex
  subscription STT by default when `OPENGENI_CODEX_SUBSCRIPTION_ENABLED` is on
  (provider order `codex-subscription,openai,azure-openai`), even if OpenAI/Azure
  keys exist. Omit `codex-subscription` from the order to keep subscription turns
  without Codex voice.

## 0.7.19

### Patch Changes

- b7df541: Prevent provider-native checkpoint capture from racing sandbox operations while
  the provider has paused the source box. Capture now owns a durable
  lease/epoch/instance/generation claim, blocks new holders and mutations, drains
  provider-local reads before entering the exclusive snapshot call, and retains
  ownership through late provider settlement and exact stale-claim recovery.
  Modal's typed completed-exec stdin race is also normalized into a side-effect-free
  terminal poll, so an exec that exits between local lookup and the provider write
  settles its retained process instead of failing the enclosing turn.
- Updated dependencies [710b081]
  - @opengeni/contracts@0.24.3

## 0.7.18

### Patch Changes

- 96eb64b: Advance the reviewed knowledge release package graph to fresh publishable identities after the previous version projection was invalidated. This changes release metadata only and does not alter runtime behavior.
- Updated dependencies [96eb64b]
  - @opengeni/contracts@0.24.2

## 0.7.17

### Patch Changes

- 0a9a6eb: Keep browser-facing S3-compatible signed URLs on the public endpoint while routing authenticated API and worker object operations through an optional internal endpoint.
- Updated dependencies [ddff8db]
  - @opengeni/contracts@0.24.1

## 0.7.16

### Patch Changes

- Updated dependencies [6d167f4]
  - @opengeni/codex@0.2.8

## 0.7.15

### Patch Changes

- a19971e: Treat native provider snapshot receipts as typed opaque artifacts instead of tar
  trees; track every Modal Image in a provider-bound, crash-safe checkpoint ledger;
  garbage-collect displaced and publication-losing Images; adopt only provable
  legacy ownership; bind retained processes to their exact Modal namespace and
  reconcile historical terminal boxes without touching successors; rotate finite
  Modal boxes through the canonical checkpoint/drain/rematerialization path before
  their persisted deadline without checkpointing across an active direct API
  mutation; memoize terminal recovery failures; and use Modal's
  documented 24-hour maximum as the default hard box lifetime. Frame confined
  filesystem/Git command output at both boundaries with a fresh attempt nonce and
  strict exit-status parsing so provider diagnostics, truncation, or delayed
  retries cannot corrupt Modal-like `execCommand` control records. Upgrade the
  Modal JavaScript SDK to 0.9.0 and explicitly retain native checkpoint Images
  until the provider-bound artifact ledger proves that their exact ids are safe
  to garbage-collect.
- Updated dependencies [a19971e]
- Updated dependencies [1f6f13f]
  - @opengeni/contracts@0.24.0

## 0.7.14

### Patch Changes

- Updated dependencies [ad0bdc3]
  - @opengeni/contracts@0.23.1

## 0.7.13

### Patch Changes

- 36451c6: Support an explicit shared workspace base directory for containerized Docker workers.
- Updated dependencies [33dc88f]
  - @opengeni/contracts@0.23.0

## 0.7.12

### Patch Changes

- 1c4018e: Replace one-turn tool overrides with one durable session tool policy, expose
  OpenGeni-native tools in the same selection, default available tools on, and
  render delivered machine inputs as compact typed timeline updates instead of
  raw protocol JSON.
- Updated dependencies [1c4018e]
  - @opengeni/contracts@0.22.1

## 0.7.11

### Patch Changes

- b2e23f3: Resolve Connected Machine Toolspace token files against the machine user's real
  home directory instead of the selfhosted capability root.
- dfc3235: Separate first-party MCP authorization from exact per-session tool visibility, add fail-closed registration policy, and isolate file download URLs on the files MCP surface.
- Updated dependencies [29ad09b]
- Updated dependencies [dfc3235]
  - @opengeni/contracts@0.22.0

## 0.7.10

### Patch Changes

- 519d93c: Add validated inline per-session skills and discover skills directly from already-materialized repository resources.
- Updated dependencies [519d93c]
  - @opengeni/contracts@0.21.0

## 0.7.9

### Patch Changes

- 110bb77: Enforce exact-subject ownership for personal OAuth capabilities and add secure direct OAuth installation for the separate workspace OpenGeni Slack bot.
- Updated dependencies [110bb77]
  - @opengeni/contracts@0.20.2

## 0.7.8

### Patch Changes

- Updated dependencies [ffd246c]
  - @opengeni/contracts@0.20.1

## 0.7.7

### Patch Changes

- 9326255: Let a single-machine turn worker adapt activity concurrency to whole-system CPU
  and memory targets while preserving fixed per-worker concurrency elsewhere.
- Updated dependencies [06a5801]
- Updated dependencies [5511c24]
  - @opengeni/contracts@0.20.0

## 0.7.6

### Patch Changes

- Updated dependencies [9a8f793]
- Updated dependencies [c135339]
  - @opengeni/contracts@0.19.4

## 0.7.5

### Patch Changes

- Updated dependencies [a0f2442]
  - @opengeni/contracts@0.19.3

## 0.7.4

### Patch Changes

- 85cb323: Restore provider-native web search for workspace-default Codex sessions while preserving explicit
  tool narrowing, child policy ceilings, version-fenced policy adoption, and structured URL citations.
- Updated dependencies [85cb323]
  - @opengeni/contracts@0.19.2

## 0.7.3

### Patch Changes

- 5685f32: Add the restricted runtime database posture contract and workspace-scoped RLS context validation, together with the runtime-role configuration required by standalone API and worker startup.
- Updated dependencies [de20184]
  - @opengeni/contracts@0.19.1

## 0.7.2

### Patch Changes

- 7c6aa7c: Keep Codex connected-app MCP tools disabled by default behind the independent
  `OPENGENI_CODEX_CONNECTED_APPS_ENABLED` deployment switch.

## 0.7.1

### Patch Changes

- 55c6559: Retain release-capable source heads with immutable GitHub prereleases and make
  the unbaked agent installer resolve through an explicitly configured stable
  version instead of a mutable release alias.

## 0.7.0

### Minor Changes

- 46bac05: Enforce a configurable inclusive nested-agent depth at the transactional
  session-creation boundary with a server default of three. Persist immutable
  lineage and policy snapshots, and return idempotent typed denial evidence without
  creating run, workflow, sandbox, usage, or billing artifacts.

### Patch Changes

- Updated dependencies [c549ed8]
- Updated dependencies [46bac05]
- Updated dependencies [860de22]
- Updated dependencies [5b57a2d]
  - @opengeni/contracts@0.19.0

## 0.6.10

### Patch Changes

- 744a93d: Add default-off, bounded adaptive Codex fleet decision telemetry with strict deterministic replay, cache-aware and work-conserving policy simulation, secret-safe event/UI observability, and independent future policy gates.
- Updated dependencies [744a93d]
  - @opengeni/contracts@0.18.1

## 0.6.9

### Patch Changes

- 0d60720: Add capability-first session tool policies with omission-as-discovery defaults,
  explicit per-turn narrowing and child inheritance, secret-safe effective-policy
  projections, stable lazy `tool_search` catalogs, and matching API, SDK, React,
  worker, embedding, and audit contracts.

  Harden credential-bearing MCP and OAuth traffic with destination-bound
  credentials, single-resolution DNS-pinned transport, bounded catalogs, schemas,
  results, request and response bodies, and independently validated manual
  redirects. Extend renewable, session-bound Toolspace access to connected
  machines while dynamically fencing every call to the session's active attempt.

- Updated dependencies [0d60720]
- Updated dependencies [bdd531c]
  - @opengeni/contracts@0.18.0
  - @opengeni/codex@0.2.7

## 0.6.8

### Patch Changes

- 524599e: Normalize model, provider, upstream deployment, credential source, billing,
  capability, health, and pricing identity; expose a secret-safe authenticated
  workspace catalog with separate fail-closed credential readiness for federated
  providers; and persist the accepted model/reasoning execution policy on new
  logical turns.
- Updated dependencies [524599e]
  - @opengeni/contracts@0.17.3

## 0.6.7

### Patch Changes

- Updated dependencies [229902b]
  - @opengeni/codex@0.2.6

## 0.6.6

### Patch Changes

- cb188f9: Protect clean rig verification sandboxes with canonical exact-instance leases, make Modal orphan termination revalidate durable ownership immediately before deletion, and add a default-off two-phase rollout flag.
- Updated dependencies [4966649]
  - @opengeni/contracts@0.17.2

## 0.6.5

### Patch Changes

- Updated dependencies [ff23da5]
  - @opengeni/contracts@0.17.1

## 0.6.4

### Patch Changes

- d1dee7a: Let embedding hosts read and update an existing session MCP server's approval
  policy through the public API, SDK, and React session hook. Each claimed
  attempt freezes its policy under the session lock, so updates affect the next
  attempt without reinterpreting work already running; model MCP and
  Toolspace/Code Mode consume the same exact snapshot. Toolspace tokens and
  side-effect receipts bind every proxied call to the exact active attempt, so
  Pause, Steer, recovery, and late outputs preserve one authoritative owner.
- Updated dependencies [d1dee7a]
  - @opengeni/contracts@0.17.0

## 0.6.3

### Patch Changes

- c978676: Cut a release checkpoint that requires staging, production, and the complete
  72-hour canary evidence chain before public package and image publication.
- Updated dependencies [b9cec61]
  - @opengeni/contracts@0.16.0

## 0.6.2

### Patch Changes

- Updated dependencies [9f84cc9]
  - @opengeni/contracts@0.15.0

## 0.6.1

### Patch Changes

- Updated dependencies [136227e]
- Updated dependencies [3aee519]
  - @opengeni/contracts@0.14.0

## 0.6.0

### Minor Changes

- 4401ce7: Add a scope-checked host MCP credential resolver to the public embedding port and use it consistently for model-visible MCP tools and Toolspace/Code Mode while preserving the standalone connection broker as the default. Requests carry both the immediate session and its workspace-scoped lineage root so embedded hosts can authorize child sessions through one durable root binding. Provider-neutral bindings now carry a provider family, provider host, opaque host binding id, and exact selected-repository set; successful credentials must echo the complete binding before headers are accepted. Incompatible endpoint authentication and unenforceable resource containment surface as explicit unavailable states instead of starting a duplicate OpenGeni provider connection.
- 334b63f: Publish the dependency-free Toolspace CLI, consume its canonical source from stock sandbox images, and expose an exact deployment-pinned bootstrap hint so custom rigs and connected machines can install it without ever guessing `latest`.

### Patch Changes

- 1fcd83d: Make repository mount paths provider-neutral and collision-free. Omitted paths
  now resolve to a canonical host-aware default that distinguishes GitHub,
  GitLab, Azure DevOps, and custom hosts, while one shared portable-path validator
  rejects traversal and case-folded collisions before sandbox execution.

  Hosts upgrading sessions persisted without `mountPath` should expect those
  repositories to materialize at the new host-aware location. To preserve an
  existing warm workspace location, stamp the session's former effective
  `repos/<owner>/<repo>` path explicitly before upgrading. Previously accepted
  explicit paths that are non-portable or collide after Unicode normalization and
  case folding now fail validation and must be renamed.

- 5529945: Support Temporal Cloud and secured external Temporal endpoints across every API
  and worker connection. API-key authentication enables TLS automatically, while
  optional server-auth TLS, SNI override, custom root CA, and paired mTLS
  certificate settings share one validated connection policy.
- Updated dependencies [1fcd83d]
- Updated dependencies [32011f1]
- Updated dependencies [3983021]
- Updated dependencies [4401ce7]
- Updated dependencies [c389adc]
- Updated dependencies [1f9305b]
- Updated dependencies [8c66185]
- Updated dependencies [d249403]
- Updated dependencies [a11a7fc]
- Updated dependencies [44ff327]
- Updated dependencies [dda6398]
- Updated dependencies [e8ca4f6]
- Updated dependencies [736f4fe]
  - @opengeni/contracts@0.13.0

## 0.5.3

### Patch Changes

- Bound model-facing tool output, complete input accounting, compact session discovery,
  event and realtime projections, authorized evidence retrieval, and compaction failure
  convergence with explicit truncation and loss metadata throughout the output lifecycle.
  Session event `latest` lookups are now class-exclusive across REST, MCP, and SDK clients.
  Updated-order session discovery now uses a transactional workspace activity-revision fence,
  and the workspace-control bounds migration rewrites only historical cap violations.
- 3e65c23: Keep deterministic Codex subscription sharding sticky through 99% usage and
  rotate only after actual exhaustion or a definitive provider refusal. Remove the
  configurable near-exhaustion cutoff so warning presentation cannot strand usable
  subscription allowance.
- Updated dependencies
- Updated dependencies [dbb6232]
  - @opengeni/codex@0.2.5
  - @opengeni/contracts@0.12.0

## 0.5.2

### Patch Changes

- 14ce2e3: Bound model-facing textual tool output with Codex-compatible, replay-idempotent semantics, account
  for complete current model input, make compaction failure/progress transitions
  durable and convergent, and replace recursive session discovery with a compact
  paginated projection.
- Updated dependencies [14ce2e3]
- Updated dependencies [ec0697a]
  - @opengeni/codex@0.2.4
  - @opengeni/contracts@0.11.0

## 0.5.1

### Patch Changes

- Updated dependencies [6882ff2]
  - @opengeni/codex@0.2.3

## 0.5.0

### Minor Changes

- a0cb58f: Streaming exec to Connected Machines over the op-stream protocol (server half).
  When a runner advertises the `op_stream` capability (persisted from its connect
  Hello onto the enrollment) and `OPENGENI_AGENT_OP_STREAM_ENABLED` is on
  (default off), selfhosted exec streams as sequenced, acked, credit-flowed
  frames: no reply-size wall (retention-bounded, typed on overflow), blip-proof
  collection (re-attach + replay, blake3-verified byte-exact), and idempotent
  starts keyed by a durable per-tool-call op id so a re-dispatched turn attaches
  to the already-running command instead of re-running it. The legacy monolithic
  exec remains the permanent fallback wire form. The events bus gains an
  op-stream subscribe/publish accessor on the same managed NATS connection.

### Patch Changes

- ad4502a: Make the workbench and console dependency-safe, keep list identities stable, preserve caught error causes, isolate desktop consent tests from real transports, and enforce warning-free repository lint plus aggregate React tests in CI.
- ec508d4: Proactive context compaction now actually fires on the codex-subscription path: codex models declare their real (empirically measured) context window instead of inheriting the 1.05M global default, and the default compaction trigger moves from 60% to 90% of the declared window — compact as late as possible now that the window base is honest, with the reactive compact-on-reject ladder absorbing any overshoot.
- 0805620: Make active-sandbox pointer swaps establishment-safe. A swap or create-time seed to a target no turn can establish (a non-group Modal sibling, or an unknown backend kind) is now rejected before the epoch-fenced pointer commit with a typed rejection `code`, leaving the pointer and epoch untouched. At turn start a persisted pointer whose target is structurally unestablishable (a deleted sandbox row, a Modal sibling, or an enrollment-less selfhosted row) is reset to the session home under the epoch fence and announced with a new `session.route.reconciled` event, honoring a concurrent higher-epoch swap rather than clobbering it. A null pointer resolves to the session home backend, and the routing proxy's per-op cache is keyed on the full `(activeEpoch, activeSandboxId)` tuple so a clear-to-null re-lands the next op on home rather than a stale swapped-to session. Adds the optional `SwapActiveSandboxResponse.code` discriminant and the `session.route.reconciled` session event type to the public contracts and SDK wire types.
- faf1487: Add workspace-local, holder-fenced Codex subscription leases with deterministic
  fairness across worker replicas, explicit allocator eligibility, and
  failure-classified same-turn failover. All-exhausted active goals now persist one
  generation- and policy-fenced capacity waiter, wake from authoritative reset
  timers or revisioned capacity mutations, survive Temporal restart and
  continue-as-new, and enqueue at most one normal continuation without synthetic
  user messages, full-turn replay, provider/model rewriting, or automatic
  entitlement redemption.

  Expose a generic accepted-turn policy-scope and per-scope unavailable-diagnostic
  seam for future named pools while resolving exact live/frozen same-turn reuse
  before membership filtering. Preserve manual versus policy pin semantics and
  session-sharded cache affinity without moving an in-flight lease or the legacy
  workspace pointer for policy homes.

- b804fd4: Add provider-neutral git credential contracts and runtime sandbox token-file seeding for GitHub, GitLab, and Azure DevOps. Sandboxes now provision `gh`, `glab`, and `az` wrappers that read current token files at invocation time without storing token values in manifests.
- 726cf2c: Make Connected Machine (selfhosted) control ops resilient: bounded retry of pre-admission DRAINING backpressure (patient ~60s budget for exec, short ~5s for other ops) and of a single transient TIMEOUT (read-only idempotent ops only — a timed-out mutation is never re-issued), a separate exec deadline distinct from the short control timeout (new `OPENGENI_SANDBOX_SELFHOSTED_EXEC_TIMEOUT_MS` / `OPENGENI_SANDBOX_SELFHOSTED_CONTROL_TIMEOUT_MS`, default 2min/30s), and actionable, human-language error copy for over-limit payloads, capacity backpressure, and exec-deadline termination.
- 9d4283d: Per-workspace model/provider hard-block policy. A new `workspace_model_policies` table (NULL = unrestricted) lets a workspace strictly allowlist which providers and/or exact model ids may serve its turns. Enforced twice: a 422 at every API model choke point (user message, queued-turn update, scheduled task, and session creation — where the EFFECTIVE model, `payload.model ?? deployment default`, is vetted, since an omitted model stamps the deployment default onto the session), and authoritatively in the worker immediately after turn model resolution, where a blocked provider/model throws `WorkspaceModelPolicyBlockedError` before any model call — including the legacy null-resolution fallback to the built-in OpenAI/Azure client, which is attributed to the built-in's own provider id so blocking the built-in also closes that path. Goal continuations that inherit a blocked model recover to the session's allowed default or pause the goal visibly with a truthful rationale. New `GET/PUT /v1/workspaces/:workspaceId/model-policy` routes (read / admin) manage the policy. Workspaces without a policy row behave exactly as before. This exists so a codex-subscription workspace can be fail-closed to codex: a turn may wait or fail loud, but can never fall through to a paid provider.
- Updated dependencies [ec508d4]
- Updated dependencies [58c78c6]
- Updated dependencies [04d7595]
- Updated dependencies [0805620]
- Updated dependencies [faf1487]
- Updated dependencies [b125213]
- Updated dependencies [b804fd4]
- Updated dependencies [4a25bfc]
- Updated dependencies [3148404]
- Updated dependencies [e4d3569]
- Updated dependencies [5942493]
- Updated dependencies [a5f58f9]
- Updated dependencies [9d4283d]
  - @opengeni/codex@0.2.2
  - @opengeni/contracts@0.10.0

## 0.4.0

### Minor Changes

- 1e7a243: Support PRIVATE-registry Modal sandbox images via `OPENGENI_MODAL_IMAGE_REGISTRY_SECRET`.

  The Agents-extension Modal backend resolves `OPENGENI_MODAL_IMAGE_REF` (and any pack
  `sandboxImage` that overrides it) with `Image.fromRegistry(tag)` and no secret, so it could
  only pull PUBLIC images. New optional setting `modalImageRegistrySecret` (env
  `OPENGENI_MODAL_IMAGE_REGISTRY_SECRET`) names a Modal Secret holding `REGISTRY_USERNAME` +
  `REGISTRY_PASSWORD`; when set, the runtime resolves that Secret and pre-builds
  `fromRegistry(tag, secret)` ONCE per worker process (`ensureModalRegistryImage`, awaited in
  `createOpenGeniWorker` boot) and the Modal provider selects it via
  `ModalImageSelector.fromImage(...)`. When unset the behavior is byte-identical to today's
  public-image path (and the modal SDK is never loaded for it). Resume/attach turns never pull
  the image, so they are unaffected.

## 0.3.0

### Minor Changes

- 602db89: Add Toolspace programmatic tool access for sandboxes.

  The new `toolspace:call` permission is an explicit, session-bound delegated grant for sandbox code. When `OPENGENI_TOOLSPACE_ENABLED=true`, worker turns mint a narrow `ogd_` token to a sandbox token file and expose `OPENGENI_TOOLSPACE_URL`; the first-party MCP route uses that token to compose the session's safe first-party, capability-backed, and per-session MCP tools, with approval-required tools denied as MCP `isError` results.

### Patch Changes

- Updated dependencies [602db89]
  - @opengeni/contracts@0.9.0

## 0.2.6

### Patch Changes

- Updated dependencies [7bfe593]
  - @opengeni/contracts@0.8.0

## 0.2.5

### Patch Changes

- 5ca067f: ClientConfig gains optional `serverVersion` (the release-train version baked into official server images, surfaced on /healthz and /v1/config/client); the unused `PageInfo`/`paginated()` exports are removed — list endpoints deliberately return bare arrays, and the events route's cursor scheme is the documented exception.
- Updated dependencies [5ca067f]
  - @opengeni/contracts@0.7.0

## 0.2.4

### Patch Changes

- dbe3a19: Keep the stock `.env.example` shell-sourceable and aligned with boot-time settings validation.
- Updated dependencies [e513236]
  - @opengeni/contracts@0.6.0

## 0.2.3

### Patch Changes

- Updated dependencies [15deca0]
  - @opengeni/contracts@0.5.0

## 0.2.2

### Patch Changes

- 5962dd0: Republish the closure so published manifests reference `@opengeni/contracts@^0.4.0`. The previous `^0.3.0` ranges exclude 0.4.0 under 0.x caret semantics, causing consumers to nest a stale contracts copy that lacks the current export surface.
- Updated dependencies [5962dd0]
  - @opengeni/codex@0.2.1

## 0.2.1

### Patch Changes

- Updated dependencies [548e307]
  - @opengeni/contracts@0.4.0

## 0.2.0

### Minor Changes

- 2170732: Publish the full Stage C `@opengeni/*` runtime closure to npm so external hosts can consume OpenGeni from published packages instead of vendored workspace tarballs.

  The release pipeline now builds every publishable package, rewrites every published `workspace:*` dependency to a concrete semver range, rewrites source entry points to dist entry points for every publishable package, and leaves only leaf-only non-runtime packages ignored.

### Patch Changes

- Updated dependencies [2170732]
  - @opengeni/codex@0.2.0
