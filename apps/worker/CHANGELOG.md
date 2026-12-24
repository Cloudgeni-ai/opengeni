# @opengeni/worker-bundle

## 6.61.1

### Patch Changes

- Updated dependencies [e4c9e6f]
  - @opengeni/db@6.61.1
  - @opengeni/core@6.61.1
  - @opengeni/documents@6.61.1
  - @opengeni/events@6.61.1
  - @opengeni/orchestrator@6.61.1
  - @opengeni/agent-proto@6.61.1
  - @opengeni/antigravity-subscription@6.61.1
  - @opengeni/capabilities@6.61.1
  - @opengeni/codemode@6.61.1
  - @opengeni/codex@6.61.1
  - @opengeni/config@6.61.1
  - @opengeni/contracts@6.61.1
  - @opengeni/decisions@6.61.1
  - @opengeni/github@6.61.1
  - @opengeni/interaction@6.61.1
  - @opengeni/jev@6.61.1
  - @opengeni/network@6.61.1
  - @opengeni/observability@6.61.1
  - @opengeni/runtime@6.61.1
  - @opengeni/sdk@6.61.1
  - @opengeni/storage@6.61.1
  - @opengeni/subscriptions@6.61.1
  - @opengeni/tool-gateway@6.61.1
  - @opengeni/vaults@6.61.1
  - @opengeni/vaults-bitwarden@6.61.1
  - @opengeni/vaults-keeper@6.61.1
  - @opengeni/vaults-onepassword@6.61.1
  - @opengeni/vaults-protonpass@6.61.1
  - @opengeni/xai-subscription@6.61.1

## 6.61.0

### Patch Changes

- ec86ecf: Speed up Usage → Activity by reading summaries for complete UTC days and hours. Partial periods and recent corrections still use the original records.
- Updated dependencies [ec86ecf]
- Updated dependencies [b6c33b5]
- Updated dependencies [c979328]
- Updated dependencies [03ad2ad]
- Updated dependencies [e78588c]
- Updated dependencies [2b3ea24]
- Updated dependencies [b4ecf03]
- Updated dependencies [6058c5a]
- Updated dependencies [9327051]
- Updated dependencies [e0a076c]
- Updated dependencies [afce87f]
- Updated dependencies [9409a8e]
- Updated dependencies [c8e46bb]
- Updated dependencies [c82720a]
- Updated dependencies [f7df82d]
- Updated dependencies [1c5b98f]
- Updated dependencies [6796821]
- Updated dependencies [d8cff18]
  - @opengeni/db@6.61.0
  - @opengeni/contracts@6.61.0
  - @opengeni/sdk@6.61.0
  - @opengeni/runtime@6.61.0
  - @opengeni/config@6.61.0
  - @opengeni/core@6.61.0
  - @opengeni/network@6.61.0
  - @opengeni/codex@6.61.0
  - @opengeni/interaction@6.61.0
  - @opengeni/documents@6.61.0
  - @opengeni/events@6.61.0
  - @opengeni/orchestrator@6.61.0
  - @opengeni/capabilities@6.61.0
  - @opengeni/codemode@6.61.0
  - @opengeni/decisions@6.61.0
  - @opengeni/github@6.61.0
  - @opengeni/observability@6.61.0
  - @opengeni/storage@6.61.0
  - @opengeni/tool-gateway@6.61.0
  - @opengeni/vaults@6.61.0
  - @opengeni/vaults-bitwarden@6.61.0
  - @opengeni/vaults-keeper@6.61.0
  - @opengeni/vaults-onepassword@6.61.0
  - @opengeni/vaults-protonpass@6.61.0
  - @opengeni/xai-subscription@6.61.0
  - @opengeni/jev@6.61.0
  - @opengeni/agent-proto@6.61.0
  - @opengeni/antigravity-subscription@6.61.0
  - @opengeni/subscriptions@6.61.0

## 6.60.0

### Patch Changes

- fcdb3e3: The artifact materializer's codec children no longer fail or hang at start-up on hosts with many CPUs or when several start at once. Their process limit used to count every task of the materializer's user, including the materializer's own threads and the other children, and Bun sizes its thread pools from the CPU count. The limit is now set inside each child's own user namespace, so it counts only that child's tasks, and the child's thread pools are pinned so it needs the same few tasks on any host. `OPENGENI_ARTIFACT_MATERIALIZER_PROCESSES` keeps its default of 64 and now has a minimum of 20. The image build and CI start the child at least 4 at a time, and CI also checks that its task count does not grow with the CPU count.
- 5b51bf8: The materializer startup check now enforces the same ten-task budget on every CPU set. A child that uses fewer threads on two CPUs no longer causes a healthy four-CPU startup to fail the release check. Production limits are unchanged.
- 2d6cc67: Add organization instructions: one versioned instruction text that organization owners and admins set for every agent in every workspace of the organization. It is composed after the platform core prompt and before each workspace's own instructions, frozen per accepted turn like workspace governance, and given its own allowance on top of the composed governance size limit. New `GET`/`PUT /v1/organizations/:organizationId/instruction-policy`, `GET .../revisions/:revisionId` and `POST .../rollback` routes with matching SDK methods; agents can read it but never change it, and PostgreSQL refuses a write by anyone but the organization's owners and admins. Saves and rollbacks stay off until `OPENGENI_ORGANIZATION_INSTRUCTIONS_ENABLED=true`, which an operator sets once every turn worker composes organization instructions.
- e8e86af: An organization or personal Sandbox Environment's provider image is refreshed again when a chat in another workspace uses it. The refresh now reads the version in the workspace its rows live in, which the turn's materialized environment names (`homeWorkspaceId`). Before, it looked in the chat's workspace, never found the version, and asked again on the next turn every day. A verification whose version or change is not in its workspace now fails as `RigVerificationTargetNotFoundError`, whose wording the logs keep.

  A scheduled run whose turn failed keeps the turn's failure code, its `recoveryHint`, a capacity wait's reason and, for a subscription refusal, its refusal class and model, in the new `scheduled_task_runs.turn_failure` column; `error` stays `scheduled_turn_failed`. A schedule whose turn found no subscription whose plan includes its model now pauses itself and tells its owner to choose another model or connect a subscription that includes it, since every later run fails the same way. Failures that clear by themselves, such as usage limits, keep the schedule running as before.

- 8fc4b25: When a chat's first request switches to another API key because the original key ran out of credit, generate its title on the answering route instead of sending it to the exhausted key.
- 7686dd4: Files move in and out of browsers and file storage without Opengeni size caps. Only the limits of the systems underneath remain: disk space, the storage backend's largest object, and Chrome's one-megabyte native messaging message.

  - Uploading into the person's own Chrome without the extension's file access has no 32 MiB limit. Bytes still go in chunks that fit Chrome's message limit, and the page now decodes them into one reused buffer and keeps the file as Blobs, so page memory stays flat however large the file is. The extension popup shows a "File uploads" section with a button to the extension's settings page when file access is off, since direct access is faster.
  - Browser downloads have no 5 GiB per file and 10 GiB per session limits. A download that would fill the disk, or that Chrome stops for lack of space, fails with `download_disk_full`.
  - Staging workspace files into a browser for upload has no 5 GB total and no fixed 18-minute limit. A transfer now fails only when it stops moving for two minutes, and the client joins it in bounded waits for as long as it moves. Staged files are deleted once the page that received them is gone. Saving a browser download to storage works the same way.
  - An upload action's deadline follows the size of its files instead of always allowing the controller's 20-minute maximum.
  - Sandbox file transfers (publishing a sandbox file, importing a file into a sandbox) run as jobs inside the sandbox that a repeated request joins, so no single API request is held open for a multi-gigabyte transfer. A job is an internal retained command of the sandbox: it keeps the sandbox in use while it runs, is never shown as a background command, and an abandoned one is stopped by the existing idle command containment. `POST .../artifacts/publish?respondAsync=true` answers 202 with `type: "sandbox_file_upload"` progress until the receipt is ready; the browser download save route answers 202 with state `importing`, and the recording save route with state `saving`, while they wait on such a job. The SDK follows all three.
  - The `browser_download_save` tool no longer blocks for the whole transfer. Each step asks the route to wait only as long as the time left allows (the new `waitMs` query with `respondAsync=true`, at most 90 seconds, and the SDK option of the same name), so the call provably returns by its bound. After about 150 seconds it returns the save's progress with a message to call again with the same arguments, which joins the running save, as `sandbox_file_publish` does. The save route accepts `joinRunning=true` (with `respondAsync=true`) to follow a running save of the same request under another operation id, and the SDK's new `saveBrowserDownloadStep` makes one such bounded step.
  - File storage takes files beyond one PUT's limit. `createUpload` plans S3 multipart uploads or Azure Blob blocks above a threshold (1 GiB by default) and `completeUpload` finishes them on the server; GCS keeps one signed PUT up to its 5 TiB maximum. Each upload records whether it was planned in parts, so a single-PUT upload makes no extra storage calls. Planning the same upload again reuses its part upload and signs every part again; parts already sent stay, and a part sent again replaces the earlier copy. Server-side streams use parts only above the backend's single-PUT limit, with fixed buffers, so their memory does not grow with size.
  - `POST /v1/files/uploads` accepts `multipart: true` and returns `parts` for large files. Clients that do not send `multipart` get one PUT as before, and a 413 that says to send parts when a file is larger than one PUT. The SDK's `uploadFile` sends parts four at a time and resends a failed part after a randomized, growing pause.
  - Browser download saves and sandbox file publishing upload in parts when the browser controller says it can send them; older controllers keep one PUT up to the backend's single-PUT limit. The upload reaper aborts the parts of an expired upload and deletes the object even if the abort fails.
  - On AWS, the runtime role also needs `s3:ListMultipartUploadParts` and `s3:AbortMultipartUpload`; the Terraform module grants them, and docs/deployment.md lists them for self-managed buckets.

  Changes that API consumers must handle:

  - The browser download failure code `download_quota_exceeded` is renamed `download_disk_full`, since the only remaining reason is a full disk. Clients that match on the old code must match the new one.
  - `GET /v1/config` reports `fileUploads.maxSizeBytes` as the storage backend's largest object (5 TiB on S3-compatible storage and GCS, about 190 TiB on Azure Blob) instead of 5 GB. Files above the backend's single-PUT limit (5 GB on S3, 5000 MiB on Azure) must be uploaded with `multipart: true`.
  - `browser_download_save` may now return a progress result (optional `state`, `operationId`, `downloadId`, optional `transferredBytes` and `sizeBytes`, and `message`) instead of the receipt; Code Mode and other tool callers that read `destinationPath` or `fileId` must check for `state` first.

  During a rolling deploy, while replicas of the old and new versions both serve. The old version has no transfer jobs: it publishes a sandbox file and imports a browser download synchronously inside one request.

  - Old replicas publish sandbox files with one PUT up to 5 GB and refuse larger files. A publish that lands on an old replica uploads the whole file again from the start under the same object key; the result is the same bytes.
  - An upload planned in parts by a new replica cannot be completed by an old one; the next request on a new replica completes it.
  - The old save route ignores `waitMs` and `joinRunning`. It imports synchronously, holding the request for the whole import, so a `browser_download_save` step that lands on an old replica can outlast the tool's bound, and a step that follows a running save under a new operation id starts a fresh save there instead of joining it.
  - The old import writes its own temporary file (`.opengeni-download-<operation>-<frame>.tmp`) and commits it from the API, while a new replica's job writes `.opengeni-download-<operation>.tmp` and commits inside the job. If both run for the same save, the destination checks let only one write the file, and the other fails as if something else had created the destination.
  - Old replicas and workers do not read the new `purpose` column. On Connected Machines and compute sandboxes they may list an internal transfer job as a background command, and an old worker may report its end like one and wake the session. Old workers also do not run a settled job's cleanup, so its job directory and any partial import file stay until a new replica's next launch or settle on that sandbox removes them.
  - Migration 2075 adds `purpose` to retained processes and background commands, `internal_output_tail` to background commands, `transfer_partial_path` to retained processes, and the upload plan columns; old replicas ignore them.

- Updated dependencies [cb0301b]
- Updated dependencies [2d6de27]
- Updated dependencies [fce46ac]
- Updated dependencies [9e517c7]
- Updated dependencies [23ab07f]
- Updated dependencies [2d6cc67]
- Updated dependencies [14ef71d]
- Updated dependencies [e8e86af]
- Updated dependencies [7686dd4]
  - @opengeni/contracts@6.60.0
  - @opengeni/runtime@6.60.0
  - @opengeni/db@6.60.0
  - @opengeni/config@6.60.0
  - @opengeni/core@6.60.0
  - @opengeni/sdk@6.60.0
  - @opengeni/observability@6.60.0
  - @opengeni/storage@6.60.0
  - @opengeni/capabilities@6.60.0
  - @opengeni/codemode@6.60.0
  - @opengeni/codex@6.60.0
  - @opengeni/decisions@6.60.0
  - @opengeni/documents@6.60.0
  - @opengeni/events@6.60.0
  - @opengeni/github@6.60.0
  - @opengeni/interaction@6.60.0
  - @opengeni/orchestrator@6.60.0
  - @opengeni/tool-gateway@6.60.0
  - @opengeni/vaults@6.60.0
  - @opengeni/vaults-bitwarden@6.60.0
  - @opengeni/vaults-keeper@6.60.0
  - @opengeni/vaults-onepassword@6.60.0
  - @opengeni/vaults-protonpass@6.60.0
  - @opengeni/jev@6.60.0
  - @opengeni/agent-proto@6.60.0
  - @opengeni/antigravity-subscription@6.60.0
  - @opengeni/network@6.60.0
  - @opengeni/subscriptions@6.60.0
  - @opengeni/xai-subscription@6.60.0

## 6.59.1

### Patch Changes

- d5576a9: A retained file read that fails because temporary storage credentials expired or are still being renewed counts as a read whose cause can't be told (`retained_attachment_unavailable`): the turn gets its few retries and continues once the credentials are renewed, instead of failing as refused storage. On AWS S3 with the SDK's default credentials (for example a web identity role, IRSA), STS can answer the hourly renewal with an HTTP 400 such as `IDPCommunicationError` that AWS documents as passing, and S3 answers an expired session token with `ExpiredToken`. Storage that refuses access for good (access denied, bad keys, a missing bucket or object) still fails the turn at once.

  Throttling and request timeouts count as storage that can't answer right now, whatever their HTTP status: AWS STS throttles a credential renewal with HTTP 400 (`Throttling`), and S3 answers a request timeout with HTTP 400 (`RequestTimeout`). Such a turn waits for storage like any other outage instead of failing as refused.

  A turn waiting for file storage that also loses its database connection while recording the wait keeps recovering while workers of different versions run side by side during a deploy.

- Updated dependencies [d5576a9]
  - @opengeni/storage@6.59.1
  - @opengeni/core@6.59.1
  - @opengeni/documents@6.59.1
  - @opengeni/agent-proto@6.59.1
  - @opengeni/antigravity-subscription@6.59.1
  - @opengeni/capabilities@6.59.1
  - @opengeni/codemode@6.59.1
  - @opengeni/codex@6.59.1
  - @opengeni/config@6.59.1
  - @opengeni/contracts@6.59.1
  - @opengeni/db@6.59.1
  - @opengeni/decisions@6.59.1
  - @opengeni/events@6.59.1
  - @opengeni/github@6.59.1
  - @opengeni/interaction@6.59.1
  - @opengeni/jev@6.59.1
  - @opengeni/network@6.59.1
  - @opengeni/observability@6.59.1
  - @opengeni/orchestrator@6.59.1
  - @opengeni/runtime@6.59.1
  - @opengeni/sdk@6.59.1
  - @opengeni/subscriptions@6.59.1
  - @opengeni/tool-gateway@6.59.1
  - @opengeni/vaults@6.59.1
  - @opengeni/vaults-bitwarden@6.59.1
  - @opengeni/vaults-keeper@6.59.1
  - @opengeni/vaults-onepassword@6.59.1
  - @opengeni/vaults-protonpass@6.59.1
  - @opengeni/xai-subscription@6.59.1

## 6.59.0

### Patch Changes

- adace2c: Portable compaction on Chat Completions routes, including Gemini through Antigravity, now summarizes on the same prepared request as the chat's ordinary requests: the same system instruction, tool declarations, settings (output cap included) and history, with the checkpoint prompt and a text-only instruction appended. The checkpoint reads the prompt cache the chat already warmed instead of re-reading the whole conversation uncached. Its stored summary is held to the compaction output budget, and only a `stop` finish counts as a summary. A checkpoint inside a turn stores the same history as before. An idle or `/compact` checkpoint on these routes now prepares the agent first, as on Responses and Claude, so it stores the same form they do: the turn's current context items stay ahead of the summary.
- d8f8390: A turn whose history needs a stored file (an uploaded image, a pasted text or a retained screenshot) now waits while Opengeni's own object storage can't be reached, instead of failing the chat after five quick retries. A store that is down or restarting (connection refused, a timeout, a DNS failure, an HTTP 5xx or throttling) is a dependency wait like Opengeni's own tool service: no retry budget, retries that settle at one a minute, and the chat shows that it is waiting for file storage. A read that can never succeed (the object is missing, its bytes no longer match their checksum, or storage refuses access or is not configured) now fails the turn at once with `retained_attachment_unreadable` and says retrying won't help. A read whose cause can't be told keeps the five retries it had.

  Images in the web and desktop app (agent icons, avatars, logos, attachment thumbnails and previews) that failed to load while their server was unreachable now load again by themselves once it is back, without a page reload: they show their fallback and are tried again after growing pauses, and at once when the page comes back into view, the connection returns or another image recovers.

- 9bc57aa: Under a model route fallback, a turn's model request events now name the route each request was sent on (the fallback route after the chosen route refused it), matching the usage they record. Calls of the same turn now follow the turn's probe of an exhausted route: a call made while the probe is in flight waits for its outcome, and a session title generated by its own workflow is routed after the turn's request instead of before it, so it no longer stays on the fallback route once the probe has switched the turn back.
- Updated dependencies [95fbc4a]
- Updated dependencies [12343f7]
- Updated dependencies [adace2c]
- Updated dependencies [c236bc7]
- Updated dependencies [d8f8390]
- Updated dependencies [95fbc4a]
- Updated dependencies [9bc57aa]
  - @opengeni/contracts@6.59.0
  - @opengeni/runtime@6.59.0
  - @opengeni/sdk@6.59.0
  - @opengeni/db@6.59.0
  - @opengeni/storage@6.59.0
  - @opengeni/capabilities@6.59.0
  - @opengeni/codemode@6.59.0
  - @opengeni/codex@6.59.0
  - @opengeni/config@6.59.0
  - @opengeni/core@6.59.0
  - @opengeni/decisions@6.59.0
  - @opengeni/documents@6.59.0
  - @opengeni/events@6.59.0
  - @opengeni/github@6.59.0
  - @opengeni/interaction@6.59.0
  - @opengeni/observability@6.59.0
  - @opengeni/orchestrator@6.59.0
  - @opengeni/tool-gateway@6.59.0
  - @opengeni/vaults@6.59.0
  - @opengeni/vaults-bitwarden@6.59.0
  - @opengeni/vaults-keeper@6.59.0
  - @opengeni/vaults-onepassword@6.59.0
  - @opengeni/vaults-protonpass@6.59.0
  - @opengeni/jev@6.59.0
  - @opengeni/agent-proto@6.59.0
  - @opengeni/antigravity-subscription@6.59.0
  - @opengeni/network@6.59.0
  - @opengeni/subscriptions@6.59.0
  - @opengeni/xai-subscription@6.59.0

## 6.58.0

### Patch Changes

- f5ebdfb: Keep completed tool results during recovery when another function in the same response fails before the batch returns.
- cdbab11: The artifact materializer's codec child starts reliably again under its production limits. Since the materializer is compiled with Bun 1.5, the child's runtime reservations (mimalloc's 1 GiB arena, JavaScriptCore's self-sizing structure heap, glibc's per-thread arenas and a larger executable) could fill the address-space limit before the codec ran, so start-ups aborted depending on the limit and CPU count and the pods crash-looped. The child now runs with every runtime reservation pinned to a fixed size, and its address-space allowance is derived from those sizes and the executable's size, so the memory budget is memory the codec can use and the JIT stays on. The default child memory budget rises from 512 MiB to 1 GiB, so the memory a child can really use stays about where it was before (the JavaScript heap used to borrow mimalloc's 1 GiB reservation on top of the budget). The materializer image runs tini as PID 1 so sandbox processes are reaped and no longer exhaust the child's process limit. The image build starts the child 200 times under the production limits for the default and smallest budgets, CI repeats that through the full sandboxed launcher, and a failed start names the limits it ran under. The Helm chart renders the materializer's numeric settings as integers.
- c06fa87: Session archives (the bundle and transcript of an archived chat, and the files the secret history scrub rewrites) are now compressed with a 128 MiB zstd window and long-distance matching, still at level 9. Chat histories repeat content far apart, which the old window could not see: a real 210 MB bundle shrinks from 31.7 MB to 25.4 MB at the same CPU time, using about 90 MiB more memory while a large file is written. The decoded bytes are unchanged. Existing archives read back as before, and every default zstd decoder reads the new ones.
- c762352: Workspace captures no longer write a separate tree-index object next to each manifest. Nothing read it: the manifest carries the same tree and is what every reader loads. A new operator command, `bun run operator:workspace-capture-storage-sweep`, reports (and with `--apply` removes) capture objects no reader can reach: tree-index objects from older releases, objects of failed captures, and objects no capture row names that are older than a day. Keys an available capture names are never deleted. See docs/workspace-capture-storage.md.
- Updated dependencies [fb22da1]
- Updated dependencies [41f0038]
- Updated dependencies [9719678]
- Updated dependencies [41fcff4]
- Updated dependencies [6309d81]
- Updated dependencies [296c064]
- Updated dependencies [715569b]
- Updated dependencies [6ff4131]
- Updated dependencies [412fd9f]
- Updated dependencies [c06fa87]
- Updated dependencies [4a00a0b]
- Updated dependencies [340e61e]
- Updated dependencies [d87cd55]
- Updated dependencies [4a00a0b]
- Updated dependencies [7dcc7cc]
- Updated dependencies [c762352]
  - @opengeni/contracts@6.58.0
  - @opengeni/db@6.58.0
  - @opengeni/runtime@6.58.0
  - @opengeni/config@6.58.0
  - @opengeni/sdk@6.58.0
  - @opengeni/core@6.58.0
  - @opengeni/storage@6.58.0
  - @opengeni/orchestrator@6.58.0
  - @opengeni/network@6.58.0
  - @opengeni/capabilities@6.58.0
  - @opengeni/codemode@6.58.0
  - @opengeni/codex@6.58.0
  - @opengeni/decisions@6.58.0
  - @opengeni/documents@6.58.0
  - @opengeni/events@6.58.0
  - @opengeni/github@6.58.0
  - @opengeni/interaction@6.58.0
  - @opengeni/observability@6.58.0
  - @opengeni/tool-gateway@6.58.0
  - @opengeni/vaults@6.58.0
  - @opengeni/vaults-bitwarden@6.58.0
  - @opengeni/vaults-keeper@6.58.0
  - @opengeni/vaults-onepassword@6.58.0
  - @opengeni/vaults-protonpass@6.58.0
  - @opengeni/xai-subscription@6.58.0
  - @opengeni/jev@6.58.0
  - @opengeni/agent-proto@6.58.0
  - @opengeni/antigravity-subscription@6.58.0
  - @opengeni/subscriptions@6.58.0

## 6.57.0

### Minor Changes

- 90509d5: Add a default-off personal Google Antigravity subscription adapter for managed deployments. Sign-in uses the OAuth client of Google's Antigravity CLI (the deployment supplies its id, secret and redirect) and the person pastes back the code Google shows; every request is then written the way that CLI writes it. Opengeni owns Gemini tool calls and history. A missing grant or model never routes the request to a paid Gemini API.
- 65b1206: Let an organization's API-key model route continue on another of its routes when the provider definitively refuses because the account is exhausted. A route entry in the model account fallback order (`"organization-openai/*": ["organization-azure-openai/*"]`) names the routes that serve the same model under the same upstream id. The refused request runs again at once on the next eligible route in the same model call, for the agent, compaction and session titles, and usage is recorded on the route that served it. The exhausted route is skipped for five minutes, then probed, and the first success switches back. State is shared through the new `model_route_exhaustions` table. The session's chosen model never changes, and turns without an eligible fallback behave as before.
- f1a565d: The Postgres orchestrator now repairs work that stopped progressing. Once a minute, one control worker looks for sessions, turns, wake-ups, scheduled tasks and background jobs that are past due, and moves them on through the engine's normal path, so nothing runs twice. Every case is counted in `opengeni_orchestrator_stuck_work_total{kind,action}` and logged with its ids, and the Helm chart adds alerts for repairs, for work that stays stuck and for a checker that stops reporting. Nothing changes with the default Temporal engine. See "Stuck work" in `docs/postgres-orchestrator.md`.
- f1a565d: Opengeni can run without Temporal. Set `OPENGENI_ORCHESTRATOR=postgres` to run session loops, turn dispatch, background jobs and scheduled tasks on PostgreSQL. Temporal stays the default, and nothing changes unless you set it.

  - `OPENGENI_ORCHESTRATOR` (`temporal` or `postgres`, default `temporal`) picks the engine for new work.
  - `OPENGENI_ORCHESTRATOR_DRAIN` (`auto`, `true` or `false`, default `auto`) keeps the other engine running until the work it owns has finished, so you can switch and switch back without stopping chats.
  - `OPENGENI_ORCHESTRATOR_TURN_LEASE_MS` (default 60000), `OPENGENI_ORCHESTRATOR_MAX_SESSION_LOOPS` (default 512), `OPENGENI_ORCHESTRATOR_CONTROL_POOL_MAX` (default 10) and `OPENGENI_ORCHESTRATOR_TURN_POOL_MAX` (default 3) tune the Postgres engine.
  - Temporal settings in `runOpenGeniWorker` and the API are optional when the Postgres engine is selected. Existing options and exports are unchanged.
  - Helm (`orchestrator.backend`, `orchestrator.drain`), Terraform (`orchestrator`, `temporal.mode = "none"`) and local development can install Opengeni without a Temporal server.

  See `docs/postgres-orchestrator.md` for the design and the switch-over steps.

- 0aad95c: Workspace archive tars that nothing references any more can now be retired. Until now a published archive was never deleted, so superseded revisions and every archive of a sandbox whose chats were deleted or archived stayed in object storage forever. The sandbox reaper can now list the archive prefix, keep unreferenced archives in a quarantine and, once they have stayed unreferenced for the whole quarantine, delete them one exact key at a time. It is off by default: set `OPENGENI_SANDBOX_ARCHIVE_RETIREMENT=preview` to only record what would go, and `enforce` to delete. `OPENGENI_SANDBOX_ARCHIVE_RETIREMENT_QUARANTINE_MS` (default 7 days) and `OPENGENI_SANDBOX_ARCHIVE_RETIREMENT_MIN_AGE_MS` (default 24 hours) tune it, and `bun run operator:sandbox-archive-retirement-summary` shows what enforce would delete. The database routines it needs are granted in a later release; until then the sweep reports itself unavailable. Object storage adapters gain an optional `listObjects`.

### Patch Changes

- 7c35d1a: The Steer route accepts `delivery: "add_or_send"`: the message is added to the running turn, which reads it at its next model step and keeps going without being replaced; its pending approvals and questions stay open. It needs only Send's permission. When nothing is running, or the running turn cannot read it as its own sender's input, it runs as its own turn like a Send that never steers or replaces a wait. `steerMessage` in the SDK takes the new option.

  Hosts that authorize sessions themselves now see `session.append` at the `/steer` HTTP gate, as on `/composer-draft/submit`; `session.steer` is still checked for `steer` and `steer_or_send`.

- 425c5e6: Agent steps, tool calls and routed sandbox operations now report where their time goes, by phase, so the work between one model response and the next request can be attributed.
- 46a15d5: Automatic context compaction now runs only when it can shrink the request. When the part of a request compaction cannot shrink (instructions, tool schemas, kept messages, the current turn) was already above a model's automatic limit, the worker used to compact after every model step, replacing the model's newest tool results with a summary each time, until a repeated checkpoint failed the turn with `context_compaction_failed`. An automatic checkpoint now waits until the history since the previous checkpoint is at least the summary budget (20,000 tokens on ordinary windows); one that cannot shrink the request no longer fails a turn whose request still fits the model's real window. An idle checkpoint request with too little new history is skipped with the new `too_little_new_history` reason. Overflow, request-size, stored-size and image triggers and `/compact` are unchanged.
- ee2dcc8: Self-hosted deployments can transcribe meetings, dictation and the live transcript with Amazon Transcribe in their own AWS account, signed with the deployment's AWS identity. `OPENGENI_AWS_TRANSCRIBE_REGION` turns it on; nothing changes without it.

  Recorders name the live protocols they speak, so a client from before Amazon Transcribe gets a clear "update the app" refusal instead of a live transcript it cannot open. The console now allows the live transcript connections of ElevenLabs, OpenAI and Azure OpenAI as well.

- e87bcbe: A turn waiting for model capacity now costs workflow work in proportion to its checks and wakes, not to the minutes it waits. Two things made a waiting turn start a new workflow run about once a minute. First, its next check was pinned to the 60-second lifetime of the accounts' model lists, because each check read the lists again and every fresh list's expiry counted as a reason to look again. Now only a list that alone keeps a usable account from the turn sets a recheck at its expiry, and otherwise the waiter's own backoff of one to fifteen minutes applies. Second, the wait started a new workflow run before every sleep. Now it keeps checking in one run until that run's history reaches 250 events, which still keeps replay short when many waiting turns wake together. A wake, Pause, Steer or Cancel that arrives while a check is running now triggers another check at once, and every capacity change still wakes waiting turns immediately. Workflows already running keep replaying as recorded.
- f7081ae: When an agent is refused for a missing card (opening a browser or a computer on the Free plan), the chat now shows Add a card at that step right away, and still shows it when the chat is opened again later: the refusal is recorded as a new session event, `sandbox.card_required`. Back from adding the card it is verified without another step, and the chat it was added from continues by itself. A chat embedded in another product opens the card page in the person's browser instead, which confirms the card on the Billing page; the embedded chat says so up front, watches for the card, and is continued with a message once the card is added. The agent is told to point to that prompt instead of starting card setup itself or sending the person to payment settings.

  Verifying a card for the Free plan now works from a chat and from Billing. An agent acting as the organization's owner can start card verification and hand over the Stripe page; before, its call was refused with "Only the organization owner can add its card" even for the owner. Billing shows Verify your card while the organization still needs one, since a card saved under Payment details does not count.

- 53e31d0: Claude no longer reads Opengeni's inert search text as its own earlier words. A Claude web search that can no longer continue never ran and is left out of later requests, and a search result that cannot be sent back natively becomes a labelled search record in the next user message instead of text in Claude's reply. Claude had copied that text into its next visible message. Searches stored before this change keep exactly what their earlier requests sent, so no conversation loses its prompt cache.

  A Claude message that only copies that older text is now hidden from the chat transcript, counts as an empty reply, and is replayed as a short note. Copies stored before this change keep their bytes.

- 06e2474: A workspace or organization compaction limit saved for a Claude subscription model now applies whichever of the model's IDs a turn runs under. The same model is listed as `claude/<model>`, `workspace-claude-subscription/<model>` and `organization-claude-subscription/<model>`; the limit was read only under the exact ID it was saved with, so a turn resolving the model under another ID kept compacting at the model's default. When more than one ID holds a value the lower one applies, and saving or resetting a limit now clears the model's other IDs.
- f17a642: Credential profile variables now reach commands on Opengeni compute sandboxes. Before, a command got them only when it also used a secret reference.
- 078fba8: Large shell outputs are truncated faster on compute sandboxes, Connected Machines, Modal and durable Docker and local shells. Set `OPENGENI_SANDBOX_SDK_OUTPUT_TRUNCATION=1` to switch back to the previous implementation.

  Compute and Connected Machine file reads wait for each chunk before checking access for the next one, restoring the original timing of permission checks.

- f1a565d: A reply that comes with a web search or a generated image is now saved to the conversation in the same write that shows it, like any other reply. Before, a worker that stopped between showing such a reply and saving it left a recovered turn that answered a second time.
- 14c55da: Knowledge vector indexing keeps working while work remains and takes turns between organizations. One pass used to embed at most 2 jobs of 32 chunks every 15 seconds (256 chunks per minute), in strict oldest-first order, so one large import held back every other organization's new entries. A pass now runs rounds until nothing is due or its time budget is spent, paced by a long-run chunk cap (256 chunks per minute by default) that holds across passes and control workers: each request waits until the cap allows its own chunks, so a one-chunk note is sent within a quarter of a second instead of after a full round's allowance, a job waits only after its funding and other gates have passed (outside its transaction, which is rolled back first so the gates' writes such as the frozen billing mode are not kept, with every gate run again in the transaction that sends the request) so a job that will not be sent never delays the next one, a request's chunks are counted when it is sent, a rate below the configured round sends smaller requests, and an indexing request is sent once (`embedMany(texts, { retry: false })`; the job's backoff retries it, search requests keep the client's retries), so any 60 seconds hold at most the rate plus one round, and the claim gives one place to the longest-waiting job and the others to one job per organization in turn. Every per-batch gate (funding, allowances, usage limits, EU residency) is unchanged. New settings: `OPENGENI_KNOWLEDGE_INDEX_JOBS_PER_ROUND` (4), `OPENGENI_KNOWLEDGE_INDEX_CHUNKS_PER_REQUEST` (32), `OPENGENI_KNOWLEDGE_INDEX_PASS_BUDGET_MS` (180000; 0 restores one round per pass) and `OPENGENI_KNOWLEDGE_INDEX_MAX_CHUNKS_PER_MINUTE` (256; raise it up to your embedding provider's quota, 0 removes the cap for unlimited indexing). The cap is a long-run limit, not a promise of unchanged embedding usage: the old schedule reached 256 chunks a minute only with full 32-chunk jobs (a backlog of one-chunk notes went at 8 a minute), while the new pass uses the cap whenever work is due. Size provider headroom from the burst bound, the cap plus one round in any 60 seconds (384 chunks with the defaults), leaving room for search traffic. A chunk is a Knowledge excerpt of up to 1,200 UTF-16 code units with the entry title added (`OPENGENI_DOCUMENT_CHUNK_SIZE` does not change it); token usage depends on the text, so measure representative inputs. New control-worker metrics: `opengeni_knowledge_index_chunks_embedded_total`, `opengeni_knowledge_index_jobs_total`, `opengeni_knowledge_index_passes_total`, `opengeni_knowledge_index_oldest_due_wait_seconds` and `opengeni_knowledge_index_due`. A locked job never hides a due job behind it from the claim. A pass ends itself inside its five-minute activity timeout: no round starts after the pass budget (at most 4:00, read immediately before each claim), and at a fixed hard stop at 4:30, or whenever the activity is cancelled, no further request starts, the request in flight is aborted (`embedMany(texts, { signal })`) and the jobs the round had not finished go back to the queue due at once, without a backoff or a failed attempt (`outcome="released"`, `ended="hard_stop"`); a request the provider answered before the stop keeps its own outcome, stored or failed with its backoff. Migrations 2048 and 2049 are rolling.
- e8af5f1: Agents can reach the right passage of a long Knowledge source. A `knowledge_search` card now says where its passage starts (`at`, the character offset `knowledge_get` accepts) and lists up to two further matching passages of the same entry in `more`. A card with an offset also names the revision that was searched (`revisionId`), which the reader passes to `knowledge_get` with the offset, so an entry republished between the search and the read cannot shift the text under it; a revision that is no longer readable is refused (`found: false`, `reason: "revision_not_readable"`) and never answered from another revision. `knowledge_get` takes `find`, a phrase or a few words, and returns where they occur in the entry and a page that starts at the first match; it reads the stored text, so it also works while the vector index is pending or search has fallen back to keywords. When the phrase occurs nowhere in the entry, `find` lists the places where the most of its words occur close together as whole words, in reading order, and `more` with an `offset` past the last match continues with exactly the matches one long listing would show next. A page opened by `find` leads with at most a quarter of `maxChars`, so the match starts inside even a short page, and no page starts or ends inside a surrogate pair. Reads without `find` return what they returned before.

  Both agent search tools ask for up to three matching passages per entry (migration 2035, rolling); index chunks that share text with a passage already chosen do not count towards the three. HTTP and SDK lists and `knowledge_prepare_save` still return one excerpt per entry. `@opengeni/db` exports `KNOWLEDGE_SEARCH_MAX_PASSAGES` and the `passages` option of `listKnowledgeEntries`; `@opengeni/core` exports `readKnowledgeContent`, `findKnowledgePassages` and `knowledgeEntryNotFound`.

- 1dad585: An agent's next turn no longer waits for the previous turn's workspace snapshot when it can start at once, a goal's next turn no longer waits for the turn-end workspace capture, and a child's result reaches its parent before the child's own turn-end capture. The capture checks for new work more cheaply, keeps its review revision when the next turn must still wait, and a past-deadline wait that a later turn already answered no longer makes it check repeatedly. On the Postgres engine, looking up a workflow's latest run reads one row per queue instead of every run it kept.
- 86641c3: Postgres orchestrator (`OPENGENI_ORCHESTRATOR`) fixes for workspaces listed to run on it. With the default Temporal engine and no workspace listed, one thing changes: a start of a background workflow (a session title, a recording, a video, a credential renewal) whose Temporal request hangs now fails after 30 seconds and is retried by its caller.

  - Background commands keep their cloud credentials after their turn while a worker's Postgres engine is still starting. The renewal now starts at once instead of being retried for up to 4 minutes and then removed.
  - A workflow start whose Temporal request hangs no longer holds up a workspace move indefinitely. Each start now has 30 seconds to reach its engine and is retried after that.
  - A worker whose job lanes or schedules fail to start after its Postgres engine starts no longer refuses its listed workspaces' new work meanwhile.
  - A process with `OPENGENI_ORCHESTRATOR_DRAIN=false` no longer starts a listed workspace's work on Temporal or runs its sessions' Temporal turns. It refuses those workspaces' new work and logs an error naming them. If only the cutover marker is left after a rollback, it logs one warning to clear it.
  - After a rollback from a Postgres primary, a retried agent publish move is no longer started again on Temporal.

- ee9a6ad: Realtime voice calls get three fixes. Messages from other agents and finished-worker results that wait for the session agent during a call now reach the voice as labelled, silent context it must not say as its own status. A turn that ends with `wait_for_input` now gives the call its `reply` as the turn's answer even when no person's message started the turn, such as the turn that placed an agent call; `turn.completed` still records `reply` only for a turn that answers a person's message. A delegation that repeats the call's latest delegation word for word, while that work is still running and the person has said nothing new, no longer restarts the work: the running turn answers through the newest delegation instead. A call now starts with only the earlier conversation (the person's words and the assistant's replies): the compaction checkpoint summary is no longer replayed as if the person said it, the agent's developer context items are no longer replayed as voice instructions, and the voice instructions say that history may be out of date rather than calling it authoritative.
- 4e641c5: Record one usage row for every meeting transcript, also when nobody is charged for it (credit billing off, or the workspace's own key): the audio sent to the model and its estimated provider cost, under the meeting's recording and version.
- 9d28b33: Record the usage a provider bills for Responses requests that do not complete. A failed or incomplete response's reported usage was dropped because the request failed before its usage reached the turn, and a request interrupted after the provider created it (cancelled, disconnected, or superseded by new user input) was recorded with zero tokens or not at all. Each such call now leaves one Insights call fact marked `failed`, `incomplete` or `interrupted` (new nullable `model_call_facts.response_status`), with the provider-cost estimate and no credit charge. An interrupted call reports no usage, so its fact records a local estimate of the request and streamed output, marked by the new nullable `model_call_facts.usage_estimated`. Retries are separate responses and are never double counted.
- cb38486: Recover a child's result without reporting it twice when its worker stops after recording a workspace revision. If a turn deferred its recovery snapshot for queued work but cannot release its sandbox, try the normal checkpoint while the turn still owns the box.
- f1a565d: A turn recovered after its answer was committed no longer answers twice. When an attempt is interrupted (a Pause, a lost lease, a worker death or a database restart) after it committed its reply but before the turn settled, the next attempt settles the turn with that reply instead of calling the model again. A repeated final answer (a write retried after a lost commit acknowledgement, or a settlement copy) is no longer appended to the session a second time. This applies to both the Temporal and the Postgres engine.
- f1a565d: A reply is saved to the conversation in the same write that shows it. Before, a worker that stopped right after a reply was shown, before the reply reached the conversation, left a recovered turn that answered a second time. This applies to both the Temporal and the Postgres engine.
- 66bff87: Restore the previous tool output behavior so agents can edit development configuration without automatic credential-format masking. This also withdraws the added OpenAPI credential-echo masking. Existing saved-secret redaction remains in place. Previously stored output is unchanged.
- af0973d: Workspace archive storage can be watched, and the retirement dry run and summary ship in the API image. Each completed listing of `sandbox-archives/v1/` (with `OPENGENI_SANDBOX_ARCHIVE_RETIREMENT` at `preview` or `enforce`) now publishes `opengeni_sandbox_archive_storage_objects{state}` and `_bytes{state}` (referenced, busy, too young, unreferenced, ignored; they add up to every listed object), `opengeni_sandbox_archive_storage_unreferenced_objects{cause}` and `_bytes{cause}`, and `opengeni_sandbox_archive_storage_listed_timestamp_seconds`, so a deployment can alert when archive storage grows. Migration 2050 replaces the observing definer in place (same decisions, still withheld from the runtime) so that it also returns bytes per class and, for each unreferenced sandbox group, why nothing names it: older revisions of a group with a lease row, a deleted chat, chats that are all archived, a chat restored after its sandbox was forgotten, or no chat. The dry run reports archives of groups with no lease row by those causes, with group counts, no longer reads the private ledger, and connects as the runtime when `OPENGENI_MIGRATIONS_DATABASE_URL` is not set. `bun run operator:sandbox-archive-retirement-dry-run` and `bun run operator:sandbox-archive-retirement-summary` now run from `/app` in the API image. `@opengeni/db` exports `sandboxArchiveUnreferencedCauses`; `SandboxArchiveObservation` gains the byte fields and `unreferencedGroups`, and `SandboxArchiveDryRun` drops its per-key `unreferenced` list.
- 5eff72a: The `azure` sandbox preparation profile no longer saves the Azure CLI sign-in in the workspace. A managed sandbox's home directory is its workspace, so the CLI's default `~/.azure`, with the deployment's service principal secret and token cache in plain files, was saved in workspace archives and snapshots and restored into later sandboxes. The sign-in now lives in `/tmp/opengeni-azure-cli` on the sandbox, outside the workspace; a replaced or restored sandbox signs in again at the start of its next turn, and agent commands use that sign-in as before. Terminals use it too where the sandbox's commands run as root; on a sandbox whose commands run as another user the hook cannot tell login shells about the new directory, so `az` in a terminal there is not signed in until `AZURE_CONFIG_DIR=/tmp/opengeni-azure-cli` is exported in it. Connected Machines are unaffected.

  At the start of a turn the hook removes the earlier sign-in files from `.azure` in the workspace when they name the deployment's service principal and nothing wrote them for 95 minutes, and leaves settings, extensions and other files alone. Archives and snapshots taken before the upgrade still contain the old copy. Modal's `snapshot_filesystem` persistence and Opengeni compute save the whole machine, so their copies contain the new directory too.

  When the hook refuses to sign in (an `AZURE_CONFIG_DIR` inside the workspace, a sign-in directory it does not own, or an earlier sign-in it cannot remove), the turn starts without the sign-in and the agent is told not to run `az login` itself. A sign-in that the Azure CLI itself refuses, for example for a wrong secret, is now reported the same way; without a subscription configured it used to pass unnoticed.

  **Operators who use the `azure` profile: rotate the service principal secret after upgrading.** New sandboxes sign in with the new secret. A sandbox that is already running keeps the environment it was created with, so it keeps the old secret until it is replaced: keep the old secret valid until the running sandboxes have been replaced, then revoke it. Leave `AZURE_CONFIG_DIR` unset in the sandbox environment. See "Azure CLI sign-in in sandboxes" in `docs/credentials.md`.

- d60a05b: An old timer can no longer start a new run after a schedule moves, pauses or switches to manual. Saving a schedule now leaves a durable retry if the API stops before installing the timer. Runs already accepted keep their original execution.
- f1a565d: A calendar scheduled task runs once on the night the clocks change, also where Temporal fires it a second time at another local time. Temporal fires a 01:30 Europe/Oslo schedule again at 02:30 summer time on the night the clocks go back, and on Lord Howe Island fires 02:15 at both 02:30 and 02:45 on the night they go forward; the second fire now merges into the run that already happened. Fires at the schedule's own time run as before, and a fire of a schedule's earlier time that is processed after an edit moved it does not take the edited time's run.
- 5a9ca36: PostgreSQL connections are now named after the service that opened them, so `pg_stat_activity`, server logs and pooler statistics tell the API, the control and turn workers and the artifact services apart. `PGAPPNAME` is honoured when set; otherwise `createDb` takes a new `serviceName` option and falls back to the entry script's name. A writing connection's name ends with ` [opengeni-writer-v2]`, the receipt the database checks before trusting it with the current content protocols; migration 2028 accepts that suffix alongside the exact name earlier releases set, so old and new binaries work side by side during a rolling deploy. LISTEN connections are named `<service>:session-list` and `<service>:orchestrator-listen`, and migration runs `<service>:migrate`.
- 4e641c5: Record stateless token counts and provider costs separately from credit charges on billing usage events. Chat completions now accept the same optional reporting label as embeddings and decisions. Opengeni's own Knowledge and tool-search embedding requests and every dictation call now leave one usage record each, and a decision served by an Azure resource is recorded as Azure.
- 4f2c135: Keep previously shown pasted text and file receipts stable when another paste arrives or the input budget changes. New pastes that do not fit remain readable as files.
- 6781695: A turn of a chat that runs an agent reaches its tool preparation a little sooner. Two database reads of tool-context preparation (the agents whose Can use rules apply to the chat, and whether the chat's history holds a tool-search router) used to run one after another, each waiting for the step before it. They now start together with the workspace, video and Skill metadata reads, after the native-link check, and are joined where each was read before, so the first failure, the events and their order, and the prepared tools are the same. This removes one or two sequential database transactions from the path between a turn's credentials and its `tools` phase for a chat that runs an agent, was started by another chat, belongs to a Slack agent, or carries an agent configuration. A chat with none of those is unchanged.
- f1a565d: Two transient failures before the first model call no longer leave a message unanswered. A database login refused with 28P01 (invalid password, as during an app-role password rotation) now retries the turn with backoff instead of parking the session until someone acts or failing the turn. One failed lookup of the internal tools address (`OPENGENI_MCP_INTERNAL_URL`) is looked up again with a short bounded backoff instead of failing the turn; a persistent failure still fails as before. Both orchestrator engines get both fixes.
- 3c656f1: An agent's next turn starts right away when input that starts it arrives during or just after the previous turn, such as a child result, an agent message, a command result while the agent waits, or an answer to the agent's question or the end of its deadline. The turn-end workspace capture now stops when the next turn would start, as it already did for a queued message. Input that only waits, such as a notice during a wait or a result while a person is asked a question, lets the capture finish. A goal's next turn still starts after the capture.
- 3c2168e: A failed turn's recorded `failureOrigin` now uses the same attribution as the turns metric, so a turn that failed because the customer's own MCP server could not connect is recorded as `customer_tool_server` on `turn.failed`, not `platform`. Both read one value, computed once, so they cannot differ again. The managed analytics failure export (`host_export_claim_failure_sidecars`, migration 2055) exports `customer_tool_server` too; before, only the four older values passed.

  A model stream that fails after the provider started answering (HTTP 200, an event other than the start marker, no terminal response), and that nothing more specific classifies, now fails the turn with the additive code `provider_stream_failed`. In practice this is the in-stream error frame the OpenAI SDK raises, for example on OpenAI-compatible Chat Completions endpoints. Claude's `event: error` and the Responses terminal failures our routes classify already have their own codes, which they keep; for them only the new log applies. A Claude in-stream permission error and a Codex or xAI subscription `response.failed` are not logged. The runtime marks such an error where the provider model's own stream rejects (`observeProviderStream`), and only when it is the provider's own in-stream error: the OpenAI SDK's error for an in-stream frame (no HTTP status), Claude's `event: error` (now tagged `streamEvent` on `AnthropicRequestError`) or a Responses terminal failure. An HTTP error response to a fresh request inside the same stream (for example a Claude `pause_turn` continuation) and a connection failure are not. An error in our adapters or in our handling of its events, and an aborted request, are never marked. The record keeps authored copy ("The model provider ended its response with an error.") with the provider's own text as `detail`, plus the provider's `providerErrorCode` and `providerErrorType` when they are short identifiers. It stays non-retryable, as it was without a code. On a provider the customer connects and pays for, its `failureOrigin` is `customer_provider`; on a deployment-paid provider it stays `platform`. An error the provider labels a rejected request (for example `invalid_request_error`, or a bare `400`) keeps its uncoded platform record. Clients that do not know the code show the recorded copy with the provider's text behind Details; the web app also classifies that provider text as it did before.

  SDK users: for such a failure `OpenGeniChatError.code` is now `provider_stream_failed` (was `turn_failed`) and its `message` is the authored copy; the provider's own text is in `error.event.payload.detail`.

  The worker logs one content-free warning, "model stream failed after first byte", for such a failure: the attempt's correlation key, the provider and model labels other worker logs already carry, the provider kind, timings, the recorded failure code, the error class, the provider's error code and type, and its HTTP status when present. Never the message or the request. A Stop, Pause or worker shutdown while the provider is answering is not logged.

- a8cddd7: Keep turns on healthy workers when the database is slow: a turn heartbeats while it is claimed, and a quiescence receipt waiting on the database releases only its own attempt instead of draining the worker.
- 3cd6382: A drain, drain retry or warm checkpoint of a box whose workspace has not changed since its last saved archive no longer downloads that whole archive from object storage to re-verify it. The archive locator now records the provider version that its upload readback verified (`versionTokenSha256` on `WorkspaceArchiveObjectRef`). When the box's in-place tar hash matches, one HEAD that shows the same version and size proves the stored object. Older locators are read and hashed once without a local copy, then record their version. `uploadWorkspaceArchiveSpool` returns the verified version, and the new `verifyStoredWorkspaceArchiveObject` proves a stored object. An unchanged capture is now a `StoredWorkspaceArchive` (`kind: "stored_object"`) in `VerifiedWorkspaceArchivePayload`, and `VerifiedHostWorkspaceArchive` loses its `revalidated` field. New metrics count archive bytes moved per storage backend and purpose (`opengeni_workspace_archive_object_bytes_total`) and the bytes each drain or checkpoint capture moved (`opengeni_workspace_capture_transfer_bytes`).
- e4f01dd: Keep worker connections available for turn cancellation within the existing exit deadline. Report incomplete drains and count confirmed lost dispatches across recovery paths.
- e94eaab: Workspace capture reads untracked files once per repository instead of twice, and its failure and slow-capture logs now show how long each sub-read took.
- f114c1e: New sessions on the built-in OpenAI/Azure route can now reuse a prompt prefix that their workspace's other sessions already cached. For GPT-5.6 and later models (including GPT-6.x), the built-in route now sends `prompt_cache_key` as a one-way hash of the workspace id instead of the session id. OpenAI's prompt-caching guide says the key is not needed to optimize caching on those models and only separates cache accounting, so with a key per session every new session had to write its whole prompt to the cache again. Different workspaces keep different keys and the raw id is never sent. Older models, registry providers, Codex and Claude are unchanged, and so is everything the model sees. Set `OPENGENI_OPENAI_PROMPT_CACHE_KEY_SCOPE=session` to restore per-session keys.
- Updated dependencies [477c90a]
- Updated dependencies [7c35d1a]
- Updated dependencies [32664c5]
- Updated dependencies [425c5e6]
- Updated dependencies [90509d5]
- Updated dependencies [1586a89]
- Updated dependencies [e8e5cdf]
- Updated dependencies [46a15d5]
- Updated dependencies [ee2dcc8]
- Updated dependencies [a3006e1]
- Updated dependencies [dcdcf5f]
- Updated dependencies [e87bcbe]
- Updated dependencies [f7f24ea]
- Updated dependencies [ab4a1b0]
- Updated dependencies [f7081ae]
- Updated dependencies [8c84655]
- Updated dependencies [53e31d0]
- Updated dependencies [06e2474]
- Updated dependencies [8f2b2bb]
- Updated dependencies [be2aba5]
- Updated dependencies [f17a642]
- Updated dependencies [944b52e]
- Updated dependencies [c019bfa]
- Updated dependencies [ce08417]
- Updated dependencies [f20b4c3]
- Updated dependencies [078fba8]
- Updated dependencies [510bd9d]
- Updated dependencies [15e973a]
- Updated dependencies [e8e5cdf]
- Updated dependencies [339ca1b]
- Updated dependencies [efb1c6d]
- Updated dependencies [f61efe5]
- Updated dependencies [78fa43e]
- Updated dependencies [f61efe5]
- Updated dependencies [3535671]
- Updated dependencies [0f733ad]
- Updated dependencies [14c55da]
- Updated dependencies [e8af5f1]
- Updated dependencies [0d06d3a]
- Updated dependencies [a060fad]
- Updated dependencies [c763a5a]
- Updated dependencies [ff3612e]
- Updated dependencies [88dcf8c]
- Updated dependencies [7667aa9]
- Updated dependencies [e8e5cdf]
- Updated dependencies [368d2e9]
- Updated dependencies [1baa3af]
- Updated dependencies [8218d98]
- Updated dependencies [246af9e]
- Updated dependencies [1dad585]
- Updated dependencies [e083f49]
- Updated dependencies [308f03b]
- Updated dependencies [e81a028]
- Updated dependencies [1f3dab6]
- Updated dependencies [075253a]
- Updated dependencies [65b1206]
- Updated dependencies [3ea9228]
- Updated dependencies [86641c3]
- Updated dependencies [f1a565d]
- Updated dependencies [f1a565d]
- Updated dependencies [71c409a]
- Updated dependencies [fbd901b]
- Updated dependencies [7975545]
- Updated dependencies [408194d]
- Updated dependencies [ee9a6ad]
- Updated dependencies [4e641c5]
- Updated dependencies [9d28b33]
- Updated dependencies [bfb4eda]
- Updated dependencies [cb38486]
- Updated dependencies [f1a565d]
- Updated dependencies [2f7edd6]
- Updated dependencies [66bff87]
- Updated dependencies [d4f4399]
- Updated dependencies [e8e5cdf]
- Updated dependencies [13eec89]
- Updated dependencies [0aad95c]
- Updated dependencies [af0973d]
- Updated dependencies [5eff72a]
- Updated dependencies [ae5cf6f]
- Updated dependencies [d60a05b]
- Updated dependencies [f1a565d]
- Updated dependencies [f1a565d]
- Updated dependencies [66b65b5]
- Updated dependencies [f1a565d]
- Updated dependencies [744c41e]
- Updated dependencies [e62d8a7]
- Updated dependencies [5a9ca36]
- Updated dependencies [c6b3abd]
- Updated dependencies [45872f5]
- Updated dependencies [f1a565d]
- Updated dependencies [1d17a4b]
- Updated dependencies [1124a3d]
- Updated dependencies [4e641c5]
- Updated dependencies [3b98e76]
- Updated dependencies [4f2c135]
- Updated dependencies [72e26b4]
- Updated dependencies [aeebe5f]
- Updated dependencies [e8e5cdf]
- Updated dependencies [e8e5cdf]
- Updated dependencies [f1a565d]
- Updated dependencies [3c656f1]
- Updated dependencies [3c2168e]
- Updated dependencies [9376e20]
- Updated dependencies [f051e3b]
- Updated dependencies [3cd6382]
- Updated dependencies [cda6306]
- Updated dependencies [d393408]
- Updated dependencies [a131ac3]
- Updated dependencies [e4f01dd]
- Updated dependencies [7a5d1be]
- Updated dependencies [f114c1e]
  - @opengeni/db@6.57.0
  - @opengeni/contracts@6.57.0
  - @opengeni/core@6.57.0
  - @opengeni/sdk@6.57.0
  - @opengeni/runtime@6.57.0
  - @opengeni/observability@6.57.0
  - @opengeni/antigravity-subscription@6.57.0
  - @opengeni/config@6.57.0
  - @opengeni/subscriptions@6.57.0
  - @opengeni/github@6.57.0
  - @opengeni/documents@6.57.0
  - @opengeni/orchestrator@6.57.0
  - @opengeni/vaults@6.57.0
  - @opengeni/tool-gateway@6.57.0
  - @opengeni/capabilities@6.57.0
  - @opengeni/storage@6.57.0
  - @opengeni/codemode@6.57.0
  - @opengeni/network@6.57.0
  - @opengeni/agent-proto@6.57.0
  - @opengeni/events@6.57.0
  - @opengeni/codex@6.57.0
  - @opengeni/decisions@6.57.0
  - @opengeni/interaction@6.57.0
  - @opengeni/vaults-bitwarden@6.57.0
  - @opengeni/vaults-keeper@6.57.0
  - @opengeni/vaults-onepassword@6.57.0
  - @opengeni/vaults-protonpass@6.57.0
  - @opengeni/xai-subscription@6.57.0
  - @opengeni/jev@6.57.0

## 6.56.1

### Patch Changes

- Updated dependencies [5888465]
  - @opengeni/db@6.56.1
  - @opengeni/runtime@6.56.1
  - @opengeni/sdk@6.56.1
  - @opengeni/core@6.56.1
  - @opengeni/documents@6.56.1
  - @opengeni/events@6.56.1
  - @opengeni/codemode@6.56.1
  - @opengeni/agent-proto@6.56.1
  - @opengeni/capabilities@6.56.1
  - @opengeni/codex@6.56.1
  - @opengeni/config@6.56.1
  - @opengeni/contracts@6.56.1
  - @opengeni/decisions@6.56.1
  - @opengeni/github@6.56.1
  - @opengeni/interaction@6.56.1
  - @opengeni/jev@6.56.1
  - @opengeni/network@6.56.1
  - @opengeni/observability@6.56.1
  - @opengeni/storage@6.56.1
  - @opengeni/subscriptions@6.56.1
  - @opengeni/tool-gateway@6.56.1
  - @opengeni/vaults@6.56.1
  - @opengeni/vaults-bitwarden@6.56.1
  - @opengeni/vaults-keeper@6.56.1
  - @opengeni/vaults-onepassword@6.56.1
  - @opengeni/vaults-protonpass@6.56.1
  - @opengeni/xai-subscription@6.56.1

## 6.56.0

### Patch Changes

- @opengeni/agent-proto@6.56.0
- @opengeni/capabilities@6.56.0
- @opengeni/codemode@6.56.0
- @opengeni/codex@6.56.0
- @opengeni/config@6.56.0
- @opengeni/contracts@6.56.0
- @opengeni/core@6.56.0
- @opengeni/db@6.56.0
- @opengeni/decisions@6.56.0
- @opengeni/documents@6.56.0
- @opengeni/events@6.56.0
- @opengeni/github@6.56.0
- @opengeni/interaction@6.56.0
- @opengeni/jev@6.56.0
- @opengeni/network@6.56.0
- @opengeni/observability@6.56.0
- @opengeni/runtime@6.56.0
- @opengeni/sdk@6.56.0
- @opengeni/storage@6.56.0
- @opengeni/subscriptions@6.56.0
- @opengeni/tool-gateway@6.56.0
- @opengeni/vaults@6.56.0
- @opengeni/vaults-bitwarden@6.56.0
- @opengeni/vaults-keeper@6.56.0
- @opengeni/vaults-onepassword@6.56.0
- @opengeni/vaults-protonpass@6.56.0
- @opengeni/xai-subscription@6.56.0

## 6.55.1

### Patch Changes

- Updated dependencies [4303499]
- Updated dependencies [f9b4ca2]
  - @opengeni/contracts@6.55.1
  - @opengeni/db@6.55.1
  - @opengeni/sdk@6.55.1
  - @opengeni/capabilities@6.55.1
  - @opengeni/codemode@6.55.1
  - @opengeni/codex@6.55.1
  - @opengeni/config@6.55.1
  - @opengeni/core@6.55.1
  - @opengeni/decisions@6.55.1
  - @opengeni/documents@6.55.1
  - @opengeni/events@6.55.1
  - @opengeni/github@6.55.1
  - @opengeni/interaction@6.55.1
  - @opengeni/observability@6.55.1
  - @opengeni/runtime@6.55.1
  - @opengeni/storage@6.55.1
  - @opengeni/tool-gateway@6.55.1
  - @opengeni/vaults@6.55.1
  - @opengeni/vaults-bitwarden@6.55.1
  - @opengeni/vaults-keeper@6.55.1
  - @opengeni/vaults-onepassword@6.55.1
  - @opengeni/vaults-protonpass@6.55.1
  - @opengeni/jev@6.55.1
  - @opengeni/agent-proto@6.55.1
  - @opengeni/network@6.55.1
  - @opengeni/subscriptions@6.55.1
  - @opengeni/xai-subscription@6.55.1

## 6.55.0

### Patch Changes

- Updated dependencies [3ecd3f2]
- Updated dependencies [c8cc9dc]
- Updated dependencies [daead38]
  - @opengeni/sdk@6.55.0
  - @opengeni/contracts@6.55.0
  - @opengeni/db@6.55.0
  - @opengeni/codemode@6.55.0
  - @opengeni/runtime@6.55.0
  - @opengeni/capabilities@6.55.0
  - @opengeni/codex@6.55.0
  - @opengeni/config@6.55.0
  - @opengeni/core@6.55.0
  - @opengeni/decisions@6.55.0
  - @opengeni/documents@6.55.0
  - @opengeni/events@6.55.0
  - @opengeni/github@6.55.0
  - @opengeni/interaction@6.55.0
  - @opengeni/observability@6.55.0
  - @opengeni/storage@6.55.0
  - @opengeni/tool-gateway@6.55.0
  - @opengeni/vaults@6.55.0
  - @opengeni/vaults-bitwarden@6.55.0
  - @opengeni/vaults-keeper@6.55.0
  - @opengeni/vaults-onepassword@6.55.0
  - @opengeni/vaults-protonpass@6.55.0
  - @opengeni/jev@6.55.0
  - @opengeni/agent-proto@6.55.0
  - @opengeni/network@6.55.0
  - @opengeni/subscriptions@6.55.0
  - @opengeni/xai-subscription@6.55.0

## 6.54.0

### Patch Changes

- c02efe0: Keep Claude Messages system instructions in the same blocks across worker restarts, releases and compaction checkpoints. A rolling migration adds a nullable split offset to prompt epochs. Existing epochs keep their exact text and adopt a block layout on their first upgraded request.
- 793550d: Allow operators to select a verified independent tar for a lost Modal workspace. Restore it to a new sandbox without replacing managed checkpoints or changing automatic recovery.
- Updated dependencies [50d660f]
- Updated dependencies [7dbe138]
- Updated dependencies [f433c7e]
- Updated dependencies [cc0e031]
- Updated dependencies [e93f90b]
- Updated dependencies [c02efe0]
- Updated dependencies [793550d]
- Updated dependencies [6f41c83]
- Updated dependencies [d162fe5]
- Updated dependencies [e329042]
- Updated dependencies [db7b80e]
- Updated dependencies [53a8436]
- Updated dependencies [6a5dc12]
  - @opengeni/runtime@6.54.0
  - @opengeni/config@6.54.0
  - @opengeni/core@6.54.0
  - @opengeni/contracts@6.54.0
  - @opengeni/db@6.54.0
  - @opengeni/storage@6.54.0
  - @opengeni/sdk@6.54.0
  - @opengeni/observability@6.54.0
  - @opengeni/tool-gateway@6.54.0
  - @opengeni/documents@6.54.0
  - @opengeni/github@6.54.0
  - @opengeni/capabilities@6.54.0
  - @opengeni/codemode@6.54.0
  - @opengeni/codex@6.54.0
  - @opengeni/decisions@6.54.0
  - @opengeni/events@6.54.0
  - @opengeni/interaction@6.54.0
  - @opengeni/vaults@6.54.0
  - @opengeni/vaults-bitwarden@6.54.0
  - @opengeni/vaults-keeper@6.54.0
  - @opengeni/vaults-onepassword@6.54.0
  - @opengeni/vaults-protonpass@6.54.0
  - @opengeni/jev@6.54.0
  - @opengeni/agent-proto@6.54.0
  - @opengeni/network@6.54.0
  - @opengeni/subscriptions@6.54.0
  - @opengeni/xai-subscription@6.54.0

## 6.53.1

### Patch Changes

- Updated dependencies [17a3720]
- Updated dependencies [4f0231a]
- Updated dependencies [01fc90c]
- Updated dependencies [0ff0917]
  - @opengeni/db@6.53.1
  - @opengeni/core@6.53.1
  - @opengeni/runtime@6.53.1
  - @opengeni/sdk@6.53.1
  - @opengeni/documents@6.53.1
  - @opengeni/events@6.53.1
  - @opengeni/codemode@6.53.1
  - @opengeni/agent-proto@6.53.1
  - @opengeni/capabilities@6.53.1
  - @opengeni/codex@6.53.1
  - @opengeni/config@6.53.1
  - @opengeni/contracts@6.53.1
  - @opengeni/decisions@6.53.1
  - @opengeni/github@6.53.1
  - @opengeni/interaction@6.53.1
  - @opengeni/jev@6.53.1
  - @opengeni/network@6.53.1
  - @opengeni/observability@6.53.1
  - @opengeni/storage@6.53.1
  - @opengeni/subscriptions@6.53.1
  - @opengeni/tool-gateway@6.53.1
  - @opengeni/vaults@6.53.1
  - @opengeni/vaults-bitwarden@6.53.1
  - @opengeni/vaults-keeper@6.53.1
  - @opengeni/vaults-onepassword@6.53.1
  - @opengeni/vaults-protonpass@6.53.1
  - @opengeni/xai-subscription@6.53.1

## 6.53.0

### Patch Changes

- 247c09e: An MCP connect that ends after its turn was cancelled is now recorded as `cancelled` in `opengeni_mcp_lifecycle_operations_total` and logged at info level, instead of as a `failed` connect with `mcp_connect_failed` and `mcp_transport_failed` warnings, so a person stopping their own turn no longer fires the strict-connect failure alert. Timeouts and transport errors before any cancellation are still `failed`.
- e826d80: A meeting's decoded audio is kept in files while its transcript is made and while its speakers are scanned, instead of in the worker's memory, so a long meeting no longer raises the worker's memory with its length. Each piece sent to the model is read from the file on its own. A 77-minute two-track meeting's transcript took the worker to about 950 MB instead of 1.2 GB, and no audio stays held between pieces. `RecordingDiarizer.diarize` and `scan` may be given a `RecordingAudioFile` (`path`, `mimeType`, `fileName`) instead of the audio's bytes.
- a261f01: A private file streamed into a sandbox over stdin (secret files, the secret leak ledger, placement-private writes and the browser controller's private files) can no longer leave a process in the sandbox waiting for its input. Before, if the provider's stdin write failed or the writer stopped, the decoder waited on stdin until the sandbox stopped. Now its read ends at a limit (the caller's own wait plus 60 seconds, plus one second per 64 KiB). The command then fails, and its partial files are removed. A payload that arrives short now also fails, instead of being decoded truncated. Sandbox environment verification also stops retrying command cleanup once it stops waiting for it, before it terminates the verification sandbox. Before, that cleanup kept calling the provider for the already-terminated sandbox.
- 6385d9e: Warm Modal sandboxes using tar can checkpoint while a browser or computer session stays attached, including between turns. The checkpoint is a recovery point, never a complete final save. A download can still be partial. Commands, viewers and direct writes continue to block tar capture, and the final save still requires an exclusive claim.

  Workers share one live tar transfer. Ordinary unpublished reads yield to new work, and unchanged archives are verified again rather than uploaded twice. Large transfers still writing bytes no longer trigger worker shutdown just because five minutes elapsed.

- 41e3736: A meeting's transcript after stop no longer competes with work nobody waits for. A live speaker scan stops when its meeting ends and keeps nothing it wrote after the end, and a meeting whose transcript fails drops its scans as a completed one already did, so voice features are not left beside the audio. Live scans and the encoding of a track's compact kept copy run at the lowest CPU priority (`nice` 19), below the transcript's own speaker models (`nice` 10).

  The worker now logs where each meeting track's time went: decoding, finding its sound, transcribing and telling speakers apart, plus how much an earlier scan had already gone through and how long the speaker models waited for memory and ran. These fields (`decodeMilliseconds`, `prepareMilliseconds`, `soundMilliseconds`, `transcribeMilliseconds`, `diarizeMilliseconds`, `speakerReusedMilliseconds`, `speakerModelChunks`, `speakerWaitedMilliseconds`, `speakerRanMilliseconds`, and the scan's `audioMilliseconds`, `previouslyScannedMilliseconds`, `scannedMilliseconds`, `elapsedMilliseconds`) pass the public telemetry boundary as non-negative numbers. `RecordingDiarizer.diarize` and `scan` take an optional `onRun` callback with the run's figures (`RecordingDiarizerRun`).

- a4fcc6a: Turns start faster: the turn worker now keeps 8 database connections warm between turns instead of 4. After a turn's claim commits, its reads start together on seven connections (eight for a Codex subscription turn), so with four warm the last three waited 50 to 100 ms each for a new connection, and one of them was the read `turn.started` depends on. In production that wait added about 35 to 56 ms to a claim of 354 to 446 ms. Each turn worker holds 8 idle backends between turns instead of 4; the pool maximum of 10 and the connection budget are unchanged, and `OPENGENI_WORKER_DATABASE_WARM_CONNECTIONS` still overrides the floor.
- Updated dependencies [202ba39]
- Updated dependencies [5c73aa3]
- Updated dependencies [d55eb56]
- Updated dependencies [1b2f0ba]
- Updated dependencies [ebd90b4]
- Updated dependencies [f8d9edf]
- Updated dependencies [e046b81]
- Updated dependencies [247c09e]
- Updated dependencies [cf7086d]
- Updated dependencies [a1bc39f]
- Updated dependencies [e826d80]
- Updated dependencies [2b9baf6]
- Updated dependencies [a261f01]
- Updated dependencies [6385d9e]
- Updated dependencies [41e3736]
- Updated dependencies [79767a9]
- Updated dependencies [d1b36e0]
- Updated dependencies [48de3a3]
- Updated dependencies [76c1c1c]
  - @opengeni/contracts@6.53.0
  - @opengeni/runtime@6.53.0
  - @opengeni/codex@6.53.0
  - @opengeni/db@6.53.0
  - @opengeni/config@6.53.0
  - @opengeni/core@6.53.0
  - @opengeni/observability@6.53.0
  - @opengeni/agent-proto@6.53.0
  - @opengeni/github@6.53.0
  - @opengeni/sdk@6.53.0
  - @opengeni/capabilities@6.53.0
  - @opengeni/codemode@6.53.0
  - @opengeni/decisions@6.53.0
  - @opengeni/documents@6.53.0
  - @opengeni/events@6.53.0
  - @opengeni/interaction@6.53.0
  - @opengeni/storage@6.53.0
  - @opengeni/tool-gateway@6.53.0
  - @opengeni/vaults@6.53.0
  - @opengeni/vaults-bitwarden@6.53.0
  - @opengeni/vaults-keeper@6.53.0
  - @opengeni/vaults-onepassword@6.53.0
  - @opengeni/vaults-protonpass@6.53.0
  - @opengeni/jev@6.53.0
  - @opengeni/network@6.53.0
  - @opengeni/subscriptions@6.53.0
  - @opengeni/xai-subscription@6.53.0

## 6.52.0

### Patch Changes

- 79ae8ba: An agent's repositories can be turned off without removing them. On the agent page, every row under When it works and Repositories now has the same ⋯ and switch in the same place, removing an entry for good is in the row's ⋯ menu instead of a trash button beside it, and Repositories adds with the same + on its title as When it works. `SelectMenu` takes `trigger="icon"` to open a combobox from a small + icon button.

  - `enabled` on an agent's repositories (`AgentRepository`, `AgentRepositoryInput`). Absent means on, so existing agents need no migration. A repository that is off stays on the agent, but new chats don't open it and its GitHub triggers don't start for events about it; with every one off they start for none. Like removing one, turning it off doesn't take it out of a chat that already has it. Turning one back on restores it.
  - `PATCH /agents/:id` with `repositories` takes `enabled` per repository; an item that omits it keeps the state the agent has (a new one is on), so older clients don't turn repositories back on. Turning one on or off is not adding one and needs no GitHub access.
  - A GitHub trigger that names its own repositories doesn't start for an event about one of the agent's repositories that is off.
  - Turning on a schedule of a ready-made agent that needs a repository is refused with "Its repositories are all off" when the agent has repositories but none is on; the Enable page and the Add automation dialog say so before.

- Updated dependencies [79ae8ba]
- Updated dependencies [d6d9046]
- Updated dependencies [2eb6fba]
- Updated dependencies [8a9ab2a]
- Updated dependencies [a0f5d3c]
- Updated dependencies [bbf7e3c]
- Updated dependencies [626b967]
- Updated dependencies [42cc004]
- Updated dependencies [4c50164]
- Updated dependencies [989f5d2]
- Updated dependencies [96d2089]
- Updated dependencies [289fba6]
  - @opengeni/contracts@6.52.0
  - @opengeni/core@6.52.0
  - @opengeni/db@6.52.0
  - @opengeni/sdk@6.52.0
  - @opengeni/runtime@6.52.0
  - @opengeni/capabilities@6.52.0
  - @opengeni/codemode@6.52.0
  - @opengeni/codex@6.52.0
  - @opengeni/config@6.52.0
  - @opengeni/decisions@6.52.0
  - @opengeni/documents@6.52.0
  - @opengeni/events@6.52.0
  - @opengeni/github@6.52.0
  - @opengeni/interaction@6.52.0
  - @opengeni/observability@6.52.0
  - @opengeni/storage@6.52.0
  - @opengeni/tool-gateway@6.52.0
  - @opengeni/vaults@6.52.0
  - @opengeni/vaults-bitwarden@6.52.0
  - @opengeni/vaults-keeper@6.52.0
  - @opengeni/vaults-onepassword@6.52.0
  - @opengeni/vaults-protonpass@6.52.0
  - @opengeni/jev@6.52.0
  - @opengeni/agent-proto@6.52.0
  - @opengeni/network@6.52.0
  - @opengeni/subscriptions@6.52.0
  - @opengeni/xai-subscription@6.52.0

## 6.51.1

### Patch Changes

- Updated dependencies [0509f23]
  - @opengeni/db@6.51.1
  - @opengeni/core@6.51.1
  - @opengeni/documents@6.51.1
  - @opengeni/events@6.51.1
  - @opengeni/agent-proto@6.51.1
  - @opengeni/capabilities@6.51.1
  - @opengeni/codemode@6.51.1
  - @opengeni/codex@6.51.1
  - @opengeni/config@6.51.1
  - @opengeni/contracts@6.51.1
  - @opengeni/decisions@6.51.1
  - @opengeni/github@6.51.1
  - @opengeni/interaction@6.51.1
  - @opengeni/jev@6.51.1
  - @opengeni/network@6.51.1
  - @opengeni/observability@6.51.1
  - @opengeni/runtime@6.51.1
  - @opengeni/sdk@6.51.1
  - @opengeni/storage@6.51.1
  - @opengeni/subscriptions@6.51.1
  - @opengeni/tool-gateway@6.51.1
  - @opengeni/vaults@6.51.1
  - @opengeni/vaults-bitwarden@6.51.1
  - @opengeni/vaults-keeper@6.51.1
  - @opengeni/vaults-onepassword@6.51.1
  - @opengeni/vaults-protonpass@6.51.1
  - @opengeni/xai-subscription@6.51.1

## 6.51.0

### Patch Changes

- 68d6d49: Agents can now work in several GitHub repositories. Choose them once on the agent, in its form, on its page's Repositories section, or in a ready-made agent's setup, and every chat and run of the agent opens all of them: chats people start with it, scheduled and event runs, Slack chats and delegated chats. A job that spans several repositories needs one trigger, not one per repository.

  - `repositories` on agents (at most 10). Create, template add and `PATCH /agents/:id` take `{ githubRepositoryId, githubInstallationId }`; a new one must be in the workspace's GitHub connection and is stored with GitHub's name and default branch. Migration 1986 adds the column (empty for existing agents).
  - A schedule no longer asks for a repository. A GitHub trigger of an agent with repositories starts only for events about them unless the trigger names its own; the event's repository is still checked out.
  - A ready-made agent whose template needs a repository needs at least one, and Enable's step is now Repositories with a multi-select. Turning one of its automations on (create, edit, resume, an admin's resume) is refused with `agent_setup_incomplete` while neither the agent nor the automation has a repository (an automation that starts only on GitHub events opens each event's repository, and one that posts into an existing chat uses that chat's, so both count). An edit of an active automation is refused when it takes away the repository its runs had.
  - The agent page's per-repository trigger matrix is replaced by the agent's own list. Triggers saved with a repository condition, and schedules saved with a repository, keep working as before.

- 732ed75: gh on a Connected Machine now acts as the person for a chat with repositories attached through Your GitHub, as it does in a managed sandbox, when the machine's agent supports it. Such an agent advertises `Capabilities.github_gateway_proxy`; each of the chat's commands then carries `ExecRequest.github_gateway`, and the agent runs a GitHub gateway proxy private to that command, so gh reaches GitHub only through the Opengeni personal gateway with the command's short-lived pass, never the machine's own login. No Node.js or Bun is needed on the machine. When the person's identity can't be used, gh fails with the same reason and reconnect link as Git. Older agents keep the machine's own gh login, and the workspace layout says which applies. `run_on` exec from an exact agent attempt now carries the same Your GitHub Git (and gh) environment as that attempt's commands.

  - `@opengeni/agent-proto`: `Capabilities.github_gateway_proxy` and `ExecRequest.github_gateway` (`GitHubGatewayProxy`).
  - `@opengeni/runtime`: `takeGitHubGatewayRequest`, `githubGatewayRequestEnvironment` and `GITHUB_GATEWAY_REQUEST_ENV`; Connected Machine sessions take `githubGatewayProxySupported`; `workspaceFilesystemLayout` takes `connectedMachineGitHubGateway`.
  - `@opengeni/core`: `@opengeni/core/git-credentials` holds the run Git credential minter and the Connected Machine Your GitHub environment, and adds `personalGitExecEnvironmentForAttempt` for `run_on`.

- Updated dependencies [68d6d49]
- Updated dependencies [21a4479]
- Updated dependencies [21a4479]
- Updated dependencies [732ed75]
  - @opengeni/contracts@6.51.0
  - @opengeni/core@6.51.0
  - @opengeni/db@6.51.0
  - @opengeni/sdk@6.51.0
  - @opengeni/agent-proto@6.51.0
  - @opengeni/runtime@6.51.0
  - @opengeni/capabilities@6.51.0
  - @opengeni/codemode@6.51.0
  - @opengeni/codex@6.51.0
  - @opengeni/config@6.51.0
  - @opengeni/decisions@6.51.0
  - @opengeni/documents@6.51.0
  - @opengeni/events@6.51.0
  - @opengeni/github@6.51.0
  - @opengeni/interaction@6.51.0
  - @opengeni/observability@6.51.0
  - @opengeni/storage@6.51.0
  - @opengeni/tool-gateway@6.51.0
  - @opengeni/vaults@6.51.0
  - @opengeni/vaults-bitwarden@6.51.0
  - @opengeni/vaults-keeper@6.51.0
  - @opengeni/vaults-onepassword@6.51.0
  - @opengeni/vaults-protonpass@6.51.0
  - @opengeni/jev@6.51.0
  - @opengeni/network@6.51.0
  - @opengeni/subscriptions@6.51.0
  - @opengeni/xai-subscription@6.51.0

## 6.50.0

### Patch Changes

- 3b0dccb: A provider-deadline or idle browser save whose controller no longer has the browser (404 "browser session not found" or "browser session is not active") now ends the browser as `lost` (`controller_resource_missing`), as a person's suspend already did, instead of returning it to `active`. The reaper then releases its interaction holder on its next sweep, so the box is no longer pinned until the provider deadline and the mandatory deadline save can run. The missing-controller check moved to `@opengeni/runtime` so both paths share it.
- Updated dependencies [44f6a85]
- Updated dependencies [3b0dccb]
- Updated dependencies [b5cf9bd]
- Updated dependencies [7fa96e1]
- Updated dependencies [c94d160]
- Updated dependencies [dc3542d]
- Updated dependencies [dc3542d]
  - @opengeni/contracts@6.50.0
  - @opengeni/runtime@6.50.0
  - @opengeni/sdk@6.50.0
  - @opengeni/config@6.50.0
  - @opengeni/db@6.50.0
  - @opengeni/core@6.50.0
  - @opengeni/capabilities@6.50.0
  - @opengeni/codemode@6.50.0
  - @opengeni/codex@6.50.0
  - @opengeni/decisions@6.50.0
  - @opengeni/documents@6.50.0
  - @opengeni/events@6.50.0
  - @opengeni/github@6.50.0
  - @opengeni/interaction@6.50.0
  - @opengeni/observability@6.50.0
  - @opengeni/storage@6.50.0
  - @opengeni/tool-gateway@6.50.0
  - @opengeni/vaults@6.50.0
  - @opengeni/vaults-bitwarden@6.50.0
  - @opengeni/vaults-keeper@6.50.0
  - @opengeni/vaults-onepassword@6.50.0
  - @opengeni/vaults-protonpass@6.50.0
  - @opengeni/jev@6.50.0
  - @opengeni/agent-proto@6.50.0
  - @opengeni/network@6.50.0
  - @opengeni/subscriptions@6.50.0
  - @opengeni/xai-subscription@6.50.0

## 6.49.0

### Patch Changes

- b628998: Workspace cloud identities are now ready to set up without the API. Workspace admins open Settings > Cloud identities (under Advanced; listed for workspace admins of shared workspaces) to copy the issuer, subject and audience to trust in AWS, Azure or Google Cloud, save the cloud's settings, and verify them in one step. `WorkspaceSettingsSection` in `@opengeni/react` gains `cloud`.

  The Azure CLI now signs in by itself with the workspace's Azure identity: agent commands no longer need `az login`. Before each `az` command, a small wrapper signs in with the workspace's federated token when that token has changed, so long sessions keep working after the first token expires. The Azure CLI's sign-in state is kept with the run's credentials outside the workspace folder, so it stays out of workspace archives and directory snapshots. If Azure refuses the sign-in, the command still runs, with Azure's reason; a subscription the identity cannot use leaves the CLI signed out rather than on another subscription. Azure DevOps and local `az` commands skip the sign-in, and on boxes that mount `/tmp` noexec the wrapper runs from `$HOME/.opengeni/run-credential-bin/`. Signing in as another identity with `az login`, or `az logout`, turns the automatic sign-in off for that run. AWS Secrets Manager, Azure Key Vault and Google Secret Manager now show their cloud's mark in Secrets.

  `PUT /v1/workspaces/{id}/cloud-identities/{cloud}` without `enabled` (or, for AWS, without `durationSeconds`) now keeps the saved value instead of resetting it, so editing a paused identity no longer resumes it. Send `"enabled": true` to resume.

  `PUT …/cloud-identities/{cloud}` accepts `expectedUpdatedAt`: the write applies only while the saved identity's `updatedAt` is still that, otherwise 409, and it never creates one; `null` creates one only if none is saved (409 otherwise). These version conflicts answer 409 with `details.code` `cloud_identity_changed` (`WORKSPACE_CLOUD_IDENTITY_CHANGED_CODE` in `@opengeni/sdk/workspace-integrations`), apart from other 409s. The settings page sends it with every save and Resume of a saved identity, and `null` with every new setup, so a form left open never undoes another admin's change, replaces an identity set up meanwhile, or brings back a removed one. `DELETE …/cloud-identities/{cloud}` accepts an optional body with `expectedUpdatedAt` too: it removes only that version, otherwise 409, so the settings page never removes an identity another admin saved meanwhile. Without a body it removes whatever is saved, as before.

  `POST …/cloud-identities/{cloud}/verify` adds `brief`: the cloud's reason and the fix without the role, client, issuer, subject and audience the settings page already shows; `message` keeps the full, self-contained text. For Azure with a subscription, verify now also checks the identity can read that subscription, so it no longer passes for a subscription agents can't use. The app-action review for `putWorkspaceCloudIdentity` no longer says an omitted `enabled` resumes or an omitted AWS `durationSeconds` is cleared. Copy values in `CopyField`'s `field` variant now show one copy icon inside the value instead of a labelled button.

- 996731f: A subscription turn whose leased connection is quarantined by another turn's refusal (for example a 403) now re-places onto another account within its failover bound, as the refused turns do, instead of ending with "lost access". The pre-dispatch fence reports a quarantine as `subscription_core_source_unavailable`; real loss of access stays terminal.
- 953fc78: Retiring a completed tool call's receipt no longer reads the turn's history while every event append of the session waits.

  - The call/result proof looks the pending calls up by a new `session_history_items.tool_call_id` column, derived by a trigger on every write and indexed (migrations 1979 and 1980), instead of reading the turn newest-first until both items were found. Before, a call whose pair was not written yet (a native tool search completes before the agent history holds its pair) read the entire turn under the session's append fence on every checkpoint, which held up the session's event appends for seconds on long turns.
  - The turn history sink carries a completed call's ID on every later history write until one makes its result durable, so the write that adds the pair also retires the receipt. Before, that write did not name the call and the receipt stayed until the turn settled, making every later settlement check read the turn too.
  - Rolling migration 1981 retires the completed receipts earlier releases left behind whose call and result are already in their turn's history.

- 90ac6e1: A new-chat-per-run schedule that skips overlapping runs now says so when the previous run's chat is paused with that run unfinished. Such a fire still skips, but records `scheduled_previous_run_paused` instead of `scheduled_session_not_idle`, and the owner is told once, at once, in the paused chat ("resume that chat or stop its run"), instead of a misleading "still busy" notice after a streak. The notice is withdrawn when a later run succeeds.
- 7b47ff1: Meeting speakers are told apart more reliably. Our own diarizer now uses NVIDIA's Nemotron 3 Diarization, a Streaming Sortformer that remembers every voice across the whole recording, instead of pyannote segmentation with VBx clustering, so there is no separate step guessing how many people spoke.

  - On 17 tracks of 12 real meetings scored against ElevenLabs Scribe v2, words given to the wrong speaker fell from 12.1 to 9.3 percent on average; an eight-minute meeting of four people in one room went from 50.5 to 31.7 percent.
  - The model goes through a meeting while it is recorded and keeps its small state beside the audio, so after stop only the last minutes are left. A track scanned in parts gets exactly the same speakers as one scanned at once.
  - Voice vectors still come from 3D-Speaker CAM++, so existing voiceprints keep matching. The same vectors join speakers the model split, and honour a given number or maximum of speakers.
  - Speaker detection takes about 4.2 CPU minutes per hour of audio instead of 7. Its memory is about 650 MB plus 2 MB per minute of audio (audio is now held as 16-bit floats).
  - The speaker models artifact has a new pinned digest: it gains the Sortformer model (OpenMDW-1.1) and loses the segmentation, ResNet34-LM and PLDA files, 794 MB in all. The chart's speaker models cache grows from 1 GiB to 2 GiB to hold two copies; raise it too if you override `worker.control.speakerModelsCache.sizeLimit`.
  - `RecordingDiarizer` no longer takes `callAudio`.

- 30c013a: A model response stream now counts as progressing only when an event carries model output: a content delta (text, reasoning, tool-call arguments), a finished output item, a partial image, the end of the response, or untyped data such as a chat-completion chunk. Status, structural (`response.output_item.added`, part added or done) and unknown event types keep only the silence bound alive. Before, every event except seven keepalive names counted as progress, so a wedged Codex WebSocket response that kept sending such events ran until the 30-minute whole-request deadline instead of failing after the 10-minute progress bound. Codex HTTP SSE still keeps only the silence bound. Every stream timeout now records what the stream sent (event and progress counts, the latest event type, and the time since progress), and the worker logs each failed or timed-out model request (`model request did not complete`) under the attempt's hashed `correlationId`, with reviewed public fields for the timeout class, transport and stream counts.
- Updated dependencies [3d9c709]
- Updated dependencies [af6bda6]
- Updated dependencies [b628998]
- Updated dependencies [5591d7f]
- Updated dependencies [2e865cf]
- Updated dependencies [996731f]
- Updated dependencies [566b2c2]
- Updated dependencies [f809da2]
- Updated dependencies [9b64628]
- Updated dependencies [3e8a2c7]
- Updated dependencies [290c776]
- Updated dependencies [953fc78]
- Updated dependencies [90ac6e1]
- Updated dependencies [0f58430]
- Updated dependencies [7b47ff1]
- Updated dependencies [30c013a]
- Updated dependencies [9333683]
  - @opengeni/db@6.49.0
  - @opengeni/storage@6.49.0
  - @opengeni/config@6.49.0
  - @opengeni/network@6.49.0
  - @opengeni/contracts@6.49.0
  - @opengeni/core@6.49.0
  - @opengeni/runtime@6.49.0
  - @opengeni/sdk@6.49.0
  - @opengeni/codex@6.49.0
  - @opengeni/observability@6.49.0
  - @opengeni/documents@6.49.0
  - @opengeni/events@6.49.0
  - @opengeni/github@6.49.0
  - @opengeni/capabilities@6.49.0
  - @opengeni/xai-subscription@6.49.0
  - @opengeni/codemode@6.49.0
  - @opengeni/decisions@6.49.0
  - @opengeni/interaction@6.49.0
  - @opengeni/tool-gateway@6.49.0
  - @opengeni/vaults@6.49.0
  - @opengeni/vaults-bitwarden@6.49.0
  - @opengeni/vaults-keeper@6.49.0
  - @opengeni/vaults-onepassword@6.49.0
  - @opengeni/vaults-protonpass@6.49.0
  - @opengeni/jev@6.49.0
  - @opengeni/agent-proto@6.49.0
  - @opengeni/subscriptions@6.49.0

## 6.48.0

### Minor Changes

- 845d1f0: NATS now runs with least privilege. The API, the workers and the artifact outbox dispatcher each sign in as their own NATS user, limited to the subjects they use; only the auth-callout responder may read `$SYS`, and authorization requests are sealed to its curve key (xkey). Machine agents answer control requests through a one-reply NATS response permission instead of a publish grant on every reply inbox, and the API and workers sign the control requests they send to machine agents, which agents verify once a deployment enforces signatures. See "NATS least privilege" in docs/deployment.md for the new secrets and the two-step upgrade.

  - New settings: `OPENGENI_NATS_API_USER`/`_PASSWORD`, `OPENGENI_NATS_WORKER_USER`/`_PASSWORD`, `OPENGENI_NATS_ARTIFACT_OUTBOX_USER`/`_PASSWORD`, `OPENGENI_SELFHOSTED_NATS_CALLOUT_XKEY_SEED`, `OPENGENI_SELFHOSTED_CONTROL_SIGNING_KEY` and `OPENGENI_SELFHOSTED_CONTROL_SIGNATURES_ENFORCED`. Each component falls back to `OPENGENI_SELFHOSTED_NATS_CONTROL_USER`/`_PASSWORD` while a deployment migrates.
  - `@opengeni/events` exports the component permission lists (`NATS_COMPONENT_PERMISSIONS`, `renderNatsAuthCalloutConfig`) and the control-request signing helpers; `EnrollmentCredentials` carries `controlVerificationKeys`.
  - Helm: `artifactOutboxDispatcher.natsControlPasswordSecretKey` is replaced by `natsPasswordSecretKey`; new `nats.authCallout.componentUsers`, `nats.authCallout.legacyControlUser`, `nats.authCallout.xkey` and `selfhosted.controlSignatures`.

- b5244bb: Sessions keep their system prompt and tool descriptions fixed for each live history and model (prompt epochs, `docs/prompt-epochs.md`), so releases and session state changes no longer rewrite a prefix an earlier request already sent. The session's own instructions changed mid-session arrive as one `<opengeni_session_instructions>` developer item with a line diff against the epoch's instructions (or the full text when that is smaller), a Skill save appends an `<opengeni_skill_catalog_update>` with only the changed entries instead of the whole Skill index, and Skills whose files changed without a new name or description are named in an `<opengeni_skill_updates>` item so the model reads them again. Compaction or a model switch starts the next epoch, which renders afresh. Adds migration 1938 (`session_prompt_epochs`). Existing sessions record their current render on their next request, so their bytes do not change.
- 21d4bbf: A session whose wake was lost is now woken again whatever its work is. One definition, `sessionHasWork`, says whether a session has work (the admission peek plus the producers' own machine-input wake policy, `systemUpdateMayWakeSession`), and one reconciler, `reconcileSessionWork`, wakes every session that has work and no pending or recent wake. Before, only two kinds were repaired: a recovering turn still owed its quiescence receipt or stranded by a worker death, and a child result for an idle parent with no goal. A queued prompt, an answered approval, a requested compaction, a timed-out `wait_for_input`, a child result for a parent with an active goal or any other machine input whose wake was lost stayed stranded until something else woke the session.

  - `reconcileSessionWork`, `sessionHasWork`, `systemUpdateMayWakeSession`, `classifySessionWorkReconcileFailure`, `SESSION_WORK_RECONCILE_CLOSE_GRACE_SECONDS` and `SESSION_WORK_RECONCILE_WAKE_QUIET_SECONDS` replace `repairMissingQuiescenceReceiptWakes`, `repairPendingChildTerminalResultWakes`, `classifyQuiescenceReceiptWakeRepairFailure`, `QUIESCENCE_REPAIR_CLOSE_GRACE_SECONDS` and `QUIESCENCE_REPAIR_WAKE_QUIET_SECONDS` (same values).
  - The worker logs "Session work reconciliation failed" and "Session work reconciliation row failed" instead of the two old repair messages.
  - Work that was already stranded when this release shipped is not run late. The migration records a one-time cutover (`opengeni_private.session_work_cutover_v1()`); a session stranded before it is not woken to run. A recovering turn, a capacity-waiting turn without a live capacity waiter (a live waiter resumes its own turn), or an approval or human input answered (since its current pause) before the cutover, is stopped with the existing worker-loss outcome so the person can resume it; a turn that cannot be stopped yet (its attempt still owes its quiescence receipt, or an ancestor's or the workspace's Pause holds it) gets the existing worker-loss expiry marker instead, so no claim runs a recovering one, and a recovering one owing its receipt is woken only to settle it when nothing else is pending; an approval still unanswered keeps waiting; a pending schedule fire from before the cutover is superseded and its run skipped (`scheduled_update_superseded`), even under Pause or after a later wake, and every claim of this release drops one before admission (`supersedeScheduledFiresBeforeCutover`); queued prompts and agent messages stay pending and recallable but are not dispatched on their own. Any new work for such a session makes it ordinary again. The previous release never sees these sessions: only this release selects the inventory's settlement mode. `stopStrandedBeforeCutover` is exported for this settlement.
  - An armed goal continuation whose wake was lost is woken too (without materializing anything), unless the goal materializer would decline it (held wait, compaction failure, exhausted Codex failover, capacity waiter, Pause, a turn in flight); a paced continuation's lost `goal_idle_backoff` wake is restored at its original deadline.
  - A delivered wake is no longer acknowledged while an unclaimed compaction request, an answered approval or human input, an armed goal continuation or a superseded input wait remains (`markSessionWorkflowWakeDelivered` blockers `pending_compaction`, `pending_approval_response`, `pending_goal_continuation`, `pending_input_wait`).
  - Migrations add small partial indexes on sessions with a requested compaction or an open input wait and on armed active goals, and replace the body of the existing inventory routine (same name, signature, owner and grants). The new inventory is selected by the reconciler's transaction setting; the previous release's call receives exactly its original candidates during a rolling deploy.

- a1f9d49: The worker image no longer carries the recording speaker models (427 MB, 335 MB compressed), so every worker pod, turns included, pulls a smaller image. Control workers download the pinned, checksum-verified artifact into `/var/cache/opengeni/speaker-models`; the chart mounts it as a 1Gi `emptyDir` (`worker.control.speakerModelsCache`) with a matching ephemeral-storage request, so a restarted container reuses it, and when `networkPolicy.egress` restricts egress it allows HTTPS to the registry for control workers (`worker.control.speakerModelsEgress`). A meeting transcript that would use the models (our speaker detection, voiceprints, or a text-only model's word timings) and starts before a control worker has them waits for them, then retries, instead of finishing without our speakers; near the end of its time budget it fails as `speaker_models_unavailable`, which the meetings UI explains. Other meetings never wait. Live speaker scans keep asking while a fetch is pending. The new `OpenGeniRecordingSpeakerModelsUnavailable` alert fires when a control worker has had no models for 30 minutes. Clusters that can't reach `ghcr.io` build the worker image with `--build-arg OPENGENI_WORKER_SPEAKER_MODELS=baked` (or mirror the artifact and set `OPENGENI_RECORDING_SPEAKER_MODELS_ARTIFACT`). The models publish job now fails CI when an anonymous worker can't fetch the artifact.
- 6d14672: Agents can use AWS through an IAM role, with no long-lived keys. A workspace admin sets the role with `PUT /v1/workspaces/:workspaceId/aws-role` (`putWorkspaceAwsRole` in `@opengeni/sdk/workspace-integrations`); Opengeni generates the external ID for the role's trust policy. The worker assumes the role with its own AWS identity (EC2 instance profile, EKS IRSA or Pod Identity, or environment) and gives agent commands `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_SESSION_TOKEN` and, when set, `AWS_REGION`, renewed before they expire. A refused AssumeRole shows the agent and the person why and how to fix it, without blocking the turn. Operators opt in with `OPENGENI_AWS_ROLE_CREDENTIALS_ENABLED=true`; the worker honors `AWS_ENDPOINT_URL_STS`. Setup: `docs/credentials.md#aws-iam-roles`.
- cca5130: Workspace cloud identities for AWS, Azure and Google Cloud, and cloud secret stores as vaults. Opengeni signs a short-lived token for each workspace (subject `workspace:<id>`) as its organization's OpenID Connect issuer; the customer's cloud trusts it for that workspace and agent commands get the cloud's standard variables and files, renewed before they expire: AWS keys through `AssumeRoleWithWebIdentity` (no worker AWS identity or `OPENGENI_AWS_ROLE_CREDENTIALS_ENABLED` needed), an Azure federated token file (`AZURE_FEDERATED_TOKEN_FILE`, `ARM_USE_OIDC`), and a GCP workload identity federation configuration (`GOOGLE_APPLICATION_CREDENTIALS`). Admins set them with `GET/PUT/DELETE /v1/workspaces/:workspaceId/cloud-identities[/:cloud]` and test them with `POST …/:cloud/verify` (`getWorkspaceCloudIdentities`, `putWorkspaceCloudIdentity`, `deleteWorkspaceCloudIdentity`, `verifyWorkspaceCloudIdentity`). AWS Secrets Manager, Azure Key Vault and Google Secret Manager connect as read-only vault providers that authenticate with the same identity, link per workspace like any provider vault, and resolve values at execution time. The `/aws-role` routes and external-ID roles keep working unchanged. Setup: `docs/credentials.md#cloud-identities`, `docs/external-vaults.md#cloud-secret-stores`. Installs on a private network can publish the issuer's discovery document and public keys to a public bucket (`OPENGENI_IDENTITY_ISSUER_URL`, `OPENGENI_IDENTITY_ISSUER_BUCKET`); the signing key stays in Opengeni. Organization admins rotate the signing key with `POST /v1/organizations/:organizationId/identity/rotate` (the next key is always published ahead and starts signing a day after clouds can read it; the previous one stays published) and publish again with `POST …/identity/publish` (`rotateOrganizationIdentityIssuer`, `publishOrganizationIdentityIssuer`).

### Patch Changes

- f073941: On managed sandboxes the Codemode bearer file now belongs to one turn attempt instead of one chat. Every command a turn runs names that attempt's own file in `OPENGENI_CODEMODE_TOKEN_FILE`, and the attempt seeds and renews only that file. A process left running keeps its own attempt's bearer after the attempt ends, so its Codemode calls get the `agent_attempt_caller_stale` refusal instead of following whichever turn wrote last; this matches Connected Machines, where each command already receives its own attempt's bearer. Files of other attempts are removed once their bearer has expired (65 minutes without a write). Commands a person runs through the app (terminal, file and Git operations) name no bearer file, like the box's terminal server.

  - `codemodeTokenFileForSession(manifestFile, sessionId)` is replaced by `codemodeTokenFileForAttempt(manifestFile, { sessionId, attemptId })`, and `codemodeTokenFileFromEnvironment` takes the same `{ sessionId, attemptId }` owner.
  - `buildOpenGeniAgent` requires `codemodeTokenAttemptId` together with `codemodeTokenSeed` and `codemodeTokenSessionId`.

- 424ac05: Azure OpenAI usage is priced by the deployment type that serves it. A Global Standard deployment keeps the catalogue rate; a Data Zone Standard deployment pays Azure's published Data Zone rate (+10% in the US data zone, and in the EU data zone +20% for the GPT-6 family and +10% for GPT-5.6 and the embedding models). Regional Standard, and data zones other than the US and EU, have no verified rate and stay unpriced instead of borrowing one. A built-in or registry Azure route takes its type from its residency declaration; an undeclared one is priced as Global Standard. An organization's Azure deployment, or a workspace's Azure model key, priced from a base model can now name its deployment type (`listPrice.azureDeployment`: `global`, `data_zone_us`, `data_zone_eu` or `regional`), set in the price dialog's new Deployment type field. Explicit operator and administrator rates are never changed, and usage already recorded keeps its cost.
- 35cec06: Add `GET /v1/workspaces/:workspaceId/sessions/:sessionId/details` and `client.getSessionDetails(workspaceId, sessionId)`: a cheap summary of a chat for its Details panel, from stored data and without model calls. It returns the context in use (`usedTokens`, `windowTokens`, `compactAtTokens` and `parts` by kind, summing to `usedTokens`), the chat's connectors and how many need reconnecting, the instruction layers applied, and the Knowledge scopes the chat can search. Values the server cannot know are null. The worker now records a small content-free summary of each model request with that call's usage (migration 1943), so the read takes one small row and never loads the captured request.
- 0b2aac1: A sandbox request a turn left open no longer pins its box after a Stop, a Steer, or a turn that ended after an earlier attempt paused or waited. The database now marks a turn's open requests as orphaned when the turn finishes (or when an attempt loses its worker), in the closing transaction, and refuses an open, unmarked request of a finished turn at commit. Drains, captures and containment decide from that mark instead of a list of attempt outcomes. Migration 1899 marks existing requests of finished turns.
- 3bff237: Two more deployment settings let a self-hosted deployment run with a closed egress list. `OPENGENI_PUBLIC_SKILL_SOURCES_ENABLED=false` stops public Skill search and import: the API and workers never contact `skills.sh` or `api.github.com`, the search, preview and install routes answer 404 with the reason, the agent tools and `skills_sync` refuse a public source, the web app hides the public catalog and the import from a URL, and `/v1/config/client` reports the new optional `publicSkillSources: false`. Skills uploaded directly and the built-in library keep working. `OPENGENI_REMOTE_IMAGE_FETCH_ENABLED=false` stops the API fetching images from other hosts for the console: the image proxy and the sidebar link icon route answer 404 without fetching, an icon a custom MCP server names by URL is not requested, the web app shows its own fallback without asking, and `/v1/config/client` reports the new optional `remoteImageFetch: false`. The console's image policy is unchanged, so the browser does not load those images directly either. Both default to `true`, so nothing changes unless an operator sets them.
- 01ca9c3: A pooled database connection no longer keeps alive the async context of the query that opened it or last used it. On Bun, a socket's handlers and a timer's callback capture the async context active when they are created. A connection opened or re-armed inside an agent turn therefore pinned that turn's whole per-turn state (model request bodies, tool results, the model-context snapshot cache) until the connection retired, up to the pool's maximum lifetime. Under session churn this showed up as a turns worker whose post-GC heap and external memory kept rising. Connections now open their sockets and arm their idle, lifetime and reconnect timers outside the caller's context; query results still resume in the caller's context.

  `undiciFetch` and the pinned request adapter likewise dispatch outside the caller's context, so a keep-alive socket pooled by Undici's global dispatcher no longer pins the caller that opened it.

- b3a3de3: With Opengeni's pinned Agents SDK, a turn no longer fails with "Live sandbox sessions cannot change manifest environment variables" after the chat moves to another sandbox (for example a Connected Machine) and the same turn starts another run, such as after context compaction. A live sandbox keeps the environment it was started with. If, after such a move within the turn, the new sandbox refuses the next run for another manifest reason, the turn continues in a fresh attempt on the committed sandbox instead of failing. A sandbox that conflicts with the agent without a move still fails the turn as before.
- 9c839d3: The `earlierTurnToolOutput` workspace setting is retired. Chats always keep every earlier turn's tool output in the model's copy, as before the setting existed. The settings API still accepts `"keep"`, `"clear"` or `null` for the field so no caller breaks, but nothing reads it any more. Its types are marked deprecated, and the `OPENGENI_EARLIER_TURN_TOOL_OUTPUT` deployment variable is no longer read.

  The internal exports added with the setting are removed again: `Settings.earlierTurnToolOutput` in `@opengeni/config`, and `getSessionHistoryItemById` and `getSessionFirstRequestToolsRevision` in `@opengeni/db`. They only appeared in canary releases and are not part of the public SDK surface.

- fa0866b: Build each sandbox admission's compute policy once, with every bound required. `acquireLease` takes `computePolicy` (from `sandboxComputePolicy(settings)`, or the named `"unbounded_test_fixture"` opt-out) in place of the separate `sandboxPlanLimits`, `subscriptionPlansEnabled` and `sandboxFleetLimits` fields, so leaving one out can no longer mean "no limit". The spawner result now carries a `createAdmission`, and `establishSandboxSessionFromEnvelope` requires it for `create-or-restore` (it replaces `createIdentity`), so only the holder lease admission elected can create a provider box. A deployment that configures subscription plans, plan limits or fleet limits must enable `OPENGENI_SANDBOX_OWNERSHIP_ENABLED`: startup refuses that configuration otherwise, because the unowned per-run path creates boxes outside any lease.
- ad07b31: OpenSandbox stack plans now apply a `NetworkPolicy` to the `opensandbox` namespace, before the OpenSandbox chart, that denies sandbox Pods the cloud instance metadata endpoints (`169.254.169.254`, the GKE metadata server address, Azure WireServer, Alibaba Cloud) and allows all other egress. It is enforced only on a cluster with a network policy engine, which none of the Terraform roots installs by default: the Azure root gains an opt-in `aks.network_policy` (`calico` or `azure`), and installing an engine on an existing AKS cluster reimages every node pool at once. `OPENGENI_OPENSANDBOX_METADATA_EGRESS_POLICY=disabled` removes the policy; to replace it with a stricter allowlist, apply yours first and then run the stack with that opt-out, so the namespace is never left without an egress policy. `deployment:opensandbox-verify-cluster` accepts `--expect-metadata-egress-denied`. See "Sandbox egress and the cloud metadata endpoints" in `docs/deployment.md` for the probe that proves enforcement on a live cluster.

  OpenSandbox stack plans also apply a second `NetworkPolicy`, before the chart, that lets sandbox Pods accept connections only from the OpenSandbox lifecycle server, ingress gateway and controller (task executor port 5758 only), so on a cluster that enforces NetworkPolicy code in one sandbox can no longer reach another sandbox's execd, which the pinned release runs without an access token, by Pod IP. `OPENGENI_OPENSANDBOX_SANDBOX_INGRESS_POLICY=disabled` removes it. `deployment:opensandbox-verify-cluster` accepts `--expect-sandbox-ingress-isolated`, and its egress check now counts a policy with egress rules but no `policyTypes` as an egress policy and treats `{matchLabels: {}}` and an empty `matchExpressions` as selecting every Pod. See "Sandbox ingress isolation" in `docs/deployment.md`, including the two Service paths between sandboxes it does not close.

- 096b167: Saved secret values no longer come back to the agent in tool output. When a chat uses a saved secret, its exact value (and its JSON-escaped, URL-encoded and base64 forms) in command output (including what a Codemode program prints), file reads, browser and connector results and tool errors is replaced with `[redacted secret: Item/field]` before the result is stored or sent to the model. Values shorter than 8 characters, usernames, URLs and one-time codes are left as they are, and `secret_get` still returns the value when asked for it. Redacting command output as it is stored for the timeline is off by default for this release; turn it on with `OPENGENI_STORED_COMMAND_OUTPUT_REDACTION_ENABLED=true` once no older release runs.
- ddbba18: A self-hosted deployment without `OPENGENI_PUBLIC_BASE_URL` no longer hands out Connected Machine commands that point at the hosted Opengeni service. The install scripts it serves (`/install.sh`, `/install.ps1`) default to the address the request reached, and the `connected_machine_enroll_token` and `sandbox_provision` tools refuse with a message naming the setting instead of returning a command for `app.opengeni.ai`. Deployments that set the public base URL behave as before. The control worker also says once which endpoint Knowledge text is embedded by, and its warning for a missing embedding credential now names the settings to set. With Azure OpenAI as the built-in chat provider signed in without a key (managed, workload or deployment identity) and no embedding settings, document embeddings are now unavailable instead of sending text that Azure could only refuse.
- ab0d8c2: A person's reply in the thread of a Slack direct message an agent sent as the workspace bot now reaches the chat that sent it, under that chat's usual Slack authority; only the person messaged can reply into it, a refused reply says so in the thread, and a reply that arrives before the send has recorded its thread waits for it. Images on a reply into the person's own Only-me chat stay private to them. The bot-send approval card names the person being messaged. Agents can read a direct message only if their chat started there, or the thread of a direct message the chat sent, which `slack_bot_thread_replies` reads by the person's user ID.
- d28199f: A long agent turn no longer keeps every earlier model request body alive. The per-run model-context snapshot cache reused the previous request body's chunk strings for the shared prefix of the next body. Each chunk is a substring of the body it was cut from, and on Bun a substring keeps its whole parent string alive, so a run with many model calls retained the sum of all its request bodies (quadratic in the run's length) instead of the latest one. Reused prefix chunks are now sliced from the latest body; digests, chunks and byte counts are unchanged.

  A pooled database connection also no longer keeps its last finished transaction alive. postgres.js set each connection's close handler to a closure over the transaction callback and left it in place after the transaction ended, so every pooled connection held its last transaction's state (for an agent turn, including that snapshot cache) until its next transaction. The pinned postgres.js patch now clears the handler when the transaction ends.

- fca0257: Model request failures are now classified once, at the provider boundary, into a closed class (`classifyModelProviderFailure` in `@opengeni/runtime`), and the worker maps that class to its recovery policy instead of matching error text. An HTTP 408 with which a provider says it timed out before answering now retries the same turn within the ordinary provider recovery budget instead of failing it. The six-hour offline wait for an unreachable model endpoint now also requires the worker's own connectivity check to find the machine offline; an online machine whose endpoint refuses connections (for example a misconfigured custom endpoint) keeps the ordinary short budget and fails within about two minutes.
- b68265e: The "Unusual credit spending" alert now compares the last hour with the busiest hour of the previous seven days instead of the average hour: it fires only when the last hour costs at least $20 and at least twice the busiest 60 minutes of that week. Ordinary working-hours use no longer looks unusual because idle nights and weekends pull the average down. Organizations are sampled in turns, so each sample judges every hour that ended since the previous one (up to an hour back), and a runaway that starts between samples is still caught. The notice is dated at the end of the hour it reports, so the inbox's "used in the last hour" is that hour; the email says "Spent in one hour", and its top spending and the usage link show that hour. The 24-hour minimum history, one email per 24 hours and once-per-incident rules are unchanged. The notice's `baselineHourlySpendMicros` now holds that busiest hour, and the email shows it.

  Organization owners (and API keys granted `billing:manage`) can turn the alert off per organization, like the low-balance threshold. `BillingAlertSettings` gains optional `unusualSpendAlertsEnabled` (on by default; servers from before it omit the field), and `PUT /v1/billing/alerts` changes only the settings it names, so `lowBalanceThresholdMicros` is now optional and a client that sends only the threshold leaves the switch unchanged. Low-balance, exhausted, top-up and cap notices are unaffected. The web billing page shows the switch under Credit alerts when the server reports it.

  The alert sample is also cheaper: it remembers that an organization is funded (the ledger is append-only) instead of searching its whole ledger every minute, and reads the week only when the last hour could be unusual.

- 062843d: `ws` is now 8.23.0 (was 8.21.1), which fixes GHSA-37g9-w4hg-h9qr: a peer could exhaust memory by making `ws` queue automatic pong replies without limit.
- fd4c5e3: Git on a Connected Machine now acts as the person for a chat's repositories attached through Your GitHub, as it does in a managed sandbox. Each command the chat runs there carries the attempt's short-lived Git broker bearer and the routes for those repositories in its own process environment (`OPENGENI_PERSONAL_GIT_PASS_<n>` and `GIT_CONFIG_COUNT` entries); nothing is written to the machine, and other repositories keep the machine's own credentials. When the person's identity can't be used, Git for those repositories stops with the reason and the link to reconnect Your GitHub instead of using the machine's identity. SSH remotes stay with the machine's own route, and a machine Git rule for exactly a repository's https URL keeps the machine's route for what it rewrites (`pushInsteadOf` for pushes, `insteadOf` for fetches and explicit push URLs); the agent checks the push URL before pushing. The system prompt of a Connected Machine chat, and the workspace layout of a chat that moved onto one, name the remotes that act as the person and point pull request work to the `github_personal__*` tools.

  - `transientExecEnvironment` (Connected Machine sessions, routing and compute deps) may return a promise; a provider that fails no longer affects the command.
  - `mergeGitConfigEnvironment` merges two `GIT_CONFIG_*` layers of a command environment; a credential profile's Git helper and Opengeni's entries now both apply.
  - `repositoryIdentitiesFor` takes `{ byRemote: true }` to list only the person's repositories by their https remote.

- Updated dependencies [0c0b9a0]
- Updated dependencies [dd30ab6]
- Updated dependencies [5c2a4cc]
- Updated dependencies [548c7ae]
- Updated dependencies [f26c15a]
- Updated dependencies [4fda5d2]
- Updated dependencies [f073941]
- Updated dependencies [424ac05]
- Updated dependencies [c5a00a6]
- Updated dependencies [de9c5ad]
- Updated dependencies [77d5478]
- Updated dependencies [5a0d37d]
- Updated dependencies [708137a]
- Updated dependencies [35cec06]
- Updated dependencies [e04f06b]
- Updated dependencies [d715ccd]
- Updated dependencies [f9a27de]
- Updated dependencies [a69cd98]
- Updated dependencies [9ffd844]
- Updated dependencies [f19ce96]
- Updated dependencies [2d4bdd5]
- Updated dependencies [b0080ef]
- Updated dependencies [594b996]
- Updated dependencies [a766240]
- Updated dependencies [92930e6]
- Updated dependencies [b2ab0ae]
- Updated dependencies [b0c8da1]
- Updated dependencies [66a28db]
- Updated dependencies [f26c15a]
- Updated dependencies [87623c4]
- Updated dependencies [5d37061]
- Updated dependencies [d7731b7]
- Updated dependencies [17e669e]
- Updated dependencies [b68dfb7]
- Updated dependencies [5a03283]
- Updated dependencies [4ca4974]
- Updated dependencies [5dedc89]
- Updated dependencies [845d1f0]
- Updated dependencies [26600c1]
- Updated dependencies [57b4c48]
- Updated dependencies [6a78610]
- Updated dependencies [0b2aac1]
- Updated dependencies [3bff237]
- Updated dependencies [7a982a4]
- Updated dependencies [d950066]
- Updated dependencies [01ca9c3]
- Updated dependencies [a7f4851]
- Updated dependencies [b5244bb]
- Updated dependencies [b3a3de3]
- Updated dependencies [91630b3]
- Updated dependencies [5c90dd0]
- Updated dependencies [967a523]
- Updated dependencies [8dd0422]
- Updated dependencies [ad6813e]
- Updated dependencies [9c839d3]
- Updated dependencies [a5b202d]
- Updated dependencies [fa0866b]
- Updated dependencies [56e03d6]
- Updated dependencies [749d0ed]
- Updated dependencies [580f8b7]
- Updated dependencies [5d2c26a]
- Updated dependencies [096b167]
- Updated dependencies [ddbba18]
- Updated dependencies [8a877ea]
- Updated dependencies [634f78c]
- Updated dependencies [6aa4a07]
- Updated dependencies [9737669]
- Updated dependencies [e3095ae]
- Updated dependencies [e9e310a]
- Updated dependencies [21d4bbf]
- Updated dependencies [8397eb4]
- Updated dependencies [ab0d8c2]
- Updated dependencies [23de966]
- Updated dependencies [3b66823]
- Updated dependencies [d28199f]
- Updated dependencies [fca0257]
- Updated dependencies [b68265e]
- Updated dependencies [a5df33a]
- Updated dependencies [e700b61]
- Updated dependencies [2882ee9]
- Updated dependencies [1d542d2]
- Updated dependencies [6d14672]
- Updated dependencies [cca5130]
- Updated dependencies [b623a30]
- Updated dependencies [3d4986c]
- Updated dependencies [062843d]
- Updated dependencies [fd4c5e3]
  - @opengeni/config@6.48.0
  - @opengeni/contracts@6.48.0
  - @opengeni/core@6.48.0
  - @opengeni/github@6.48.0
  - @opengeni/observability@6.48.0
  - @opengeni/runtime@6.48.0
  - @opengeni/db@6.48.0
  - @opengeni/sdk@6.48.0
  - @opengeni/codemode@6.48.0
  - @opengeni/events@6.48.0
  - @opengeni/agent-proto@6.48.0
  - @opengeni/network@6.48.0
  - @opengeni/vaults@6.48.0
  - @opengeni/documents@6.48.0
  - @opengeni/codex@6.48.0
  - @opengeni/storage@6.48.0
  - @opengeni/capabilities@6.48.0
  - @opengeni/decisions@6.48.0
  - @opengeni/interaction@6.48.0
  - @opengeni/tool-gateway@6.48.0
  - @opengeni/vaults-bitwarden@6.48.0
  - @opengeni/vaults-keeper@6.48.0
  - @opengeni/vaults-onepassword@6.48.0
  - @opengeni/vaults-protonpass@6.48.0
  - @opengeni/xai-subscription@6.48.0
  - @opengeni/jev@6.48.0
  - @opengeni/subscriptions@6.48.0

## 6.47.0

### Patch Changes

- Updated dependencies [13920cb]
- Updated dependencies [bb9580e]
  - @opengeni/db@6.47.0
  - @opengeni/contracts@6.47.0
  - @opengeni/sdk@6.47.0
  - @opengeni/core@6.47.0
  - @opengeni/documents@6.47.0
  - @opengeni/events@6.47.0
  - @opengeni/capabilities@6.47.0
  - @opengeni/codemode@6.47.0
  - @opengeni/codex@6.47.0
  - @opengeni/config@6.47.0
  - @opengeni/decisions@6.47.0
  - @opengeni/github@6.47.0
  - @opengeni/interaction@6.47.0
  - @opengeni/observability@6.47.0
  - @opengeni/runtime@6.47.0
  - @opengeni/storage@6.47.0
  - @opengeni/tool-gateway@6.47.0
  - @opengeni/vaults@6.47.0
  - @opengeni/vaults-bitwarden@6.47.0
  - @opengeni/vaults-keeper@6.47.0
  - @opengeni/vaults-onepassword@6.47.0
  - @opengeni/vaults-protonpass@6.47.0
  - @opengeni/jev@6.47.0
  - @opengeni/agent-proto@6.47.0
  - @opengeni/network@6.47.0
  - @opengeni/subscriptions@6.47.0
  - @opengeni/xai-subscription@6.47.0

## 6.46.1

### Patch Changes

- 5ed1471: Meeting speakers are told apart a little better again. The VBx clustering now scales voice vectors the way its PLDA was trained, and with that its setting was tuned again. On the same real meetings, words given to the wrong speaker now average 8.7 percent (12.8 before VBx), and in-room meetings with four people find three or four of them. The voice vector that recognises a person later now always uses at most two minutes of their speech, even when they talk alone for longer.
- Updated dependencies [a33cfa9]
- Updated dependencies [cbfb8a7]
- Updated dependencies [60be8ac]
  - @opengeni/contracts@6.46.1
  - @opengeni/sdk@6.46.1
  - @opengeni/db@6.46.1
  - @opengeni/core@6.46.1
  - @opengeni/observability@6.46.1
  - @opengeni/capabilities@6.46.1
  - @opengeni/codemode@6.46.1
  - @opengeni/codex@6.46.1
  - @opengeni/config@6.46.1
  - @opengeni/decisions@6.46.1
  - @opengeni/documents@6.46.1
  - @opengeni/events@6.46.1
  - @opengeni/github@6.46.1
  - @opengeni/interaction@6.46.1
  - @opengeni/runtime@6.46.1
  - @opengeni/storage@6.46.1
  - @opengeni/tool-gateway@6.46.1
  - @opengeni/vaults@6.46.1
  - @opengeni/vaults-bitwarden@6.46.1
  - @opengeni/vaults-keeper@6.46.1
  - @opengeni/vaults-onepassword@6.46.1
  - @opengeni/vaults-protonpass@6.46.1
  - @opengeni/jev@6.46.1
  - @opengeni/agent-proto@6.46.1
  - @opengeni/network@6.46.1
  - @opengeni/subscriptions@6.46.1
  - @opengeni/xai-subscription@6.46.1

## 6.46.0

### Minor Changes

- aa863a7: Documents and presentations also download as PDF where the deployment converts them. The materializer makes and verifies the DOCX or PPTX as before; a control worker then converts that exact file to PDF with the LibreOffice already in the worker image, one conversion at a time, in a fresh directory and profile, with no macros or network, kernel resource limits and a wall timeout. A failed source, a file that references anything outside its package, and a conversion that fails, runs too long or grows too large fail the export at once; only infrastructure errors retry, a bounded number of times. `pdf` appears in `exportFormats` only where `OPENGENI_ARTIFACT_PDF_CONVERSION_DEPLOYED` is set (Helm sets it with the materializer and workers), so older servers and deployments without the step are unchanged.

  `exportEditableArtifact` accepts `format: "pdf"` (with a seven-minute default deadline, `EDITABLE_ARTIFACT_PDF_EXPORT_DEADLINE_MS`). `EditableArtifactView` accepts `exportArtifact(opened, format, signal)`; with it, Download in a document or presentation opens a small menu with the Office format and PDF whenever the server lists PDF, and stays one click otherwise. `downloadArtifact` keeps working and offers only the Office format. The worker image now runs `tini` as PID 1, so exited LibreOffice helper processes are reaped.

- d3122ae: Workspaces can make long, reused chats cheaper with the new `earlierTurnToolOutput` workspace setting. With `"clear"`, the model's copy of a chat replaces larger text outputs of earlier turns' tool calls (file reads, diffs, API listings) with a short note saying how to read them again with `tool_result_read`, or to run the tool again for the current state. The current and the previous turn always keep their outputs, and so do Skill and tool-search results. Older outputs are cleared only at a turn that starts 30 minutes or more after the chat's last activity, when the prompt cache has expired anyway, so no clearing ever throws away a warm cache. Stored history never changes. The default stays `"keep"` (deployment default `OPENGENI_EARLIER_TURN_TOOL_OUTPUT`), so nothing changes for anyone who does not opt in.

### Patch Changes

- 9b610ba: More update approvals show what changes. Before asking, Opengeni now reads the current value with a paired read and saves it with the approval as `ToolReviewContext.before`, so the card and Details show a before/after diff for workspace settings, the sidebar layout, app status and settings, connector tool permissions and other app actions with a matching read. A tool in another service can declare a read-only tool as its read in its tool `_meta` under `opengeni/currentValueRead` (Gmail drafts, Google Calendar events and Linear issues come declared); the read runs under the same person's access, only when a direct call of it would run without asking, with a bounded timeout and no retries, and falls back to naming the fields when there is no read or it fails. `ToolReviewContext.before` gains an optional `source` and `after` an optional `merges` list. Secrets stay masked, and a paired read's values show only to the person they were read as. Older clients ignore the new optional fields.
- 3b5a4e9: Documents and presentations download as DOCX and PPTX. The artifact materializer now exports every editable artifact type: documents through the DOCX codec and presentations through the PPTX writer, each re-imported and compared with the source before the file is kept (for presentations, every element's kind, position, turn, text and chart numbers, in paint order). Presentation images export as placeholder frames, since media bytes live outside the snapshot. A deck the PPTX writer would silently change (a table or chart turned or mirrored by its group, a chart with no series, a pie with several series, a bubble without a positive size, or a scatter or bubble chart whose series have their own X values) fails to export instead. Document and presentation export jobs, whose sources carry no CRDT versions, are now claimed and checked against the kernel's per-type versions (an additive `modalityVersions` in the materializer identity; older kernels still serve spreadsheets only). A claimed job a worker can't read is left for another worker instead of failing the rest of its batch. Materializer children keep the JIT on under their address-space limit, so large exports no longer run in the interpreter.

  Editable artifact results and artifact catalog items gain an optional `exportFormats` list: the formats a download of that artifact can produce on this deployment. It is empty when the deployment has no materializer or the artifact is archived, and absent from older servers. The editor view and the mobile artifact menu offer Download only when the server lists the artifact's format.

- 86538af: A turn reaches the model sooner. When a turn is claimed, the provider catalog's database reads now run together on their one connection instead of one after another, start alongside the capability settings instead of after them, and run admission (usage limits, funding, allowance) starts as soon as the frozen policy and provider settings are read instead of after the session read. Every read and check is the same, and each failure still surfaces where it did before. `settingsWithModelProviderCredentials` accepts optional `preparedInputs`, used only when they were read with the same subscription and credential flags it derives.
- bff72c2: Operators can tell their own tool (MCP) server outages from customers'. The MCP lifecycle and tool-call metrics gain an `origin` label (`platform` or `customer`; servers a customer attached are `customer`), and a turn a customer's required tool server failed counts as `failure_origin="customer_tool_server"`, not as a platform failure. The critical `OpenGeniMcpStrictConnectFailed` alert and the MCP failure-ratio alerts now cover only servers Opengeni runs (series without the label still count), and the new warning `OpenGeniCustomerMcpStrictConnectFailed` tracks customers' servers. Existing metric names and labels, API and SDK shapes, and what customers see are unchanged.
- 6bd83aa: Dictation and meetings say when the microphone sends no sound. The browser recorder now watches each microphone for digital silence (exact zeros, which a working microphone never sends, even in a quiet room): after 2.5 seconds with nothing heard it opens the microphone again from scratch, once per recording, which usually brings back a Bluetooth headset whose microphone link didn't come up; if it is still silent, the track is marked `silent` in the recorder snapshot. `useVoiceInput` exposes `microphoneSilent` and `microphoneLabel`, and a dictation that comes back with no words now ends in an error (`no_sound` when the microphone sent nothing, `no_speech` otherwise) instead of silently inserting nothing. The composer shows the warning while recording and the error after; the desktop dictation pill shows the warning in place of its label and names the microphone in the failure. The meeting recorder panel reads the snapshot's `silent`. `SILENT_MICROPHONE_LEVEL`, `SILENT_MICROPHONE_AFTER_MS`, `SILENT_MICROPHONE_REOPENS`, `MicrophoneSilence` and `microphoneSilenceWatch` move to `@opengeni/sdk/recordings` and are still exported from `@opengeni/react`. Client timings take an optional `microphoneSilent`, logged as `recordingMicrophone`; the worker logs each completed transcript's segment and character counts (never its words) and counts empty ones in `opengeni_recording_empty_transcripts_total`, and audio refused for running past its declared length logs both lengths.
- 7b4cc45: A turn reaches the model sooner. Listing the tools of Opengeni's own MCP server (about 0.2 s in production) used to finish before the turn's other pre-request work could start; it now runs alongside that work and is joined just before the agent is built, so the first request has exactly the same tools and a failed required list still fails the turn before any model call. `prepareTools` gains an optional `eagerToolListing: "host-joins"` mode that returns the in-flight lists on `eagerToolsListed`; without it nothing changes.
- 163a701: A goal now follows each failed automatic turn's recovery hint instead of retrying every few minutes. Every `turn.failed` a turn settlement writes records `recoveryHint` (`user`, `reset`, `automatic` or `wait`, from `turnFailureRecoveryHint`) and `failureOrigin`. When an automatic continuation fails in a way that needs a person (the long-standing `recovery: "user_message"` marker, or a failure that stopped the chat), the goal pauses once with `pausedReason: "continuation_failed"` and the failure's own copy followed by how it continues. A continuation refused because no usable model account's plan includes its model is one such failure (`model_plan` stays a valid legacy reason). A failure with `resetsAt` keeps the goal active and wakes it at that time instead of polling. After 5 failed automatic continuations in a row, whatever the code, the goal pauses with `continuation_failure_limit`; turns that only waited for capacity or a lease (`wait`) do not count. The person's next message (or an Agent message or Steer) resumes either pause and the goal continues; Resume works too. Reads show an active goal in a chat a failure stopped as paused (`projectGoalStoppedBySessionFailure`) until the next message; resuming it answers 409 with "Send a message to continue", and the session header shows the chat's failure state instead of a Resume button. Capacity waits, lease-busy and transient retries, the failover bound, leased-account refusals and a person's own failed turns keep their behaviour. Migration 1748 adds `opengeni_host_export.host_export_claim_failure_sidecars` so payload-free analytics consumers can read the failure code, origin and hint. The session header shows "Paused · failed" and "Paused · repeated failures"; older clients show "Paused" with the rationale.
- 5a51b57: Archiving, storage maintenance, Knowledge indexing, site sign-in checks and wake maintenance no longer stop when the worker running a pass goes away, for example during a deploy. Each pass now reports that it is alive while it runs, so a lost worker is noticed within a minute and the next scheduled pass runs. Before, the archive could stop for up to an hour and the others for up to five minutes.
- 0e6be14: An Only me meeting's built-in notes can now run on the meeting owner's own connected Codex or Claude subscription, exactly as the owner's own message in that chat could: the notes chat picks its model as the owner would, and its first turn freezes the owner's personal authority (migration 1724 adds a narrow acceptance proof for the meeting-summary service's Only me chat of its own owner). Notes no longer wait forever when the workspace's shared accounts are used up. Shared meetings' notes still use only shared accounts, and nobody else's account is ever used.

  A chat whose worker died (heartbeat timeout, `lease_lost_recoverable`) while a sandbox request was still open no longer stays "recovering" forever: the quiescence-receipt wake repair now also finds worker-death closures, the reconciliation settles the dead worker's request and writes the attempt's receipt, and the turn resumes, or a paused chat parks idle for Resume. A worker loss that nothing resumed is resumed by the repair only within 15 minutes after the dead worker's process-exit deadline; an older one, such as a chat stranded before this release, is not run again but stops as failed with the reason "Stopped: this reply was cut off too long ago to resume. Send a message to continue." (code `worker_lost`). Pause, Resume and blocker waits never count against that window.

  The Models settings' Voice section now says its models are only used in voice chat.

- 8f56247: A Free or plan-less organization that bought credit or had a paid subscription now gets a paid plan's sandbox limits (the `pro` entry of `OPENGENI_SANDBOX_PLAN_LIMITS_JSON`, by default 20 running boxes and 10 viewer-only boxes, 3 per member) instead of Free's 2 running boxes, and still none of the unpaid-only bounds. Admission, the compute-bounds reaper, rig verification and the viewer-only reaper all apply it. Organizations that never paid keep the Free bounds, a held or denied one is still restricted until it pays, and on a deployment without subscription plans a plan-less organization keeps its own limits. New `sandboxPlanLimitTier` and `sandboxPlanLimitForStanding`.
- 92118df: Personal instructions: each person has their own short instruction text in a workspace, under Knowledge > Instructions > Personal. Only they can open or change it on the tab (row-level security on their own subject; admins can't read it there); people they share a chat with can see it in that chat. It reaches the turns they start, and the agents those chats start, as its own context item after the workspace's rules, which win on conflict (in a shared chat, each turn uses the instructions of the person who sent it). When the agent learns a lasting preference such as "write me shorter", it saves it there with `instruction_policy_save` and target `"personal"`, following the Instructions learning mode: Automatic applies it with an Undo card in chat, Review first leaves an Apply/Dismiss card, Off saves nothing. New SDK methods `getPersonalInstructions`, `savePersonalInstructions`, `listPersonalInstructionHistory`, `getPersonalInstructionChange` and `decidePersonalInstructionChange` back the tab and the card. Existing personal preference Skills are unchanged; a person can ask the agent to move one.

  Instruction edits no longer rewrite a running chat's prompt. A chat now pins the workspace agent identity and earlier-settings workspace instructions its system prompt was built with; an edit reaches it as a short note appended before its next message, and new chats use the new text. Prompt caching of running chats survives instruction changes.

- 140d90c: When a model provider reports exhausted API credits, the chat now waits on the existing provider-capacity path, tells its owner once, and keeps incoming work queued until credits return or the model changes.
- 0d50654: Managed sandboxes no longer save the platform's credential files in the workspace. Git provider tokens, each chat's binding tokens and personal GitHub broker passes, and the Codemode bearer were written under `$HOME/.opengeni`, and a managed sandbox's home directory is its workspace, so workspace archives and snapshots saved them and later sandboxes restored them. They now live in `/tmp/opengeni-credentials` on the sandbox (mode 0700, refused when it is a link or another user's directory), outside the workspace; a replaced or restored sandbox gets them again from the next turn's setup. `OPENGENI_GIT_CREDENTIALS_DIR`, `OPENGENI_GIT_TOKEN_FILE` and `OPENGENI_CODEMODE_TOKEN_FILE` default to that directory. A sandbox that was already running keeps its old manifest, so Opengeni's commands and the `git`, `gh`, `glab`, `az` and askpass helpers replace exactly the old default path with the new one; a path set to anything else is used as given. Connected Machines are unaffected.

  The Git credential helpers move with the tokens and Git runs them through `/bin/sh`, so a sandbox whose `/tmp` is mounted noexec still authenticates. Git setup and renewal and the per-turn Codemode bearer seed remove the old token files from `.opengeni` in the workspace (only regular files with the platform's names that nothing wrote for 65 minutes, so an earlier release's worker still serving the same sandbox keeps its files, never through a link, and only when the home directory is the workspace), along with personal GitHub broker passes a stopped worker left staged in the workspace for more than ten minutes. Archives and snapshots taken before the upgrade still contain the copies present when they were taken. GitHub App tokens and Codemode bearers in them expire within an hour of minting and broker passes within five minutes; tokens an embedding host supplies for GitLab, Azure DevOps or other bindings last as long as the host issues them for, so a host that issues long-lived tokens should rotate them. See "Platform credential files in sandboxes" in `docs/credentials.md`.

- 8ba3032: Self-hosting fixes from running Claude on Amazon Bedrock on EKS.

  - When `OPENGENI_OPENAI_ALLOWED_MODELS` names any `bedrock/` model, Bedrock discovery no longer adds every model and inference profile in the region: it offers only the allowed and default models (and `OPENGENI_BEDROCK_MODELS`). Without a `bedrock/` entry, discovery behaves as before.
  - The "Use Opengeni credits" switch only applies where credits are billed (Stripe billing or managed usage limits). Deployments without credit billing no longer refuse the deployment's own models, images or video when it is off, and the model access settings hide the switch. `WorkspaceModelAccessPolicy` gains an optional `creditBilling` field.
  - Bedrock calls a person started are signed with the per-person attribution role, including chat titles, compaction without a resolved model and API model calls (including agent calls). Service, API-key and scheduled work with no person keeps the pod role.
  - Managed sign-in reads `sslmode=require` and `prefer` like libpq and the other database pools (encrypt without verifying the CA), so RDS no longer fails Google sign-in with a self-signed certificate error. `verify-ca` and `verify-full` still verify.
  - The Helm chart's API NetworkPolicy admits the release's worker pods, which call the API's built-in tool server on every turn. The platform NetworkPolicies select `worker-control`/`worker-turns` pods for NATS and Temporal and let Temporal's own services reach the frontend.
  - Packaged release and canary charts set `config.OPENGENI_DEPLOYMENT_REVISION` to their source commit, so the web bundle no longer reloads once per tab after a deploy. Generated deployment plans install every new release first without the application, so the first `--wait` no longer waits on pods that need the post-install migration; they do so only when a successful `helm list` shows no release, so a failed lookup stops the plan instead of draining a live install.
  - The OpenSandbox chart preparation verifies the assembled chart's file contents instead of tar/gzip bytes, so it reproduces on any machine.

- df619e3: A turn no longer fails when its workspace machine's agent is replaced while the turn's setup runs. After a compute box is restarted because its agent stopped answering, the restart ends the old connection's record and no command is sent to it any more: the next command waits for the box's new agent, and a command sent while that recovery is still under way waits for it or for an agent that answers a ping. Before restarting such a box, the worker asks the control service once, with a time limit, to wake it; when compute-control supports moving a box (ADR 38) and another host has room, this moves a box asleep on a full host there. A box whose agent hangs while it is running is restarted after a short answer window. The restart call itself is never retried. A command stopped while it is still being admitted, or while its start is in flight to an agent that is then replaced, is never started afterwards, on compute and Connected Machines alike; Stop also ends its wait for a recovery at once. A command whose admission fails before its start was sent anywhere (for example it timed out waiting for the restarted box's agent) now says it was never sent, so a never-started setup script can be retried safely. If the agent is replaced while setup only checks whether the Sandbox Environment is already set up (or stages its script), the same turn retries setup. The setup script itself is still never run twice after its command was sent, now also when no shared setup coordinator is in use; a script command the machine provably never received or could not start is replayed after a restart, on compute and Modal alike. `runOwnedSandboxSetup` and `SandboxLifecycleHookContext` gain an optional `runRigSetupScript` wrapper around that one command; `UnresponsiveComputeMachine` gains an optional `wakeAgent`; `ComputeAgentPlane` gains an optional `releaseConnection`.
- 2f3e3c3: Meeting speakers are told apart more reliably, especially in long meetings in one room. Our own diarizer now clusters voices with VBx and a PLDA, the method pyannote community-1 uses, on WeSpeaker ResNet34-LM vectors, so it settles how many people spoke per recording instead of cutting at one fixed distance.

  - On real meetings scored against ElevenLabs Scribe v2, words given to the wrong speaker fell from 12.8 to 9.9 percent on average, and on a four-hour meeting in one room from 23.7 to 11.3 percent (four speakers found for two people before, two now).
  - Voice vectors for recognising people in later recordings still come from 3D-Speaker CAM++, so existing voiceprints keep matching.
  - The speaker models artifact gains the ResNet34-LM model, its PLDA and their CC-BY-4.0 licenses, with a new pinned digest. Speaker detection takes about 7 CPU minutes per hour of audio instead of 3.
  - Without the new files in the models directory, the executable clusters as before.

- 94bba5b: A background command stop that its compute sandbox's agent never answers no longer wakes that sandbox on every reconciliation pass. A stop may wake its sandbox only within 15 minutes of being requested; after that it is sent without waking and leaves a sleeping sandbox asleep. When the sandbox wakes again, its pending stops become due at once, so the next pass delivers them while it runs. Previously a sandbox whose agent died with a command stopping on it was woken about every five minutes indefinitely.
- 9b610ba: An update's approval now shows what changes. When a chat asks to update an agent, bot template, scheduled task or another record whose current values Opengeni reads, the worker saves those values (only the fields the call sets, never a secret) with the approval as `ToolReviewContext.before`. The card lists each changed field with a short summary ("Instructions: +6 lines", "Memory: Off → On") instead of facts such as a lone "Created" date, and `ToolActionReview` gains `changes` (old and new per changed field), `changedSinceRequested` (the record moved past the version the call expects, read again while the approval waits) and `changeKind` (`create`, `update` or `delete` for app actions). `ToolActionReviewDetails` leads with a line diff per field using the shared `DiffView`, with unchanged lines folded and the sent values one tap away, and labels creates "New" and deletes "Removes". The pure line diff moved to `@opengeni/contracts/text-diff` (still exported from `DiffView`'s module), and schedule and date wording to `@opengeni/contracts/target-wording`. Knowledge > Review shows instruction and Skill changes as the same line diff. Older clients ignore the new optional fields and keep showing the card's facts.
- Updated dependencies [f7f8bcb]
- Updated dependencies [6e8b232]
- Updated dependencies [fe2f816]
- Updated dependencies [9b610ba]
- Updated dependencies [3b5a4e9]
- Updated dependencies [aa863a7]
- Updated dependencies [0d7ccc9]
- Updated dependencies [86538af]
- Updated dependencies [d303f4a]
- Updated dependencies [afc0654]
- Updated dependencies [e512907]
- Updated dependencies [a7bab35]
- Updated dependencies [e512907]
- Updated dependencies [ee74e44]
- Updated dependencies [bff72c2]
- Updated dependencies [b88d6a7]
- Updated dependencies [6bd83aa]
- Updated dependencies [de1f115]
- Updated dependencies [9c959f6]
- Updated dependencies [fef25c2]
- Updated dependencies [7b4cc45]
- Updated dependencies [d3122ae]
- Updated dependencies [239e9ea]
- Updated dependencies [b88d6a7]
- Updated dependencies [163a701]
- Updated dependencies [738ece6]
- Updated dependencies [6429a6e]
- Updated dependencies [d8ffc27]
- Updated dependencies [06336cd]
- Updated dependencies [03f8484]
- Updated dependencies [8e9173a]
- Updated dependencies [de638bb]
- Updated dependencies [b4865b5]
- Updated dependencies [1ebd49e]
- Updated dependencies [0e6be14]
- Updated dependencies [ab466be]
- Updated dependencies [b47ff02]
- Updated dependencies [9265b7c]
- Updated dependencies [2abbfc8]
- Updated dependencies [12bfd00]
- Updated dependencies [bf249dd]
- Updated dependencies [641c896]
- Updated dependencies [8c7904f]
- Updated dependencies [8493e60]
- Updated dependencies [8f56247]
- Updated dependencies [92a123a]
- Updated dependencies [133c183]
- Updated dependencies [92118df]
- Updated dependencies [61ee612]
- Updated dependencies [fe60567]
- Updated dependencies [140d90c]
- Updated dependencies [8d971d0]
- Updated dependencies [4ce4d70]
- Updated dependencies [1cb7489]
- Updated dependencies [0d50654]
- Updated dependencies [d6727ef]
- Updated dependencies [8ba3032]
- Updated dependencies [a4cfed2]
- Updated dependencies [ff2aa51]
- Updated dependencies [1091e7b]
- Updated dependencies [df619e3]
- Updated dependencies [fdbcdb4]
- Updated dependencies [11788d3]
- Updated dependencies [2f3e3c3]
- Updated dependencies [e18c080]
- Updated dependencies [0d5ea1f]
- Updated dependencies [94bba5b]
- Updated dependencies [9b610ba]
- Updated dependencies [9c77979]
  - @opengeni/sdk@6.46.0
  - @opengeni/contracts@6.46.0
  - @opengeni/db@6.46.0
  - @opengeni/runtime@6.46.0
  - @opengeni/core@6.46.0
  - @opengeni/config@6.46.0
  - @opengeni/events@6.46.0
  - @opengeni/observability@6.46.0
  - @opengeni/capabilities@6.46.0
  - @opengeni/codemode@6.46.0
  - @opengeni/codex@6.46.0
  - @opengeni/decisions@6.46.0
  - @opengeni/documents@6.46.0
  - @opengeni/github@6.46.0
  - @opengeni/interaction@6.46.0
  - @opengeni/storage@6.46.0
  - @opengeni/tool-gateway@6.46.0
  - @opengeni/vaults@6.46.0
  - @opengeni/vaults-bitwarden@6.46.0
  - @opengeni/vaults-keeper@6.46.0
  - @opengeni/vaults-onepassword@6.46.0
  - @opengeni/vaults-protonpass@6.46.0
  - @opengeni/jev@6.46.0
  - @opengeni/agent-proto@6.46.0
  - @opengeni/network@6.46.0
  - @opengeni/subscriptions@6.46.0
  - @opengeni/xai-subscription@6.46.0

## 6.45.1

### Patch Changes

- 33058b9: The release workflows publish the pinned recording speaker models to ghcr as one OCI artifact, addressed by digest (`ghcr.io/cloudgeni-ai/opengeni-speaker-models@sha256:9d8f699f…`). A control worker whose image has no baked copy fetches it in the background at startup, checks every file against its pinned sha256 and size, and moves the complete copy into place in one rename; failures retry with jittered exponential backoff and never stop the worker, and recordings run without our speaker models until the copy is ready. The baked copy is still shipped and always preferred, and turn workers never fetch. New settings: `OPENGENI_RECORDING_SPEAKER_MODELS_ARTIFACT` (defaults to the pinned digest; `none` turns fetching off) and `OPENGENI_RECORDING_SPEAKER_MODELS_CACHE_DIR`.
- Updated dependencies [a4005ea]
- Updated dependencies [56810e5]
- Updated dependencies [33058b9]
  - @opengeni/runtime@6.45.1
  - @opengeni/core@6.45.1
  - @opengeni/contracts@6.45.1
  - @opengeni/config@6.45.1
  - @opengeni/capabilities@6.45.1
  - @opengeni/codemode@6.45.1
  - @opengeni/codex@6.45.1
  - @opengeni/db@6.45.1
  - @opengeni/decisions@6.45.1
  - @opengeni/documents@6.45.1
  - @opengeni/events@6.45.1
  - @opengeni/github@6.45.1
  - @opengeni/interaction@6.45.1
  - @opengeni/observability@6.45.1
  - @opengeni/sdk@6.45.1
  - @opengeni/storage@6.45.1
  - @opengeni/tool-gateway@6.45.1
  - @opengeni/vaults@6.45.1
  - @opengeni/vaults-bitwarden@6.45.1
  - @opengeni/vaults-keeper@6.45.1
  - @opengeni/vaults-onepassword@6.45.1
  - @opengeni/vaults-protonpass@6.45.1
  - @opengeni/jev@6.45.1
  - @opengeni/agent-proto@6.45.1
  - @opengeni/network@6.45.1
  - @opengeni/subscriptions@6.45.1
  - @opengeni/xai-subscription@6.45.1

## 6.45.0

### Patch Changes

- e98213e: Amazon Bedrock deployments can run Amazon Ergo 1.0 (`bedrock/global.amazon.ergo-1.0`, `bedrock/us.amazon.ergo-1.0`). It uses Bedrock's OpenAI-compatible Chat Completions route with the existing SigV4 signing, AWS credentials and per-user attribution role, and Opengeni marks the stable prefix for Bedrock's explicit prompt cache. Discovery lists the Ergo profiles the account offers, and usage is priced with cache reads and writes. Claude keeps the native Messages route.
- d0a2a24: A Claude response whose stop reason disagrees with its content no longer fails the turn. A complete tool call that arrives with `end_turn` (or `stop_sequence`) runs like any other tool call, and a `tool_use` stop without a call is an ordinary reply; the response is marked `stopReasonMismatch`. A tool call under an output-limit or pause stop is still refused, and that failure now records the response's stop reason and block types (never content) as its detail, with the request ID.
- 9995fdc: Remove unused internal helpers. When Skills learning is off but workspace instructions can still be saved, the agent's standing-preference guidance now says "Review first saves the rule as pending" instead of "saves it". The worker and API images now check that their shared-library scan runs on every file, including a batch of one, and that it flags the Mesa GLX driver it is told to ignore.

  `opengeni-agent uninstall --purge` no longer claims to be "fully uninstalled": it names the binary it leaves for you (or `uninstall.sh`) to delete, and it no longer prints `systemctl` errors on hosts without systemd. When a re-install finds a running agent too old to restart itself, `install.sh` now says to restart it instead of to connect again.

  Adding a passkey to an account that already has the most it can hold (25) is now refused before the browser creates one, with the same "remove one before adding another" message the save step already gave, so the device no longer keeps a passkey the account refuses.

- b507368: A sandbox that reaches its provider deadline no longer loses a save that finished. The mandatory pre-deadline save now starts early enough for a whole drain snapshot, which may run up to `sandboxDrainProviderSnapshotTimeoutMs` (10 minutes by default). It used to start about 4 minutes before the deadline, sized only to one attempt's 60-second wait, so a multi-gigabyte tar copy could not finish before the box ended. A capture that fails because its box is already gone now keeps its claim. Before, that failure released the claim, and a complete capture of the same box arriving moments later from another worker was refused as fenced and deleted. With the claim kept, that capture publishes, or repairs the cold lease after the loss is committed.
- 19ffd5f: Models that use the deployment's own identity, Amazon Bedrock (AWS IAM) and Azure OpenAI with an AD token, workload identity or managed identity, are now ready and selectable in the workspace model catalog and the model picker. Before, nothing ever marked their credential ready, so the catalog reported `credential_not_ready` and the composer showed "Connect a model". The credential is still acquired for each request, so a broken identity fails the turn with the provider's error instead of hiding the models.

  A deployment whose only models are on Amazon Bedrock can now run turns: the worker no longer needs an `OPENAI_API_KEY` to set up a Bedrock model, and the Bedrock provider's SDK client never sends a credential of its own. When Opengeni cannot get AWS credentials, the turn fails with "Amazon Bedrock could not get AWS credentials for this deployment (<AWS error name>)" instead of the AWS SDK's raw message; the full error stays in the logs.

  `@opengeni/core` and `@opengeni/api-router` no longer export `ModelCredentialReadinessObservation`, and `MODEL_CREDENTIAL_READINESS_OBSERVATION_MAX_AGE_MS` is renamed `MODEL_AVAILABILITY_OBSERVATION_MAX_AGE_MS`. The workspace model selection input drops `credentialReadinessObservations` (nothing supplied it) and renames `credentialReadinessMaxAgeMs` to `observationMaxAgeMs`, which governs provider-health observations. These are server-internal; the public API and SDK are unchanged.

- 031606f: Amazon Ergo through Vercel AI Gateway keeps its prompt cache from one turn to the next. Bedrock, which serves it, moved the operational notice Opengeni adds after each new message to the top of the prompt, so the first request of every turn read nothing from the cache and paid to write the whole conversation again. That notice, and a tool declaration, now reach Ergo in place as labelled machine-origin user messages. Agent instructions edits, workspace governance and other system or developer messages keep their role. Stored history is unchanged; a chat already running on Ergo misses the cache once.
- 88756d7: A turn reaches the model sooner. The Skill index, workspace governance and workspace layout are now frozen for the turn in one fenced transaction instead of three, with the same history items and turn receipts. The independent reads before the model request (Company Brain selection, the sandbox image and session MCP settings, hosted search records, the turn's system updates, and the optional sandbox recovery notices) now start together; each is still joined, and fails the turn, where it did before. Locally, with 2 ms between worker and database, a first turn reaches provider dispatch in 1,351 ms instead of 1,530 ms at the median, and a continuation in 1,503 ms instead of 1,668 ms.

  In Chromium, deleting or otherwise changing something whose answer has no content (204) no longer shows as a failed request (`net::ERR_ABORTED`): the empty response is read to its end instead of cancelled. If an HTTP/2 server sends such an answer and never ends it, the browser stops waiting after about a second, so the request and account switching are not held up.

  When several phone notifications in one batch must be retried, each is now retried when it comes due, instead of only the earliest one on time and the rest up to 10 seconds late.

- 507dd1f: The artifact materializer child now starts reliably. Its `prlimit --as` was set to the configured memory budget (512 MiB by default), but `--as` caps virtual address space, and the compiled Bun runtime reserves about 450 MiB of address space before doing any work. That left only a few tens of MiB, so whether the native kernel could still be mapped depended on how many threads were running at that moment. On a busy node a fresh child sometimes failed its identity probe ("kernel_incompatible"), and the sidecar exited. The address-space limit is now the memory budget plus a 1 GiB runtime allowance, so the whole configured budget is usable as memory. When the runtime cannot load, the child's stderr now also gives the reason.
- 462f8fb: With Skills learning Off for a turn, the agent instructions no longer tell the agent to save standing preferences with `skill_save`, which that mode refuses: a personal preference is reported as not saved, and only a workspace rule is saved with `instruction_policy_save`. Other learning modes are unchanged.

  The worker finds its container memory limit the same way as its CPU limit: the tightest limit on its own cgroup and the ones above it, on cgroup v2 or else v1, then the machine's. On cgroup v1 both lookups now walk up from the worker's own cgroup, so a systemd-scoped or host-namespace worker finds its limit. A cgroup path outside the worker's cgroup namespace counts as the root, and only a plain whole number counts as a limit.

- 5811603: A stored tool result's sandbox copy and a generated image's sandbox copy now go to the machine the shell runs on now. Before, after a mid-turn switch to another connected machine with the same workspace root, both were written to the machine the turn started on: a personal machine refused the write ("personal machine authority is no longer live"), so the copy was skipped, and a shared machine took a copy the shell could no longer see.
- 029cf46: The worker and API images are each about 200 MB smaller (65 MB compressed). Debian's ffmpeg pulls in Mesa's GPU driver stack through SDL and libGL, and its three largest libraries (Gallium, LLVM and Z3) are only ever loaded by GL/GBM drivers, which neither headless image uses. dpkg now leaves those files out while the packages stay installed, so ffmpeg and ffprobe keep exactly the same codecs, formats and filters, and the image build checks that every library and program still resolves what it links. The exclude is dropped again at the end of the install, so later package installs are complete. The sandbox image drops 69 MB (22 MB compressed) of Python bytecode that is never read: the Azure CLI's optimized (`-O`, `-OO`) copies and the bytecode of bundled libraries' own test suites. The desktop image drops the same Checkov test bytecode (12 MB, 4 MB compressed). Ordinary bytecode stays, because compiling on first use on a fresh box would slow the first `az`, pandas or checkov run by 1 to 5 seconds.
- Updated dependencies [e98213e]
- Updated dependencies [d0a2a24]
- Updated dependencies [e2a6007]
- Updated dependencies [d57265a]
- Updated dependencies [9995fdc]
- Updated dependencies [b507368]
- Updated dependencies [19ffd5f]
- Updated dependencies [031606f]
- Updated dependencies [88756d7]
- Updated dependencies [1aa2a72]
- Updated dependencies [1809c7c]
- Updated dependencies [f62bc67]
- Updated dependencies [465f69d]
- Updated dependencies [46ff2f1]
- Updated dependencies [462f8fb]
- Updated dependencies [37cfd0b]
  - @opengeni/config@6.45.0
  - @opengeni/runtime@6.45.0
  - @opengeni/sdk@6.45.0
  - @opengeni/db@6.45.0
  - @opengeni/core@6.45.0
  - @opengeni/network@6.45.0
  - @opengeni/contracts@6.45.0
  - @opengeni/documents@6.45.0
  - @opengeni/github@6.45.0
  - @opengeni/storage@6.45.0
  - @opengeni/codemode@6.45.0
  - @opengeni/events@6.45.0
  - @opengeni/capabilities@6.45.0
  - @opengeni/codex@6.45.0
  - @opengeni/xai-subscription@6.45.0
  - @opengeni/decisions@6.45.0
  - @opengeni/interaction@6.45.0
  - @opengeni/observability@6.45.0
  - @opengeni/tool-gateway@6.45.0
  - @opengeni/vaults@6.45.0
  - @opengeni/vaults-bitwarden@6.45.0
  - @opengeni/vaults-keeper@6.45.0
  - @opengeni/vaults-onepassword@6.45.0
  - @opengeni/vaults-protonpass@6.45.0
  - @opengeni/jev@6.45.0
  - @opengeni/agent-proto@6.45.0
  - @opengeni/subscriptions@6.45.0

## 6.44.0

### Patch Changes

- 32b770d: Files attached to a later message now reach the agent on every sandbox backend. Modal with S3-compatible storage, and in-container backends with S3-compatible or Azure Blob storage, used to receive attachments as storage mounts. A sandbox outlives the turn that created it and a live sandbox cannot gain mounts, so a file attached after the first turn never appeared and the agent's command on it failed with "No such file or directory". Attachments now always arrive as verified short-lived signed downloads, as they already did for the other backend and storage combinations, and the runtime refuses a file resource that has no download instead of mounting it.
- 14ae944: A drain that leaves an idle sandbox running now says why. Each such pass logs `sandbox reaper: drain skipped` with a fixed `reason` and counts `opengeni_sandbox_drain_skipped_total` by backend and reason. When open requests block the save, the log also names them (up to eight ids) and says whether it waits for a supervised command or for open requests. Before, the drain returned `skipped` with no log, so a box waiting on a request left by a crashed API or worker looked idle until its provider deadline.
- c17019a: Removed unused code and dependencies. `@opengeni/core` no longer depends on `@modelcontextprotocol/sdk`, which it never imported, and the repository drops the unused `streamdown` and `@pierre/trees` packages: 116 fewer packages in the lockfile (including mermaid, cytoscape and d3) and about 150 MB less on install. The web server's `/demo-api` proxy, which only served the React demo that the web image no longer ships, is gone with its Helm values `web.demoApiBaseUrl` and `web.demoApiCredentialsSecret`; `/demo-api` now answers 404 to GET and HEAD (and 405 to other methods, like every console path), and the chart ignores those values if set. If you created a Secret for `web.demoApiCredentialsSecret`, it is no longer mounted: delete it and revoke the key it held. The React demo's own dev server still provides `/demo-api` locally. Agent bakes also remove standalone helper binaries left in the bake directory by older bakes.

  The meeting word aligner no longer competes with the control worker's own work: it uses every CPU the worker may use but one (3 of the chart's 4), and it and speaker detection run at a lower CPU priority, so workflow tasks and heartbeats get the CPU first. The chart's control worker memory limit rises from 1Gi to 2Gi (requests unchanged, in both the default and small profiles), since the loaded aligner peaks near 900 MiB beside the worker's own ~640 MiB.

- c033fa6: Meeting transcripts from text-only models, such as a ChatGPT subscription, are placed on their words about three times faster: the chart now lets the control worker, which runs the word aligner, use up to 4 CPUs instead of 1 (`worker.control.resources.limits.cpu`; the 250m request is unchanged). On one CPU, 16 minutes of speech took 632 s to align; on four, about 200 s. Speaker detection, on the same worker, now also gets its default 4 threads instead of 1, so it finishes sooner for a few more CPU-seconds. Upgrading: a rollout of the control worker now needs up to 12 CPUs of `limits.cpu` (2 replicas and 1 surge) instead of 3, so raise a namespace `ResourceQuota` or `LimitRange` that caps it, or set the old limit back. If you turn on the control worker's CPU autoscaler, a long alignment reads as high utilization against the 250m request and scales it out. A dictation still being transcribed can no longer be replaced by a new version, because it is charged piece by piece as it is made; it answers `transcript_pending` as before.
- bf58405: Turns start faster. An OpenAI or Azure OpenAI turn now opens its model WebSocket while the rest of the turn is prepared, so the first model request no longer waits for its own handshake; nothing is sent to the provider until the real request, and a skipped warm-up is logged with its reason. Saving a turn's tool catalog no longer reads every entry back from the database and re-verifies it when the row was just inserted. The Console opened directly no longer downloads the chat's code, and the production web bundle budget is now checked in CI.
- a576761: Server images are smaller. The api, worker, web, artifact outbox and materializer images now start from a plain Debian base that carries the one distrusted Bun build, instead of the Bun image plus a second copied Bun: about 51 MB less compressed per server image and 71 MB less for web. The runtime dependency copy now skips native packages built for the other C library and type-only packages (worker closure 287 → 209 MB, api 129 → 115 MB), and the api and worker images load their native modules at build time so a wrong build fails the image. The api image bakes only the Connected Machine agent, which already embeds browserd and the computer helper, instead of standalone copies too (238 MB less); for a baked agent the install script finds no separate helpers and installs the agent alone. The web image no longer ships the public React demo (33 MB); `/react-demo` now answers 404. The desktop image no longer keeps the 146 MB Chrome installer in a layer, and the sandbox image drops its apt package lists after installing the Azure CLI.

  The Helm chart adds a small install profile, `values.small.yaml`: one replica of each process with right-sized requests, about 0.5 CPU and 1.75 GiB requested by the Opengeni processes instead of 3.2 CPU and 7.5 GiB (limits unchanged). The highly available defaults are unchanged and remain the recommendation for production clusters.

- 67df924: Long meetings finish transcribing. A meeting track whose speakers don't come from the model is now sent in pieces of at most 20 minutes, cut in the middle of a pause near each limit, so a two-hour microphone track is no longer one request near the model's two-hour maximum. Speech provider requests (meetings and voice input) pass Bun's `timeout: false`, so Bun's own five-minute idle timeout no longer cuts a slow answer off and reports it as a network failure; the request's own timeout decides and reports `timeout`. A piece that still times out after its provider's retries fails the version as `provider_timeout` at once instead of being retried by the job for hours.
- 2d82803: When the artifact materializer's startup identity probe or sandbox probe fails, its error now names the child's exit code or signal and carries up to 2,048 characters of its stderr on one line. Before, it said only "identity probe failed", so a sidecar that crashed at startup left no trace of why.
- 16258de: A meeting whose transcript has no speech no longer starts a meeting summary, so it keeps its default title and gets no notes or notes chat; its "No speech was found" state now offers Delete meeting to the person who recorded it, on the web and on phones. The web recorder now says when no sound reaches the microphone (muted or the wrong one selected) and what to check, like the phone recorder, and both now say it after 2.5 seconds of digital silence instead of 10, through `microphoneSilenceWatch` in `@opengeni/react/recordings`.
- b7370a6: A model request that hangs until its connection times out ("Request timed out.") now recovers the same turn after a short delay, like other provider connection failures, instead of failing the turn. This happened when a rate-limited Gemini request on Vertex never answered.
- e2ede0b: The meeting's owner, or whoever asked for the transcript in progress, can transcribe it again with another model, for example a faster one. The version in progress fails as "superseded" (a `recording.transcript.failed` event with that code), its worker stops within seconds, aborting its provider requests and word alignment, and it can no longer save or be charged. Other members still get `transcript_pending`, as does a replace once the version is being charged and saved (marked in the new `finishing_at` column, migration 1705), so a charged transcript is always kept. When nobody chose a meeting model and the deployment's default can't run, a usable model that times its own words now comes before a text-only one such as a ChatGPT subscription when both are paid the same way (by the deployment, or by the workspace), so nobody moves onto credits; a workspace with both a ChatGPT subscription and its own ElevenLabs key now uses the key, billed by ElevenLabs. Opengeni places a text-only model's words on the worker's CPU, at about half the audio's length.
- e54635a: `OPENGENI_EXPERIMENT_KNOWLEDGE_RETRIEVAL_GUIDANCE` is retired. The Knowledge retrieval, correction and standing-preference guidance it switched on by default is now always part of the agent instructions, so the default prompt is unchanged. A deployment that still sets the variable keeps booting: the value is ignored and a one-time warning asks the operator to remove it, including when it is set to `false`.

  `coreInstructions` and `composeAgentInstructions` in `@opengeni/runtime` no longer take an `experiments` parameter: they are now `coreInstructions(workspaceEnvironment, rig, session)` and `composeAgentInstructions(template, workspaceEnvironment, rig, session)`.

- 8d995e6: Scheduled runs of one organization that are due at the same instant now start 2 seconds apart instead of all at once, and none waits more than 60 seconds (past the 31st start, the rest share that last slot). Each start reserves the organization's next free slot in one database statement; the first start after a quiet spell goes at once, and an interval schedule never waits half its own period or more. Thirty-odd runs firing together at 08:00 UTC opened about a hundred fresh database connections in one second and made that minute use most of the production database's CPU. `OPENGENI_SCHEDULED_TASK_START_SPACING_MS` (default 2000, 0 turns it off) and `OPENGENI_SCHEDULED_TASK_START_MAX_DELAY_MS` (default 60000, at most 120000) tune it. Pacing is per organization: different organizations due at the same instant still start together. Event, manual and retried runs are not paced. Rolling back to a release without pacing is not replay-safe for starts still waiting for their slot (up to the maximum delay); set the spacing to 0 and wait that long first.

  The sandbox viewer names its viewer before attaching and releases it (best effort) when the panel closes or the chat changes, even if the attach never answered. The session header's last-turn policy no longer sends or keeps a model-account read whose request was cancelled. Listing a GitHub App's repositories reads its installations, and the pages after the first, concurrently, with at most 8 GitHub requests in flight across all installations, so large installations list in about two round trips instead of one per hundred repositories.

- 0760629: The single-node secret generator also writes a `kustomization.yaml`, so `kubectl -n opengeni apply -k <dir>` (kubectl 1.21 or later) creates all four Secrets in one step; `--kustomization-only` adds it to a directory generated earlier without rotating its credentials. The previous Garage command mixed `--from-env-file` with `--from-file`, which kubectl rejects, and the deployment planner's OpenSandbox variant mixed in `--from-literal`; the planner now merges OpenSandbox's keys into the runtime Secret afterwards and stops if they are unset. The self-host guide, chart README and small profile now send one-machine trials to `values.single-node.example.yaml` (no per-pod caps) and keep the small profile for small clusters.
- 5fb2505: A new chat turn no longer loses the provider's prompt cache because older screenshots were omitted. Older tool-result images are still replaced by a note in batches of 5, but the omission now only grows at a turn that starts at least 5 minutes after the previous one (when the cache may have expired anyway), or once more than 20 older images would stay inline. Before, a turn that crossed a batch boundary made the next turn's first request rewrite the history from the first newly omitted image, so everything after it was billed again uncached; on Claude chats with screenshots 3 of 4 quick turn starts lost the cached history. The count is decided from the stored history rows, so every request of a turn and every later turn computes the same history. `ActiveSessionHistoryRow` carries the row's `createdAt`.

  Claude models on a workspace's or organization's OpenAI-compatible Chat endpoint (for example Claude on Bedrock behind a gateway) now get prompt-cache breakpoints: the request marks the system prompt, the end of the previous request and the newest message with `cache_control`, which such gateways pass on to Claude. Before, no breakpoint was sent, so Claude there never cached. A request that already carries its own `cache_control` is left alone. If an endpoint rejects the markers (a 400 or 422 about the field), the request is sent again once without them and that endpoint gets none from then on, so a strict server never fails a turn. Chat usage also reads cache reads and writes that a server reports only in `cache_read_input_tokens`, `cache_creation_input_tokens` or `prompt_cache_hit_tokens`.

  The history-rewrite prompt-cache alert now needs 1M cached tokens in 6h instead of 10M, so a provider with few chats still alerts.

- ec3a005: Turns start faster. The turn worker keeps at least 4 database connections open between turns (`OPENGENI_WORKER_DATABASE_WARM_CONNECTIONS`; the control worker keeps none). It is a floor, not extra connections: connections in use count toward it, so a worker holds max(its peak concurrent use, 4), never more than the pool maximum. It warms them because a new connection plans every query from scratch: a session read took 61 ms on a new connection and 5 ms on a warm one, and turns usually arrive less often than the 30-second idle timeout. The claim also starts loading provider credentials as soon as the capability settings are read, alongside the session read, and starts the human-input and approval resume reads as soon as the trigger is read; results and errors are unchanged. New worker metrics show pool behaviour: `opengeni_database_pool_connections_opened_total`, `opengeni_database_pool_connection_open_seconds` and `opengeni_database_pool_transaction_admission_seconds` (pool wait, any connection open, and BEGIN). `createDb` takes `poolObserver` and `warmConnections` for the same.
- Updated dependencies [639ec54]
- Updated dependencies [32b770d]
- Updated dependencies [65a7088]
- Updated dependencies [eb6c41f]
- Updated dependencies [c0355db]
- Updated dependencies [14ae944]
- Updated dependencies [c17019a]
- Updated dependencies [c033fa6]
- Updated dependencies [bf58405]
- Updated dependencies [b2df3ed]
- Updated dependencies [72cb5cf]
- Updated dependencies [67df924]
- Updated dependencies [16258de]
- Updated dependencies [da4e39d]
- Updated dependencies [939617c]
- Updated dependencies [e4ddb8a]
- Updated dependencies [0a255a8]
- Updated dependencies [e0a40f3]
- Updated dependencies [14e743f]
- Updated dependencies [e2ede0b]
- Updated dependencies [e54635a]
- Updated dependencies [7b12b21]
- Updated dependencies [8d995e6]
- Updated dependencies [8cefd06]
- Updated dependencies [09f96c5]
- Updated dependencies [5fb2505]
- Updated dependencies [ec3a005]
- Updated dependencies [93ab3bf]
- Updated dependencies [c59e09a]
- Updated dependencies [e2ede0b]
- Updated dependencies [d76584c]
- Updated dependencies [a390ce0]
  - @opengeni/contracts@6.44.0
  - @opengeni/runtime@6.44.0
  - @opengeni/core@6.44.0
  - @opengeni/db@6.44.0
  - @opengeni/observability@6.44.0
  - @opengeni/sdk@6.44.0
  - @opengeni/capabilities@6.44.0
  - @opengeni/network@6.44.0
  - @opengeni/config@6.44.0
  - @opengeni/github@6.44.0
  - @opengeni/xai-subscription@6.44.0
  - @opengeni/codemode@6.44.0
  - @opengeni/codex@6.44.0
  - @opengeni/decisions@6.44.0
  - @opengeni/documents@6.44.0
  - @opengeni/events@6.44.0
  - @opengeni/interaction@6.44.0
  - @opengeni/storage@6.44.0
  - @opengeni/tool-gateway@6.44.0
  - @opengeni/vaults@6.44.0
  - @opengeni/vaults-bitwarden@6.44.0
  - @opengeni/vaults-keeper@6.44.0
  - @opengeni/vaults-onepassword@6.44.0
  - @opengeni/vaults-protonpass@6.44.0
  - @opengeni/jev@6.44.0
  - @opengeni/agent-proto@6.44.0
  - @opengeni/subscriptions@6.44.0

## 6.43.0

### Patch Changes

- 3e4f98b: The "worker activity raised process memory" warning now keeps the activity's name and its memory figures in structured logs; the log projection had dropped them.
- db6ac6d: Sessions waiting for provider capacity no longer slow down every other session. A waiting session used to keep one long workflow run for days, adding history at every check, and when many waiters woke together (a shared reset time or one capacity change) the control worker had to replay each of those long histories before it could do anything else, so prompts, dictation and other session work queued behind it for up to minutes. A waiting session now starts a fresh, short run before each sleep, so a wake replays only a few events. Nothing is lost at the boundary: the wait and any pending wake are stored in the database. Sessions recorded before this change keep their existing runs until their next check.
- aae7447: A Modal workspace capture no longer moves most of a large archive into worker memory. Under Bun, the HTTP/2 client keeps granting Modal flow-control credit while the exec stdout stream is paused, so the box's `tar` streamed the whole archive into worker memory whenever the worker's disk spool was slower than the network (a 1.2 GB capture grew a worker by about 3 GB). The box's `tar` now stops every 8 MB at a checkpoint until the worker grants that window over stdin, and the worker grants at most two windows ahead of what it has received. This bounds the capture's in-flight bytes however the transport buffers them. Workers also record each activity's peak process memory growth (`opengeni_worker_activity_peak_rss_growth_bytes`) and log the activity by name when it passes 256 MiB.
- 3499020: A turn no longer fails when, during a rolling deploy, an older worker picks up work whose saved data names something only the newer release knows (a new tool, kind or field). The worker leaves the work for one that can read it, and the session retries for up to 30 minutes before recording a failure. Admission failures that are not retried now record the underlying error's class, and every pre-claim failure is logged with its classification.
- 047fd2a: A tool result too large to show whole now says so on its first line, before the content, as well as after the part shown, and new chats carry `tool_result_read` in every request, so the model can read on with one call instead of finding the reader through tool search first. A model `skill_read` of several files returns each file whole or not at all and names the files left out with the exact read. Existing chats keep their tool list, and results already sent replay unchanged.
- Updated dependencies [3e4f98b]
- Updated dependencies [bc56bf0]
- Updated dependencies [73be2cb]
- Updated dependencies [240a57e]
- Updated dependencies [e4b5533]
- Updated dependencies [2d054b6]
- Updated dependencies [70c6343]
- Updated dependencies [f4898c1]
- Updated dependencies [8ba958c]
- Updated dependencies [982f99b]
- Updated dependencies [6111731]
- Updated dependencies [b9a1fd6]
- Updated dependencies [aae7447]
- Updated dependencies [ed6678e]
- Updated dependencies [5a33515]
- Updated dependencies [78df5ae]
- Updated dependencies [8765f03]
- Updated dependencies [3499020]
- Updated dependencies [1450728]
- Updated dependencies [b72bfbe]
- Updated dependencies [214dec3]
- Updated dependencies [31d82e7]
- Updated dependencies [9224269]
- Updated dependencies [62bc6f0]
- Updated dependencies [3b59865]
- Updated dependencies [5932b7c]
- Updated dependencies [bbb0e01]
- Updated dependencies [047fd2a]
- Updated dependencies [8382613]
- Updated dependencies [6d8357d]
  - @opengeni/observability@6.43.0
  - @opengeni/contracts@6.43.0
  - @opengeni/sdk@6.43.0
  - @opengeni/db@6.43.0
  - @opengeni/core@6.43.0
  - @opengeni/codex@6.43.0
  - @opengeni/network@6.43.0
  - @opengeni/runtime@6.43.0
  - @opengeni/decisions@6.43.0
  - @opengeni/config@6.43.0
  - @opengeni/xai-subscription@6.43.0
  - @opengeni/tool-gateway@6.43.0
  - @opengeni/capabilities@6.43.0
  - @opengeni/codemode@6.43.0
  - @opengeni/documents@6.43.0
  - @opengeni/events@6.43.0
  - @opengeni/github@6.43.0
  - @opengeni/interaction@6.43.0
  - @opengeni/storage@6.43.0
  - @opengeni/vaults@6.43.0
  - @opengeni/vaults-bitwarden@6.43.0
  - @opengeni/vaults-keeper@6.43.0
  - @opengeni/vaults-onepassword@6.43.0
  - @opengeni/vaults-protonpass@6.43.0
  - @opengeni/jev@6.43.0
  - @opengeni/agent-proto@6.43.0
  - @opengeni/subscriptions@6.43.0

## 6.42.1

### Patch Changes

- 335184d: Writing a turn's terminal event no longer re-reads every model call of the turn to attach its `usage`. Running per-turn credit totals (`session_turn_credit_totals`, `session_turn_credit_calls`), kept exact by triggers on `session_events` and `usage_events`, hold what the previous full sum computed, and the terminal trigger reads them; a turn whose totals are not ready (it predates the migration, has a refund row, or had a counted row updated) still gets the previous full sum, so `usage` is unchanged. The migrations install the triggers one table per migration, each with a short lock wait retried with jitter, without reading history, and a batched backfill recounts earlier turns one per transaction while writers continue. Application statements write the totals only through the triggers (a role running its own SQL could still write its own account's rows through a temporary trigger; that changes only the shown `usage`, never a charge, and the drift check reports it). Reads outside the triggers are limited to the workspace and to sessions the person may see; deleting a session deletes its rows, and a TRUNCATE of either source clears them. The worker compares one bounded turn of a few accounts each metrics cycle with a full recount (`opengeni_session_turn_credit_totals_checked_turns`, `opengeni_session_turn_credit_totals_skipped_turns`, `opengeni_session_turn_credit_totals_mismatched_turns`; all -1 when the check fails).

  Readiness probes no longer fingerprint the database catalogs every 10 seconds: a passing runtime posture inspection stands for 60 seconds per process, with only a connectivity check in between, and any failed probe inspects in full again until one passes.

- Updated dependencies [a28280a]
- Updated dependencies [7508c74]
- Updated dependencies [d13b53d]
- Updated dependencies [335184d]
  - @opengeni/db@6.42.1
  - @opengeni/core@6.42.1
  - @opengeni/documents@6.42.1
  - @opengeni/events@6.42.1
  - @opengeni/agent-proto@6.42.1
  - @opengeni/capabilities@6.42.1
  - @opengeni/codemode@6.42.1
  - @opengeni/codex@6.42.1
  - @opengeni/config@6.42.1
  - @opengeni/contracts@6.42.1
  - @opengeni/decisions@6.42.1
  - @opengeni/github@6.42.1
  - @opengeni/interaction@6.42.1
  - @opengeni/jev@6.42.1
  - @opengeni/network@6.42.1
  - @opengeni/observability@6.42.1
  - @opengeni/runtime@6.42.1
  - @opengeni/sdk@6.42.1
  - @opengeni/storage@6.42.1
  - @opengeni/subscriptions@6.42.1
  - @opengeni/tool-gateway@6.42.1
  - @opengeni/vaults@6.42.1
  - @opengeni/vaults-bitwarden@6.42.1
  - @opengeni/vaults-keeper@6.42.1
  - @opengeni/vaults-onepassword@6.42.1
  - @opengeni/vaults-protonpass@6.42.1
  - @opengeni/xai-subscription@6.42.1

## 6.42.0

### Patch Changes

- 1b8fd9c: Credit balance reads no longer sum the whole credit ledger: a per-account totals table (`credit_ledger_account_totals`), kept exact by statement-level ledger triggers, holds each account's balance and API spend, and both the balance read and the `credit_balance_by_account` metric use it. The migration installs the triggers without reading the ledger and an online batched backfill completes one account per transaction; until an account is complete, reads recount its ledger. The runtime role can read but not write the totals, a ledger TRUNCATE clears them, and the worker samples accounts each metrics cycle and reports any totals that differ from a recount (`opengeni_credit_ledger_totals_mismatched_accounts`). The subscription plan maintenance inventory reads the same accounts with a cheaper plan, helped by a partial index on verified signup trial grants.
- 52c2fea: A sandbox whose workspace was already saved, but whose box was gone before the drain could stop it, now finishes draining on the next reaper tick instead of failing every 30 seconds and staying fenced. Leases already stuck this way recover on their own. Warm time is charged up to an earlier attempt's recorded stop cutoff, and not past the last meter tick when there is none. The drain-failure warning names the thrown error's class, and `opengeni_sandbox_provider_gone_after_save_total` counts these drains. A sandbox refused by a running-box or daily limit answers 429 with `Retry-After` so retrying clients back off: a young organization's spent first-day box time names when it is a day old, and the turnless first-day bound is a non-retryable 429.

  Model calls to a customer's own OpenAI-compatible endpoint whose physical request cannot reach it (connection refused or reset, name not found, TLS, socket or timeout) or that answer a client error other than 400, 404, 405, 413 or 422 now count as `customer_provider` failures instead of platform failures. Our own dispatch checkpoint and resolver failures stay platform.

- 9d0896d: Email sign-in can now require the same Turnstile challenge as email sign-up, to stop scripted password guessing. Turn it on with `OPENGENI_SIGN_IN_CHALLENGE_ENABLED=true` (default off; needs the signup challenge on). The client config then reports `signInChallengeRequired`, the Sign in form shows the widget and sends its token, and refusals use sign-up's error codes.

  Failed rows in the missing quiescence-receipt wake repair now log their error class and PostgreSQL SQLSTATE (no IDs or messages), so the worker's repair failures can be diagnosed.

- f88a948: A turn that fails because the organization's plan refuses a sandbox (no paid plan or credit, a card to verify, or the Free plan's daily box time spent) now counts as `failure_origin="customer_plan"` instead of a platform failure, and the turn-failure alert and Runtime Failures dashboard leave it out of the platform ratio.
- 27ba8d2: Record a failed automation run when dispatch exhausts its retries, and notify its owner, if any, once without pausing the automation.
- b731e71: Sandbox reaper failures are diagnosable from logs. "sandbox reaper: per-sandbox drain failed" and "sandbox reaper: retained-process settlement failed" now record a protected failure diagnostic (throw site, process correlation) and log its `correlationId`, the hashed `sandboxLeaseKey`, lease epoch and backend, the cause's reviewed class, sandbox fence code (`causeFenceCode`) and SQLSTATE, and a one-way `causeFingerprint` of its message that `scripts/resolve-rejection-fingerprint.ts` maps back to the source literal. Before, both lines dropped their error entirely, and the settlement line carried no correlation at all.

  A viewer attach (`POST /v1/workspaces/:workspaceId/sessions/:id/viewers`) whose caller disconnects while the attach waits on a sandbox lifecycle transition now answers 499 with no body, the client-gone convention, instead of logging a 500 `internal_error`.

- ae08e32: Restoring an archived chat from long-term storage no longer fails forever when one of its inbox updates carried accepted subscription authority (for example a background result caused by a turn accepted before a provider cutover). The restore now copies that authority record again, as when the update was first accepted. Session archive failure logs also keep the database SQLSTATE, never the message.
- df9d061: An approval or question answer can no longer stop a session with "Open suffix resume event does not match an interruption".

  - Only an answer recorded for the paused turn resumes it. Previously, a message sent while an earlier turn waited for approval could be resumed by that earlier turn's decision once it paused for its own approval.
  - The scheduler and the resume claim now share one rule for this.
  - A resume whose answer no longer matches an open call applies the pause's other decisions and keeps waiting for the rest, instead of failing the turn.
  - A call that was still waiting for approval when its turn ended (for example because a new message replaced the pause) is now recorded as never run, instead of as an unknown outcome.
  - The Connected Machine checkpoint note now shows only for sandbox failures.

- Updated dependencies [81c930e]
- Updated dependencies [531532b]
- Updated dependencies [1b8fd9c]
- Updated dependencies [82de8aa]
- Updated dependencies [c79fae8]
- Updated dependencies [52c2fea]
- Updated dependencies [9d0896d]
- Updated dependencies [c00db19]
- Updated dependencies [2f8dd47]
- Updated dependencies [a55b31b]
- Updated dependencies [bf87544]
- Updated dependencies [dda9e3b]
- Updated dependencies [cd461f0]
- Updated dependencies [bf91461]
- Updated dependencies [f88a948]
- Updated dependencies [e042760]
- Updated dependencies [27ba8d2]
- Updated dependencies [42dc05c]
- Updated dependencies [826dcce]
- Updated dependencies [b731e71]
- Updated dependencies [3ace70b]
- Updated dependencies [b70dfb9]
- Updated dependencies [ae08e32]
- Updated dependencies [b7064b0]
- Updated dependencies [d8d2b46]
- Updated dependencies [024d5ee]
- Updated dependencies [962c6d7]
- Updated dependencies [ebca2a8]
- Updated dependencies [df9d061]
  - @opengeni/db@6.42.0
  - @opengeni/core@6.42.0
  - @opengeni/observability@6.42.0
  - @opengeni/runtime@6.42.0
  - @opengeni/config@6.42.0
  - @opengeni/contracts@6.42.0
  - @opengeni/sdk@6.42.0
  - @opengeni/documents@6.42.0
  - @opengeni/events@6.42.0
  - @opengeni/tool-gateway@6.42.0
  - @opengeni/github@6.42.0
  - @opengeni/storage@6.42.0
  - @opengeni/capabilities@6.42.0
  - @opengeni/codemode@6.42.0
  - @opengeni/codex@6.42.0
  - @opengeni/decisions@6.42.0
  - @opengeni/interaction@6.42.0
  - @opengeni/vaults@6.42.0
  - @opengeni/vaults-bitwarden@6.42.0
  - @opengeni/vaults-keeper@6.42.0
  - @opengeni/vaults-onepassword@6.42.0
  - @opengeni/vaults-protonpass@6.42.0
  - @opengeni/jev@6.42.0
  - @opengeni/agent-proto@6.42.0
  - @opengeni/network@6.42.0
  - @opengeni/subscriptions@6.42.0
  - @opengeni/xai-subscription@6.42.0

## 6.41.0

### Patch Changes

- Updated dependencies [ca5b614]
- Updated dependencies [bbbeecf]
- Updated dependencies [dd6dd0b]
  - @opengeni/core@6.41.0
  - @opengeni/config@6.41.0
  - @opengeni/contracts@6.41.0
  - @opengeni/db@6.41.0
  - @opengeni/sdk@6.41.0
  - @opengeni/documents@6.41.0
  - @opengeni/github@6.41.0
  - @opengeni/runtime@6.41.0
  - @opengeni/storage@6.41.0
  - @opengeni/capabilities@6.41.0
  - @opengeni/codemode@6.41.0
  - @opengeni/codex@6.41.0
  - @opengeni/decisions@6.41.0
  - @opengeni/events@6.41.0
  - @opengeni/interaction@6.41.0
  - @opengeni/observability@6.41.0
  - @opengeni/tool-gateway@6.41.0
  - @opengeni/vaults@6.41.0
  - @opengeni/vaults-bitwarden@6.41.0
  - @opengeni/vaults-keeper@6.41.0
  - @opengeni/vaults-onepassword@6.41.0
  - @opengeni/vaults-protonpass@6.41.0
  - @opengeni/jev@6.41.0
  - @opengeni/agent-proto@6.41.0
  - @opengeni/network@6.41.0
  - @opengeni/subscriptions@6.41.0
  - @opengeni/xai-subscription@6.41.0

## 6.40.0

### Patch Changes

- Updated dependencies [2a4f625]
- Updated dependencies [928df9f]
- Updated dependencies [8a8579a]
- Updated dependencies [2a4f625]
- Updated dependencies [2a4f625]
  - @opengeni/core@6.40.0
  - @opengeni/runtime@6.40.0
  - @opengeni/contracts@6.40.0
  - @opengeni/db@6.40.0
  - @opengeni/sdk@6.40.0
  - @opengeni/capabilities@6.40.0
  - @opengeni/codemode@6.40.0
  - @opengeni/codex@6.40.0
  - @opengeni/config@6.40.0
  - @opengeni/decisions@6.40.0
  - @opengeni/documents@6.40.0
  - @opengeni/events@6.40.0
  - @opengeni/github@6.40.0
  - @opengeni/interaction@6.40.0
  - @opengeni/observability@6.40.0
  - @opengeni/storage@6.40.0
  - @opengeni/tool-gateway@6.40.0
  - @opengeni/vaults@6.40.0
  - @opengeni/vaults-bitwarden@6.40.0
  - @opengeni/vaults-keeper@6.40.0
  - @opengeni/vaults-onepassword@6.40.0
  - @opengeni/vaults-protonpass@6.40.0
  - @opengeni/jev@6.40.0
  - @opengeni/agent-proto@6.40.0
  - @opengeni/network@6.40.0
  - @opengeni/subscriptions@6.40.0
  - @opengeni/xai-subscription@6.40.0

## 6.39.0

### Patch Changes

- Updated dependencies [e4598af]
- Updated dependencies [e4598af]
- Updated dependencies [9012657]
- Updated dependencies [58b1b0e]
- Updated dependencies [1f28f11]
- Updated dependencies [fb71d94]
- Updated dependencies [b8a49e1]
  - @opengeni/contracts@6.39.0
  - @opengeni/sdk@6.39.0
  - @opengeni/codemode@6.39.0
  - @opengeni/runtime@6.39.0
  - @opengeni/core@6.39.0
  - @opengeni/capabilities@6.39.0
  - @opengeni/codex@6.39.0
  - @opengeni/config@6.39.0
  - @opengeni/db@6.39.0
  - @opengeni/decisions@6.39.0
  - @opengeni/documents@6.39.0
  - @opengeni/events@6.39.0
  - @opengeni/github@6.39.0
  - @opengeni/interaction@6.39.0
  - @opengeni/observability@6.39.0
  - @opengeni/storage@6.39.0
  - @opengeni/tool-gateway@6.39.0
  - @opengeni/vaults@6.39.0
  - @opengeni/vaults-bitwarden@6.39.0
  - @opengeni/vaults-keeper@6.39.0
  - @opengeni/vaults-onepassword@6.39.0
  - @opengeni/vaults-protonpass@6.39.0
  - @opengeni/jev@6.39.0
  - @opengeni/agent-proto@6.39.0
  - @opengeni/network@6.39.0
  - @opengeni/subscriptions@6.39.0
  - @opengeni/xai-subscription@6.39.0

## 6.38.0

### Patch Changes

- bfe5398: A chat pinned to one subscription account now says so when it waits for that account. The chat keeps honouring the pin: its turn still waits for the chosen account and never moves to another one by itself. But the wait no longer tells people to switch the chat to another model, which did not help, because the pin holds whatever the model.

  - The composer shows "This chat is pinned to the Claude account “Team”, which is out of capacity. Resets Sat 18:00." with one button, **Use automatic account choice**. It switches the chat back to automatic account choice through the existing session account choice (`connectionId: null`), which applies to the waiting turn, so it continues at once on another account. People who can't manage the chat are told who can. A turned-off or no-longer-eligible pinned account gets the same notice and button.
  - The timeline keeps the wait's own explanation instead of the generic "switch to another model" line.
  - The person's inbox notification is titled "Chat waiting for its pinned Claude account", names the account and when it has room again, and offers automatic account choice instead of a model switch. It is still sent once per waiting turn and updated in place when what it said changes.
  - A worker's parent agent is told the same, with the `setSessionModelAccount` action (`connectionId: null`) as the way to let the worker continue, instead of `session_set_model`.

  The account is named by its label only when the label is not an email address. The internal wait field that named an account needing a new sign-in is now `waitAccount` (type `SubscriptionWaitAccount`; `SubscriptionReconnectAccount` remains as a deprecated alias) and also names a pinned account.

- c05ba68: Automations that run an agent with Memory are no longer refused when they start. Microsoft Teams chats with an agent now get its Memory, as Slack and app chats do.
  An automation whose agent was deleted or is no longer shared now stops with a clear reason instead of retrying.
- Updated dependencies [f1289fa]
- Updated dependencies [969cb9b]
- Updated dependencies [f9b646c]
- Updated dependencies [14d9e24]
- Updated dependencies [020a5df]
- Updated dependencies [3e41dc8]
- Updated dependencies [5b2cd0d]
- Updated dependencies [bd4550b]
- Updated dependencies [b193d0c]
- Updated dependencies [66afd96]
- Updated dependencies [279ae6e]
- Updated dependencies [bfe5398]
- Updated dependencies [c05ba68]
- Updated dependencies [b76dd79]
- Updated dependencies [47f4951]
- Updated dependencies [d1ecb10]
- Updated dependencies [b902e4e]
- Updated dependencies [262c8b2]
  - @opengeni/contracts@6.38.0
  - @opengeni/sdk@6.38.0
  - @opengeni/capabilities@6.38.0
  - @opengeni/runtime@6.38.0
  - @opengeni/db@6.38.0
  - @opengeni/config@6.38.0
  - @opengeni/subscriptions@6.38.0
  - @opengeni/core@6.38.0
  - @opengeni/codemode@6.38.0
  - @opengeni/codex@6.38.0
  - @opengeni/decisions@6.38.0
  - @opengeni/documents@6.38.0
  - @opengeni/events@6.38.0
  - @opengeni/github@6.38.0
  - @opengeni/interaction@6.38.0
  - @opengeni/observability@6.38.0
  - @opengeni/storage@6.38.0
  - @opengeni/tool-gateway@6.38.0
  - @opengeni/vaults@6.38.0
  - @opengeni/vaults-bitwarden@6.38.0
  - @opengeni/vaults-keeper@6.38.0
  - @opengeni/vaults-onepassword@6.38.0
  - @opengeni/vaults-protonpass@6.38.0
  - @opengeni/jev@6.38.0
  - @opengeni/agent-proto@6.38.0
  - @opengeni/network@6.38.0
  - @opengeni/xai-subscription@6.38.0

## 6.37.3

### Patch Changes

- Updated dependencies [e93d6d4]
- Updated dependencies [556abe5]
- Updated dependencies [556abe5]
  - @opengeni/observability@6.37.3
  - @opengeni/runtime@6.37.3
  - @opengeni/contracts@6.37.3
  - @opengeni/db@6.37.3
  - @opengeni/core@6.37.3
  - @opengeni/tool-gateway@6.37.3
  - @opengeni/capabilities@6.37.3
  - @opengeni/codemode@6.37.3
  - @opengeni/codex@6.37.3
  - @opengeni/config@6.37.3
  - @opengeni/decisions@6.37.3
  - @opengeni/documents@6.37.3
  - @opengeni/events@6.37.3
  - @opengeni/github@6.37.3
  - @opengeni/interaction@6.37.3
  - @opengeni/sdk@6.37.3
  - @opengeni/storage@6.37.3
  - @opengeni/vaults@6.37.3
  - @opengeni/vaults-bitwarden@6.37.3
  - @opengeni/vaults-keeper@6.37.3
  - @opengeni/vaults-onepassword@6.37.3
  - @opengeni/vaults-protonpass@6.37.3
  - @opengeni/jev@6.37.3
  - @opengeni/agent-proto@6.37.3
  - @opengeni/network@6.37.3
  - @opengeni/subscriptions@6.37.3
  - @opengeni/xai-subscription@6.37.3

## 6.37.2

### Patch Changes

- Updated dependencies [3fc742f]
- Updated dependencies [9b5daaa]
- Updated dependencies [c78d62c]
- Updated dependencies [8ee5e81]
  - @opengeni/runtime@6.37.2
  - @opengeni/contracts@6.37.2
  - @opengeni/db@6.37.2
  - @opengeni/core@6.37.2
  - @opengeni/capabilities@6.37.2
  - @opengeni/codemode@6.37.2
  - @opengeni/codex@6.37.2
  - @opengeni/config@6.37.2
  - @opengeni/decisions@6.37.2
  - @opengeni/documents@6.37.2
  - @opengeni/events@6.37.2
  - @opengeni/github@6.37.2
  - @opengeni/interaction@6.37.2
  - @opengeni/observability@6.37.2
  - @opengeni/sdk@6.37.2
  - @opengeni/storage@6.37.2
  - @opengeni/tool-gateway@6.37.2
  - @opengeni/vaults@6.37.2
  - @opengeni/vaults-bitwarden@6.37.2
  - @opengeni/vaults-keeper@6.37.2
  - @opengeni/vaults-onepassword@6.37.2
  - @opengeni/vaults-protonpass@6.37.2
  - @opengeni/jev@6.37.2
  - @opengeni/agent-proto@6.37.2
  - @opengeni/network@6.37.2
  - @opengeni/subscriptions@6.37.2
  - @opengeni/xai-subscription@6.37.2

## 6.37.1

### Patch Changes

- ae9c227: Require Node.js 22.15 or later (`engines.node`) for the packages that load `@opengeni/storage`, which uses zlib's zstd streams; on older Node versions the import fails.
- e71502d: Require Node.js 22.19 or later (`engines.node`) for the packages that load `@opengeni/runtime`, whose `e2b` dependency requires it; installers that enforce engines refused them on 22.15.
- Updated dependencies [ae9c227]
- Updated dependencies [3595193]
- Updated dependencies [e71502d]
- Updated dependencies [ae9c227]
- Updated dependencies [e71502d]
- Updated dependencies [bc538e2]
- Updated dependencies [1d7c08a]
- Updated dependencies [17783d3]
- Updated dependencies [e71502d]
  - @opengeni/runtime@6.37.1
  - @opengeni/db@6.37.1
  - @opengeni/core@6.37.1
  - @opengeni/storage@6.37.1
  - @opengeni/documents@6.37.1
  - @opengeni/config@6.37.1
  - @opengeni/events@6.37.1
  - @opengeni/github@6.37.1
  - @opengeni/agent-proto@6.37.1
  - @opengeni/capabilities@6.37.1
  - @opengeni/codemode@6.37.1
  - @opengeni/codex@6.37.1
  - @opengeni/contracts@6.37.1
  - @opengeni/decisions@6.37.1
  - @opengeni/interaction@6.37.1
  - @opengeni/jev@6.37.1
  - @opengeni/network@6.37.1
  - @opengeni/observability@6.37.1
  - @opengeni/sdk@6.37.1
  - @opengeni/subscriptions@6.37.1
  - @opengeni/tool-gateway@6.37.1
  - @opengeni/vaults@6.37.1
  - @opengeni/vaults-bitwarden@6.37.1
  - @opengeni/vaults-keeper@6.37.1
  - @opengeni/vaults-onepassword@6.37.1
  - @opengeni/vaults-protonpass@6.37.1
  - @opengeni/xai-subscription@6.37.1

## 6.37.0

### Patch Changes

- Updated dependencies [cc649c3]
- Updated dependencies [c778f4a]
- Updated dependencies [9eee30c]
- Updated dependencies [a2ad192]
- Updated dependencies [19fe301]
- Updated dependencies [36f5f96]
- Updated dependencies [cf218c3]
- Updated dependencies [ee17f5d]
- Updated dependencies [9f7efdb]
- Updated dependencies [20daa38]
- Updated dependencies [a0b9135]
  - @opengeni/db@6.37.0
  - @opengeni/sdk@6.37.0
  - @opengeni/contracts@6.37.0
  - @opengeni/runtime@6.37.0
  - @opengeni/capabilities@6.37.0
  - @opengeni/subscriptions@6.37.0
  - @opengeni/network@6.37.0
  - @opengeni/core@6.37.0
  - @opengeni/documents@6.37.0
  - @opengeni/events@6.37.0
  - @opengeni/codemode@6.37.0
  - @opengeni/codex@6.37.0
  - @opengeni/config@6.37.0
  - @opengeni/decisions@6.37.0
  - @opengeni/github@6.37.0
  - @opengeni/interaction@6.37.0
  - @opengeni/observability@6.37.0
  - @opengeni/storage@6.37.0
  - @opengeni/tool-gateway@6.37.0
  - @opengeni/vaults@6.37.0
  - @opengeni/vaults-bitwarden@6.37.0
  - @opengeni/vaults-keeper@6.37.0
  - @opengeni/vaults-onepassword@6.37.0
  - @opengeni/vaults-protonpass@6.37.0
  - @opengeni/xai-subscription@6.37.0
  - @opengeni/jev@6.37.0
  - @opengeni/agent-proto@6.37.0

## 6.36.0

### Minor Changes

- 8ace4d4: Run Claude on Amazon Bedrock with the deployment's AWS identity: set `OPENGENI_BEDROCK_REGION` to use the native Messages transport against Bedrock, with `eu.`/`us.`/`global.` inference profiles, inference-profile ARNs, model discovery, Bedrock pricing and opt-in per-user cost attribution through an assumed role. The deployment model credential source (`ModelCredentialSourceV1` `mechanism`) gains the value `aws_iam`; clients that switch on it should treat unknown values as a deployment credential. While Bedrock is on, `OPENGENI_MODEL_PROVIDERS_JSON` cannot use the provider id `bedrock`.

### Patch Changes

- 55539f1: Show where recordings spend time between Stop and the transcript. The SDK measures storage uploads and finalize, React measures transcript delivery and composer insertion, and the API and worker emit recording stage timings with a shared recording key. Transcript long polling reports its intentional wait separately from active API work.
- b7b28cf: Giving a connected account more access is now one clear step. When an action set to Ask first needs access its account doesn't have yet (for example marking Gmail messages as read on a read-only connection), its approval card says so in one line ("Google will ask you to allow Opengeni to organize your Gmail (one time).") and Approve opens Google's consent first, then approves that one call. Later calls still ask according to your approval settings. The action's review carries the missing access as `accessNeeded`.

  When no approval is involved, the access card names the action ("Allow Opengeni to organize your Gmail"), says what it includes and that your approval settings still decide what runs without asking. It shows the service's logo, and its button goes straight to the provider's consent page ("Allow in Google"), shows that it is waiting, and says "Allowed" when done, with no setup dialog in between. Sign-in popups for these cards close themselves when finished instead of loading the app inside the popup. When an agent hits the same missing access more than once, the chat shows one card.

  An email to be sent is still shown in full on that card. If the provider's window is closed, pressing Decline or Approve again stops waiting for it. One consent covers the account's other waiting actions, so they no longer ask the provider again and can be approved together. If the person unticks the added access on Google's page, the sign-in fails and the account is unchanged, instead of showing "Allowed". Slack links an action whose account still needs access to the chat, where it is approved or declined, instead of offering the buttons.

  For hosts: `ApprovalSurface` takes `onAllowAccess(access, approval, signal)`, called in the Approve click for an action with `review.accessNeeded`; the signal aborts when the person presses again. Without it, the card says the access is still missing (`approvalSurface.accessStillMissing`). `MessageTimeline`'s `onReconnect` may now return `{ outcome: "done" }` and receives an abort `signal`; the types are exported as `AuthNeededRecoveryHandler`, `AuthNeededRecoveryOptions`, `AuthNeededRecoveryResult` and `ToolReviewAccessNeeded`. The unused message keys `messageTimeline.accessDraftAndSendEmail`, `accessOrganizeMailbox`, `allowAccess`, `giveProviderMoreAccess` and `itNeedsPermissionTo` were removed; overrides of them no longer apply. `@opengeni/connect/browser-navigation` exports the popup reservation on its own.

  A chat whose agent waits on a connection card (connect, reconnect or more access) now shows as needing you, like an approval: in Needs you, with the orange dot, and on the parent chat's "needs you" bar for a sub-agent. The card stays pinned above the composer meanwhile. It clears when the card is done or the agent works again (for example after your next message); a card it still needs is posted again. Agents can't post or withdraw `connection-card:` notices themselves. Without `onAllowAccess` (for example `SessionConversation` hosts), approving such an action runs it without the access, and the agent then posts the access card as before. Sessions and list entries carry `awaitingConnectionSince`.

- 0b36a4b: The workspace filesystem layout and the agent's sandbox manifest now come from one builder and one placement rule. `buildManifest` takes the turn's placement (`activeSandboxBackend`, `sandboxWorkspaceRoot`) and owns the Connected Machine root and resource rules; the layout is that manifest without files. The SDK renders nothing from the manifest into the system prompt (`manifestInstructions: false` replaces the `instructionManifest` projection and `filesystemInstructions`), so a resumed sandbox that still holds an earlier turn's file mount at a custom path no longer adds a remote mount policy section to the cached system prompt. Rendered text for every other case is unchanged.
- Updated dependencies [f2c07c2]
- Updated dependencies [f2c07c2]
- Updated dependencies [8ace4d4]
- Updated dependencies [27832fd]
- Updated dependencies [23e52db]
- Updated dependencies [27832fd]
- Updated dependencies [27832fd]
- Updated dependencies [bede91b]
- Updated dependencies [59235cb]
- Updated dependencies [b1abd39]
- Updated dependencies [9cfc4b7]
- Updated dependencies [837e58f]
- Updated dependencies [26b0190]
- Updated dependencies [e765d11]
- Updated dependencies [7b6eb1d]
- Updated dependencies [b419673]
- Updated dependencies [4e1a07f]
- Updated dependencies [23e52db]
- Updated dependencies [86bef5d]
- Updated dependencies [53320fa]
- Updated dependencies [55539f1]
- Updated dependencies [66fc51d]
- Updated dependencies [db606a9]
- Updated dependencies [f2c07c2]
- Updated dependencies [27832fd]
- Updated dependencies [f2c07c2]
- Updated dependencies [53320fa]
- Updated dependencies [f2c07c2]
- Updated dependencies [b1abd39]
- Updated dependencies [837e58f]
- Updated dependencies [188cef1]
- Updated dependencies [267e190]
- Updated dependencies [837e58f]
- Updated dependencies [b7b28cf]
- Updated dependencies [92fb3ca]
- Updated dependencies [0b36a4b]
- Updated dependencies [684587a]
  - @opengeni/contracts@6.36.0
  - @opengeni/core@6.36.0
  - @opengeni/sdk@6.36.0
  - @opengeni/config@6.36.0
  - @opengeni/runtime@6.36.0
  - @opengeni/db@6.36.0
  - @opengeni/subscriptions@6.36.0
  - @opengeni/observability@6.36.0
  - @opengeni/capabilities@6.36.0
  - @opengeni/codemode@6.36.0
  - @opengeni/codex@6.36.0
  - @opengeni/decisions@6.36.0
  - @opengeni/documents@6.36.0
  - @opengeni/events@6.36.0
  - @opengeni/github@6.36.0
  - @opengeni/interaction@6.36.0
  - @opengeni/storage@6.36.0
  - @opengeni/tool-gateway@6.36.0
  - @opengeni/vaults@6.36.0
  - @opengeni/vaults-bitwarden@6.36.0
  - @opengeni/vaults-keeper@6.36.0
  - @opengeni/vaults-onepassword@6.36.0
  - @opengeni/vaults-protonpass@6.36.0
  - @opengeni/jev@6.36.0
  - @opengeni/agent-proto@6.36.0
  - @opengeni/network@6.36.0
  - @opengeni/xai-subscription@6.36.0

## 6.35.0

### Patch Changes

- Updated dependencies [5fe41ba]
- Updated dependencies [7eda7f0]
- Updated dependencies [7eda7f0]
- Updated dependencies [7eda7f0]
- Updated dependencies [7eda7f0]
- Updated dependencies [fa938cd]
- Updated dependencies [74f4771]
- Updated dependencies [e7eb28c]
- Updated dependencies [5c3c4e6]
- Updated dependencies [8bf1ec2]
- Updated dependencies [c36504f]
- Updated dependencies [227502b]
  - @opengeni/contracts@6.35.0
  - @opengeni/sdk@6.35.0
  - @opengeni/core@6.35.0
  - @opengeni/db@6.35.0
  - @opengeni/runtime@6.35.0
  - @opengeni/codemode@6.35.0
  - @opengeni/xai-subscription@6.35.0
  - @opengeni/capabilities@6.35.0
  - @opengeni/codex@6.35.0
  - @opengeni/config@6.35.0
  - @opengeni/decisions@6.35.0
  - @opengeni/documents@6.35.0
  - @opengeni/events@6.35.0
  - @opengeni/github@6.35.0
  - @opengeni/interaction@6.35.0
  - @opengeni/observability@6.35.0
  - @opengeni/storage@6.35.0
  - @opengeni/tool-gateway@6.35.0
  - @opengeni/vaults@6.35.0
  - @opengeni/vaults-bitwarden@6.35.0
  - @opengeni/vaults-keeper@6.35.0
  - @opengeni/vaults-onepassword@6.35.0
  - @opengeni/vaults-protonpass@6.35.0
  - @opengeni/jev@6.35.0
  - @opengeni/agent-proto@6.35.0
  - @opengeni/network@6.35.0
  - @opengeni/subscriptions@6.35.0

## 6.34.0

### Patch Changes

- 71c05a3: While the card verification gate is on, a new Free or plan-less organization's agent can use a sandbox for 10 minutes (`cardTrialBoxSeconds`, one box at a time) before an owner must add a card. Terminals, desktops, viewers and background processes still need the card, and the reaper drains leftover boxes once the trial is used.
- 8f1d49b: Keep unchanged operational notices from accumulating when a turn resumes after compaction, and stop duplicate notices from displacing conversation history at the next checkpoint.
- Updated dependencies [393f876]
- Updated dependencies [71c05a3]
- Updated dependencies [9a84b63]
- Updated dependencies [17ae971]
- Updated dependencies [e292b4a]
- Updated dependencies [8f1d49b]
  - @opengeni/db@6.34.0
  - @opengeni/config@6.34.0
  - @opengeni/contracts@6.34.0
  - @opengeni/sdk@6.34.0
  - @opengeni/core@6.34.0
  - @opengeni/runtime@6.34.0
  - @opengeni/documents@6.34.0
  - @opengeni/events@6.34.0
  - @opengeni/github@6.34.0
  - @opengeni/storage@6.34.0
  - @opengeni/capabilities@6.34.0
  - @opengeni/codemode@6.34.0
  - @opengeni/codex@6.34.0
  - @opengeni/decisions@6.34.0
  - @opengeni/interaction@6.34.0
  - @opengeni/observability@6.34.0
  - @opengeni/tool-gateway@6.34.0
  - @opengeni/vaults@6.34.0
  - @opengeni/vaults-bitwarden@6.34.0
  - @opengeni/vaults-keeper@6.34.0
  - @opengeni/vaults-onepassword@6.34.0
  - @opengeni/vaults-protonpass@6.34.0
  - @opengeni/jev@6.34.0
  - @opengeni/agent-proto@6.34.0
  - @opengeni/network@6.34.0
  - @opengeni/subscriptions@6.34.0
  - @opengeni/xai-subscription@6.34.0

## 6.33.0

### Minor Changes

- a204fd7: Tool results no longer lose data. One result now shows the model up to 25,000 tokens (100,000 bytes) of text by default, up from 10,000 tokens (about 48 KB), the same as Claude Code's default MCP output limit. A larger result is stored whole as a workspace File and the model sees its start (shell output: its head and tail), the total size and the exact `tool_result_read {"resultId","offset"}` call that reads the rest from durable storage, with or without a sandbox. This replaces both the head/tail cut that dropped the middle of results between about 48 KB and 1 MiB and the separate over-1 MiB spill. `tool_result_read` is never in a first-request tool list: the model loads it by exact name through tool search, so no session's tool list changes. Only newly produced results change; history already sent replays byte for byte.

### Patch Changes

- 176ccd5: `buildOpenGeniAgent` now mounts attached files for its `activeSandboxBackend` instead of the deployment's default sandbox backend, matching where their downloads go. Before, a caller passing an active backend that differs from the default could get a mount its box cannot use (for example an error with a Modal default and Azure Blob storage). Tests now start a turn with an attachment on every sandbox backend with every object storage backend.
- eb58354: A turn with an attached file no longer fails before it starts when file storage can't be mounted into the sandbox (Azure Blob on Modal, or AWS S3 or GCS). The workspace layout the agent reads was built with a mount entry for each file, which needs the pre-signed download the file is actually delivered by. The layout lists no files, so it now leaves them out, and the file arrives by its pre-signed download as before.
- 316a815: Moving a configured agent's session between a managed sandbox and a Connected Machine no longer rewrites its system prompt. The prompt describes the deployment's own kind of compute; a session on a Connected Machine of a managed-sandbox deployment gets the Connected Machine guidance in its workspace filesystem layout item, which is appended only when the layout changes.
- Updated dependencies [176ccd5]
- Updated dependencies [03d58fd]
- Updated dependencies [3091618]
- Updated dependencies [0d394ec]
- Updated dependencies [eb58354]
- Updated dependencies [a204fd7]
- Updated dependencies [617fa38]
- Updated dependencies [316a815]
- Updated dependencies [d6b29a4]
  - @opengeni/runtime@6.33.0
  - @opengeni/config@6.33.0
  - @opengeni/contracts@6.33.0
  - @opengeni/sdk@6.33.0
  - @opengeni/core@6.33.0
  - @opengeni/db@6.33.0
  - @opengeni/codex@6.33.0
  - @opengeni/tool-gateway@6.33.0
  - @opengeni/network@6.33.0
  - @opengeni/documents@6.33.0
  - @opengeni/github@6.33.0
  - @opengeni/storage@6.33.0
  - @opengeni/capabilities@6.33.0
  - @opengeni/codemode@6.33.0
  - @opengeni/decisions@6.33.0
  - @opengeni/events@6.33.0
  - @opengeni/interaction@6.33.0
  - @opengeni/observability@6.33.0
  - @opengeni/vaults@6.33.0
  - @opengeni/vaults-bitwarden@6.33.0
  - @opengeni/vaults-keeper@6.33.0
  - @opengeni/vaults-onepassword@6.33.0
  - @opengeni/vaults-protonpass@6.33.0
  - @opengeni/xai-subscription@6.33.0
  - @opengeni/jev@6.33.0
  - @opengeni/agent-proto@6.33.0
  - @opengeni/subscriptions@6.33.0

## 6.32.0

### Minor Changes

- afb7be7: Chats can run an organization (Console) agent. When Console agents are on for the organization, session create accepts `agent: "<key or id>"` or `agent: { ref, ... }`: the chat runs the agent's published version (a draft or `version` only in the organization's Console test workspace), its tool servers are attached as session MCP servers, and settings the request changes are recorded as `Session.orgAgent.overrides`; `agentOverrides: "reject"` refuses them with 422 `agent_override_rejected`. Inline `config` saves a version of a code-managed agent by config hash. Worker chats inherit the agent version, and its Instructions only when the version shares them. Turns resolve tool server logins from the credential provider, the end user's stored login (refreshed when it is about to expire) or the chat's own headers, never a shared key for per-user servers; a server without a login is attached as unavailable and the chat records `session.tool_server.unavailable`. A publish that moves running chats re-materializes each chat's tool servers on the new version and delivers its Instructions on the next turn. Chats that name no organization agent are unchanged.

### Patch Changes

- afb7be7: Console test chats are isolated from each other: they are created with `agentAccess: "session"` and Memory off, so one tester's agent can't read or message another tester's test chats; a test chat's own login headers run only for turns its tester's principal started; and `x-opengeni-service-initiator` refuses the server-reserved `console-test:` prefix (422).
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
- Updated dependencies [afb7be7]
- Updated dependencies [afb7be7]
- Updated dependencies [afb7be7]
- Updated dependencies [afb7be7]
- Updated dependencies [afb7be7]
- Updated dependencies [01663b4]
  - @opengeni/contracts@6.32.0
  - @opengeni/db@6.32.0
  - @opengeni/core@6.32.0
  - @opengeni/sdk@6.32.0
  - @opengeni/observability@6.32.0
  - @opengeni/capabilities@6.32.0
  - @opengeni/codemode@6.32.0
  - @opengeni/codex@6.32.0
  - @opengeni/config@6.32.0
  - @opengeni/decisions@6.32.0
  - @opengeni/documents@6.32.0
  - @opengeni/events@6.32.0
  - @opengeni/github@6.32.0
  - @opengeni/interaction@6.32.0
  - @opengeni/runtime@6.32.0
  - @opengeni/storage@6.32.0
  - @opengeni/tool-gateway@6.32.0
  - @opengeni/vaults@6.32.0
  - @opengeni/vaults-bitwarden@6.32.0
  - @opengeni/vaults-keeper@6.32.0
  - @opengeni/vaults-onepassword@6.32.0
  - @opengeni/vaults-protonpass@6.32.0
  - @opengeni/jev@6.32.0
  - @opengeni/agent-proto@6.32.0
  - @opengeni/network@6.32.0
  - @opengeni/subscriptions@6.32.0
  - @opengeni/xai-subscription@6.32.0

## 6.31.1

### Patch Changes

- Updated dependencies [23f4d6c]
  - @opengeni/db@6.31.1
  - @opengeni/core@6.31.1
  - @opengeni/documents@6.31.1
  - @opengeni/events@6.31.1
  - @opengeni/agent-proto@6.31.1
  - @opengeni/capabilities@6.31.1
  - @opengeni/codemode@6.31.1
  - @opengeni/codex@6.31.1
  - @opengeni/config@6.31.1
  - @opengeni/contracts@6.31.1
  - @opengeni/decisions@6.31.1
  - @opengeni/github@6.31.1
  - @opengeni/interaction@6.31.1
  - @opengeni/jev@6.31.1
  - @opengeni/network@6.31.1
  - @opengeni/observability@6.31.1
  - @opengeni/runtime@6.31.1
  - @opengeni/sdk@6.31.1
  - @opengeni/storage@6.31.1
  - @opengeni/subscriptions@6.31.1
  - @opengeni/tool-gateway@6.31.1
  - @opengeni/vaults@6.31.1
  - @opengeni/vaults-bitwarden@6.31.1
  - @opengeni/vaults-keeper@6.31.1
  - @opengeni/vaults-onepassword@6.31.1
  - @opengeni/vaults-protonpass@6.31.1
  - @opengeni/xai-subscription@6.31.1

## 6.31.0

### Patch Changes

- e75ea20: A stopped Modal or Docker sandbox is now forgotten a day after every chat that works in it is archived, and its saved workspace (a Modal snapshot or tar archive) is deleted. 1502 grants the runtime the inventory 1404 added.
- 9ecc26c: Agents with workspace connectors but without workspace admin can now show Connect cards (`capability_authorization_request`), for example to connect the person's own computer. Catalog search and custom MCP setup stay admin-only. Tool descriptions, notices and tool results name a setup tool only when the agent has it.
- 047b487: A configured agent now always gets `goal_resume` and the goals sentence that names it. Before, both appeared only once the session had a goal, so a session's first goal changed the tool list and system prompt under every earlier request and the next turn re-read the whole history uncached.
- a67e0b8: Fetch the speaker embedding model from a commit-pinned source so image builds keep the same model bytes after upstream replaced its release asset.
- 890c910: Moving a session to another machine no longer rewrites the system prompt. The workspace root and filesystem layout reach the model as a `<opengeni_workspace_filesystem>` history item written before the turn that first sees a new layout, and `sandbox_swap` returns the new `workspaceRoot`, so the provider's prompt cache survives a swap.
- 1f5ea5b: Prompt-cache diagnostics now fingerprint every provider transport, including the streamed request bodies of OpenAI, Azure OpenAI, Codex and xAI calls, which were never fingerprinted before. Two new warm-miss classes separate causes that `system_changed` and `unexplained` used to hide: `release_changed` (the tools or system prompt changed between two deployments) and `unobserved` (a call has no request fingerprint). The chart adds three alerts on the per-call classification: `OpenGeniPromptCachePrefixChanged`, `OpenGeniPromptCacheHistoryRewriteLossHigh` and `OpenGeniPromptCacheDiagnosticsBlind`.
- Updated dependencies [e75ea20]
- Updated dependencies [c2fe398]
- Updated dependencies [a0fb1c6]
- Updated dependencies [5fb457f]
- Updated dependencies [d07d727]
- Updated dependencies [9ecc26c]
- Updated dependencies [047b487]
- Updated dependencies [cafa73f]
- Updated dependencies [890c910]
- Updated dependencies [1f5ea5b]
- Updated dependencies [ea21b19]
- Updated dependencies [993bd7b]
- Updated dependencies [443b97b]
- Updated dependencies [4fdd778]
- Updated dependencies [46d677b]
- Updated dependencies [0531626]
- Updated dependencies [9ca567a]
- Updated dependencies [8e1f06d]
  - @opengeni/db@6.31.0
  - @opengeni/contracts@6.31.0
  - @opengeni/runtime@6.31.0
  - @opengeni/core@6.31.0
  - @opengeni/sdk@6.31.0
  - @opengeni/config@6.31.0
  - @opengeni/network@6.31.0
  - @opengeni/codex@6.31.0
  - @opengeni/documents@6.31.0
  - @opengeni/events@6.31.0
  - @opengeni/capabilities@6.31.0
  - @opengeni/codemode@6.31.0
  - @opengeni/decisions@6.31.0
  - @opengeni/github@6.31.0
  - @opengeni/interaction@6.31.0
  - @opengeni/observability@6.31.0
  - @opengeni/storage@6.31.0
  - @opengeni/tool-gateway@6.31.0
  - @opengeni/vaults@6.31.0
  - @opengeni/vaults-bitwarden@6.31.0
  - @opengeni/vaults-keeper@6.31.0
  - @opengeni/vaults-onepassword@6.31.0
  - @opengeni/vaults-protonpass@6.31.0
  - @opengeni/xai-subscription@6.31.0
  - @opengeni/jev@6.31.0
  - @opengeni/agent-proto@6.31.0
  - @opengeni/subscriptions@6.31.0

## 6.30.1

### Patch Changes

- e9692c2: Show "Add a card" when a box is refused inside a tool call and on the empty-credits notice for new Free organizations. Box refusals raised inside a tool call (card required, daily budget, fleet cap) now keep their failure code.
- Updated dependencies [24939b2]
- Updated dependencies [c3d6b66]
- Updated dependencies [9cd3256]
  - @opengeni/db@6.30.1
  - @opengeni/core@6.30.1
  - @opengeni/documents@6.30.1
  - @opengeni/events@6.30.1
  - @opengeni/agent-proto@6.30.1
  - @opengeni/capabilities@6.30.1
  - @opengeni/codemode@6.30.1
  - @opengeni/codex@6.30.1
  - @opengeni/config@6.30.1
  - @opengeni/contracts@6.30.1
  - @opengeni/decisions@6.30.1
  - @opengeni/github@6.30.1
  - @opengeni/interaction@6.30.1
  - @opengeni/jev@6.30.1
  - @opengeni/network@6.30.1
  - @opengeni/observability@6.30.1
  - @opengeni/runtime@6.30.1
  - @opengeni/sdk@6.30.1
  - @opengeni/storage@6.30.1
  - @opengeni/subscriptions@6.30.1
  - @opengeni/tool-gateway@6.30.1
  - @opengeni/vaults@6.30.1
  - @opengeni/vaults-bitwarden@6.30.1
  - @opengeni/vaults-keeper@6.30.1
  - @opengeni/vaults-onepassword@6.30.1
  - @opengeni/vaults-protonpass@6.30.1
  - @opengeni/xai-subscription@6.30.1

## 6.30.0

### Patch Changes

- Updated dependencies [133db2c]
- Updated dependencies [df0c5ac]
  - @opengeni/db@6.30.0
  - @opengeni/contracts@6.30.0
  - @opengeni/sdk@6.30.0
  - @opengeni/core@6.30.0
  - @opengeni/documents@6.30.0
  - @opengeni/events@6.30.0
  - @opengeni/capabilities@6.30.0
  - @opengeni/codemode@6.30.0
  - @opengeni/codex@6.30.0
  - @opengeni/config@6.30.0
  - @opengeni/decisions@6.30.0
  - @opengeni/github@6.30.0
  - @opengeni/interaction@6.30.0
  - @opengeni/observability@6.30.0
  - @opengeni/runtime@6.30.0
  - @opengeni/storage@6.30.0
  - @opengeni/tool-gateway@6.30.0
  - @opengeni/vaults@6.30.0
  - @opengeni/vaults-bitwarden@6.30.0
  - @opengeni/vaults-keeper@6.30.0
  - @opengeni/vaults-onepassword@6.30.0
  - @opengeni/vaults-protonpass@6.30.0
  - @opengeni/jev@6.30.0
  - @opengeni/agent-proto@6.30.0
  - @opengeni/network@6.30.0
  - @opengeni/subscriptions@6.30.0
  - @opengeni/xai-subscription@6.30.0

## 6.29.2

### Patch Changes

- 2c58048: Per-tool approvals work for connectors served through Nango, the same as for native ones.

  - A connector's approvals page resolves the connector exactly as a session does, including the integration backend switch. A Gmail, Calendar or Drive account connected through Nango is the account its approvals are managed for, with the same tools and defaults (Drive: the tools its bridge serves), instead of the page asking to connect an account. Choices are stored for that account and apply to its calls.
  - Choices belong to the provider account, not the backend. When the same person connects the same account under the other backend, its connection starts with the choices already made, and every later change is mirrored to both. Switching a connector between native and Nango no longer resets "Ask first" or "Always allow".
  - Drive through Nango lists the tools its REST bridge serves.
  - A Personal workspace carries a connector its owner connected through Nango in another workspace, as it does for a native account.
  - Site tools and the workspace tool gateway read a personal account's choices from the workspace it was connected from, as an agent turn does, so a choice applies wherever the account is used.
  - Gmail approvals through Nango get the same review titles as native Gmail.

- becc8b1: A turn no longer wedges when a model response with no tool calls (for example one a Steer cut short) arrives while the worker is still busy recording the request's start. The worker kept the response's streamed items only while it waited for tool calls, so when it read the response afterwards it never learned the items were complete. The response then never settled, and the next model step (which hands the turn over to the Steer) waited on it until the attempt was cancelled. The items now wait for the response that owns them.
- Updated dependencies [2c58048]
  - @opengeni/core@6.29.2
  - @opengeni/db@6.29.2
  - @opengeni/runtime@6.29.2
  - @opengeni/documents@6.29.2
  - @opengeni/events@6.29.2
  - @opengeni/agent-proto@6.29.2
  - @opengeni/capabilities@6.29.2
  - @opengeni/codemode@6.29.2
  - @opengeni/codex@6.29.2
  - @opengeni/config@6.29.2
  - @opengeni/contracts@6.29.2
  - @opengeni/decisions@6.29.2
  - @opengeni/github@6.29.2
  - @opengeni/interaction@6.29.2
  - @opengeni/jev@6.29.2
  - @opengeni/network@6.29.2
  - @opengeni/observability@6.29.2
  - @opengeni/sdk@6.29.2
  - @opengeni/storage@6.29.2
  - @opengeni/subscriptions@6.29.2
  - @opengeni/tool-gateway@6.29.2
  - @opengeni/vaults@6.29.2
  - @opengeni/vaults-bitwarden@6.29.2
  - @opengeni/vaults-keeper@6.29.2
  - @opengeni/vaults-onepassword@6.29.2
  - @opengeni/vaults-protonpass@6.29.2
  - @opengeni/xai-subscription@6.29.2

## 6.29.1

### Patch Changes

- Updated dependencies [5b05b73]
- Updated dependencies [b23ec3f]
- Updated dependencies [a641523]
- Updated dependencies [4884618]
- Updated dependencies [825e714]
  - @opengeni/contracts@6.29.1
  - @opengeni/sdk@6.29.1
  - @opengeni/core@6.29.1
  - @opengeni/db@6.29.1
  - @opengeni/config@6.29.1
  - @opengeni/capabilities@6.29.1
  - @opengeni/codemode@6.29.1
  - @opengeni/codex@6.29.1
  - @opengeni/decisions@6.29.1
  - @opengeni/documents@6.29.1
  - @opengeni/events@6.29.1
  - @opengeni/github@6.29.1
  - @opengeni/interaction@6.29.1
  - @opengeni/observability@6.29.1
  - @opengeni/runtime@6.29.1
  - @opengeni/storage@6.29.1
  - @opengeni/tool-gateway@6.29.1
  - @opengeni/vaults@6.29.1
  - @opengeni/vaults-bitwarden@6.29.1
  - @opengeni/vaults-keeper@6.29.1
  - @opengeni/vaults-onepassword@6.29.1
  - @opengeni/vaults-protonpass@6.29.1
  - @opengeni/jev@6.29.1
  - @opengeni/agent-proto@6.29.1
  - @opengeni/network@6.29.1
  - @opengeni/subscriptions@6.29.1
  - @opengeni/xai-subscription@6.29.1

## 6.29.0

### Patch Changes

- 133d6b9: Decoding a sandbox image that an image-generation request references now copies its bytes with `new Uint8Array(buffer)` instead of `Uint8Array.from(buffer)`. Bun runs the latter element by element when the source is a Node Buffer, which used about 16 times the image size in transient memory. The image bytes are unchanged.
- b34167e: Every Modal box now starts with its CPU and memory ceilings. A cold start without a durable admission callback (the desktop viewer, Channel A, rematerialization and rig verification) used the pinned Agents adapter's create, which sent only the reservation (0.125 cores, 128 MiB), no ceilings or egress allowlists, and skipped the create boundary that refuses a box without ceilings. It now takes Opengeni's bounded create, so these boxes get the tier's ceilings (2 cores / 4096 MiB unpaid, 16 cores / 32768 MiB otherwise) and fail closed when they are missing.

  A box of an organization that review holds or denies is now stopped in the next reaper sweep. The closed-organization drain runs in every sweep's inventory instead of only in the maintenance pass after it, skips the reconnect grace, and also closes an unpaid organization whose self-serve owner or a viewer runs a held or denied one. Before, a denial took a maintenance pass, the 60 second grace and another sweep before the box was stopped.

- c64d1e4: Follow-ups to one Nango connection per account.

  - **Missing connections:** the Nango sweep now asks an active row to reconnect (`nango_connection_missing`) when Nango confirms its connection is gone (a 404 for that connection), for example after an older release deleted a shared connection during a rollout or rollback. A row whose account has another healthy connection that covers its scopes is moved onto that one instead. People whose only connection is gone are found through a new deployment-wide listing (migration 1487) once a later migration grants it; until then only people with a connection Nango lists for this deployment are visited. Too many missing connections at once (as with a wrong Nango environment), or a pass that could not plan everyone, marks none; the worker reports the former as `missingBreakerTripped`. When nothing listed carries this deployment's tag, the deployment-wide listing is not used.
  - **Legacy duplicates keep running turns:** a legacy duplicate row moved onto the shared connection without its account key keeps its `authority_generation`, so turns already running on it keep working.
  - **Scopes count as a grant only when confirmed:** a row's scopes count as a grant for sharing only when it carries `nangoScopesConfirmed` naming its own Nango connection (Nango reported them for that connection). Rows without reported scopes still carry the older `nangoScopesUnconfirmed` for the previous release during a rollout or rollback. Rows saved before the marker no longer move another organization's row onto their connection on their stored scopes; for such connections the scopes Nango reports count instead, so older duplicates still merge.
  - **Deletes after commit:** the sweep deletes connections Nango can no longer refresh only after the rows' writes commit, under the person lock in a transaction that writes no connection rows.
  - **Deployment tag mismatch:** a worker whose deployment tag matches none of the listed connections logs once that its tag is possibly mismatched.
  - **Reconnect attempts:** reconnecting a Nango-backed account through `POST /v1/workspaces/:workspaceId/connect/attempts` with `reconnectAccountId` no longer answers 404 while the integration is served through Nango; the attempt starts Nango Connect. A reconnect must name the person's own account of that same integration.

- 60f6dea: Plan-less organizations on a deployment without subscription plans are no longer bounded like Free, and turns parked at an organization's running-box limit no longer count as sandbox recoveries.

  - **`none` without subscription plans:** with `OPENGENI_SUBSCRIPTION_PLANS_ENABLED` off, no organization ever gets a plan row, so `none` is every organization's ordinary tier. It is no longer unpaid: the default plan limits leave it unbounded (`DEFAULT_SANDBOX_PLAN_LIMITS_WITHOUT_SUBSCRIPTION_PLANS`), and none of the free compute bounds, unpaid fleet limits or unpaid Modal ceilings apply to it. With subscription plans on, `none` is still a self-serve organization waiting for Free enrollment and stays bounded like Free. Promotion decisions (`restricted`, linked restriction, suspension) apply either way. Operators can still bound `none` in `OPENGENI_SANDBOX_PLAN_LIMITS_JSON`. New `sandboxPlanTierUnpaid`; `parseSandboxPlanLimitsJson` takes `{ subscriptionPlansEnabled }`, `settingsForSandboxPlanTier` reads `subscriptionPlansEnabled` from its settings, and `acquireLease` accepts `subscriptionPlansEnabled` (omitted means on).
  - **Recovery cause `organization_limit`:** a turn parked because its organization already runs as many boxes as its plan allows counts in `opengeni_turn_recoveries_total` as `cause="organization_limit"` instead of `sandbox`, and `OpenGeniTurnRecoveryRatioHigh` excludes it like `route_change`.

- 41414cf: Rig verification now takes a sandbox only within the organization's plan and fleet compute limits: an organization whose tier allows no running box (held or denied) is refused before a verification sandbox starts, and the verification records a failed outcome instead of retrying. Creating a sandbox environment, change or version is refused with 403 for a suspended organization. `acquireLease` now requires `sandboxPlanLimits`; a caller that must bypass the limits passes the named opt-out `"unbounded_test_fixture"`.
- Updated dependencies [7b590d3]
- Updated dependencies [59e5248]
- Updated dependencies [c5a628c]
- Updated dependencies [30bd11c]
- Updated dependencies [6581a0f]
- Updated dependencies [b34167e]
- Updated dependencies [c64d1e4]
- Updated dependencies [088561b]
- Updated dependencies [60f6dea]
- Updated dependencies [bdecc33]
- Updated dependencies [41414cf]
- Updated dependencies [7b590d3]
- Updated dependencies [7b590d3]
- Updated dependencies [ea75565]
  - @opengeni/db@6.29.0
  - @opengeni/config@6.29.0
  - @opengeni/runtime@6.29.0
  - @opengeni/codex@6.29.0
  - @opengeni/capabilities@6.29.0
  - @opengeni/core@6.29.0
  - @opengeni/xai-subscription@6.29.0
  - @opengeni/documents@6.29.0
  - @opengeni/events@6.29.0
  - @opengeni/github@6.29.0
  - @opengeni/storage@6.29.0
  - @opengeni/sdk@6.29.0
  - @opengeni/agent-proto@6.29.0
  - @opengeni/codemode@6.29.0
  - @opengeni/contracts@6.29.0
  - @opengeni/decisions@6.29.0
  - @opengeni/interaction@6.29.0
  - @opengeni/jev@6.29.0
  - @opengeni/network@6.29.0
  - @opengeni/observability@6.29.0
  - @opengeni/subscriptions@6.29.0
  - @opengeni/tool-gateway@6.29.0
  - @opengeni/vaults@6.29.0
  - @opengeni/vaults-bitwarden@6.29.0
  - @opengeni/vaults-keeper@6.29.0
  - @opengeni/vaults-onepassword@6.29.0
  - @opengeni/vaults-protonpass@6.29.0

## 6.28.0

### Minor Changes

- 4ef5ef6: Operators can now see turns parked waiting for subscription capacity. A turn that finds no account with capacity (a usage limit or no eligible account) parks as its chat's active turn, so `opengeni_turns_queued_by_hold{hold="waiting_capacity"}`, which counts only prompts queued behind it, read 0 while turns waited for hours. The control worker now publishes `opengeni_turns_waiting_capacity{provider}`, the turns parked right now that run as soon as capacity returns, by the provider they wait on (`codex`, `claude`, `xai`; 0 when none), and `opengeni_turns_waiting_capacity_oldest_age_seconds{provider}`, the seconds since the oldest of them parked. A wait in a paused or stopped chat (its own Pause or Stop, an ancestor's or the workspace's) or one the capacity reconcile would supersede is not counted. The worker logs `Turn started waiting for subscription capacity` when a turn parks and `Turn stopped waiting for subscription capacity` (with `outcome`, `reason` and `waitedSeconds`) when capacity returns or the wait is superseded.

  Migration 1485 extends the already granted `opengeni_private.summarize_queued_turns_by_hold()` with these rows (an earlier worker ignores them), so a normal deploy publishes the gauges with no further migration. The summary now reads inside the session inventory window, and `subscription_capacity_waiters` and `workspace_inference_controls` gain the owner-only inventory read policy sessions and turns already have: under a database owner that does not bypass row security, the queued-turn split also counts queued turns and workspace pauses it used to miss. `@opengeni/db` exports `summarizeTurnHolds`, `summarizeCapacityWaitingTurns` and `CAPACITY_WAITING_TURN_PROVIDERS`, and a resumed or superseded capacity reconcile reports when the turn parked.

### Patch Changes

- 515bc72: Connector tools have readable names: `<connector>_<account tag>__<tool>` (a configured server's readable id instead of the connector), decided by the tool's identity alone, instead of a name with a different hash per tool. Every tool of one server shares a guessable prefix, and a name never comes to mean another account's or connector's tool. Codemode paths use the same namespace. `tool_search` names, `ogtool show` and Codemode accept a tool's published `server.tool` or its own name, while a call needs a name carrying its server; a query naming several tools loads all of them whatever its limit, and a miss suggests the closest tools. `ogtool show` and the native client's `codemode show` accept several names. A Skill can list the tools it uses in a `tools:` frontmatter key, and reading it loads them. A call to a tool's former name runs nothing and returns its current name; approvals stay keyed by the tool's identity.
- e09a38b: Unpaid sandboxes are now bounded across the whole fleet, not only per organization and person, so many new accounts cannot add up to a large fleet. All unpaid organizations together share a running-box cap (default 40) and a daily box-time budget (default 300 box-hours per UTC day); an unpaid organization in its first 24 hours runs one box and gets 6 box-hours; and when more than 50 boxes of every plan are warm, unpaid boxes are capped at 15 until the warm count stays below 40 for 15 minutes. A refused start says the shared free capacity is busy (`sandbox_capacity_unpaid_busy`); an agent turn fails with that message instead of retrying, and a turn already on a running box keeps working. Unpaid admissions fail closed when the fleet cannot be read. Paid, Enterprise, host-provisioned and credit-buying organizations are never counted or limited.

  Values are runtime settings in `OPENGENI_SANDBOX_FLEET_LIMITS_JSON`, separate from the plan limits; unknown fields are ignored, so it can be set during a rolling deploy. The reaper records the fleet's state as metrics, with a page while the daily budget is spent. The running caps (including the pressure cap) and the daily budget read a new database function (migration 1486) that a later release grants; until then the young-organization limits apply, and pressure only with a cap of 0.

- Updated dependencies [d5cadac]
- Updated dependencies [515bc72]
- Updated dependencies [4ef5ef6]
- Updated dependencies [e09a38b]
  - @opengeni/contracts@6.28.0
  - @opengeni/runtime@6.28.0
  - @opengeni/codemode@6.28.0
  - @opengeni/tool-gateway@6.28.0
  - @opengeni/db@6.28.0
  - @opengeni/config@6.28.0
  - @opengeni/capabilities@6.28.0
  - @opengeni/codex@6.28.0
  - @opengeni/core@6.28.0
  - @opengeni/decisions@6.28.0
  - @opengeni/documents@6.28.0
  - @opengeni/events@6.28.0
  - @opengeni/github@6.28.0
  - @opengeni/interaction@6.28.0
  - @opengeni/observability@6.28.0
  - @opengeni/sdk@6.28.0
  - @opengeni/storage@6.28.0
  - @opengeni/vaults@6.28.0
  - @opengeni/vaults-bitwarden@6.28.0
  - @opengeni/vaults-keeper@6.28.0
  - @opengeni/vaults-onepassword@6.28.0
  - @opengeni/vaults-protonpass@6.28.0
  - @opengeni/jev@6.28.0
  - @opengeni/agent-proto@6.28.0
  - @opengeni/network@6.28.0
  - @opengeni/subscriptions@6.28.0
  - @opengeni/xai-subscription@6.28.0

## 6.27.1

### Patch Changes

- Updated dependencies [afcb2d6]
- Updated dependencies [02804ec]
  - @opengeni/db@6.27.1
  - @opengeni/contracts@6.27.1
  - @opengeni/core@6.27.1
  - @opengeni/documents@6.27.1
  - @opengeni/events@6.27.1
  - @opengeni/capabilities@6.27.1
  - @opengeni/codemode@6.27.1
  - @opengeni/codex@6.27.1
  - @opengeni/config@6.27.1
  - @opengeni/decisions@6.27.1
  - @opengeni/github@6.27.1
  - @opengeni/interaction@6.27.1
  - @opengeni/observability@6.27.1
  - @opengeni/runtime@6.27.1
  - @opengeni/sdk@6.27.1
  - @opengeni/storage@6.27.1
  - @opengeni/tool-gateway@6.27.1
  - @opengeni/vaults@6.27.1
  - @opengeni/vaults-bitwarden@6.27.1
  - @opengeni/vaults-keeper@6.27.1
  - @opengeni/vaults-onepassword@6.27.1
  - @opengeni/vaults-protonpass@6.27.1
  - @opengeni/jev@6.27.1
  - @opengeni/agent-proto@6.27.1
  - @opengeni/network@6.27.1
  - @opengeni/subscriptions@6.27.1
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
- Updated dependencies [c3ca657]
- Updated dependencies [5d63995]
- Updated dependencies [5d63995]
- Updated dependencies [8f1f5e2]
- Updated dependencies [5d63995]
- Updated dependencies [d85f57f]
- Updated dependencies [5d63995]
- Updated dependencies [5d63995]
- Updated dependencies [d51e6e5]
  - @opengeni/runtime@6.27.0
  - @opengeni/capabilities@6.27.0
  - @opengeni/contracts@6.27.0
  - @opengeni/sdk@6.27.0
  - @opengeni/db@6.27.0
  - @opengeni/core@6.27.0
  - @opengeni/config@6.27.0
  - @opengeni/codemode@6.27.0
  - @opengeni/codex@6.27.0
  - @opengeni/decisions@6.27.0
  - @opengeni/documents@6.27.0
  - @opengeni/events@6.27.0
  - @opengeni/github@6.27.0
  - @opengeni/interaction@6.27.0
  - @opengeni/observability@6.27.0
  - @opengeni/storage@6.27.0
  - @opengeni/tool-gateway@6.27.0
  - @opengeni/vaults@6.27.0
  - @opengeni/vaults-bitwarden@6.27.0
  - @opengeni/vaults-keeper@6.27.0
  - @opengeni/vaults-onepassword@6.27.0
  - @opengeni/vaults-protonpass@6.27.0
  - @opengeni/jev@6.27.0
  - @opengeni/agent-proto@6.27.0
  - @opengeni/network@6.27.0
  - @opengeni/subscriptions@6.27.0
  - @opengeni/xai-subscription@6.27.0

## 6.26.0

### Patch Changes

- b6b3579: Less waiting between a model response and the next model request. A tool's result is now recorded as soon as its response's usage and tool calls are saved, instead of waiting for that response's billing writes and history checkpoint; the next model request still waits for both. The task usage receipt that the saved usage event already records is no longer written a second time, and the model-call slot is released before the response's history checkpoint, which the next request still makes durable before it is sent.

  Recovery of owed model usage no longer counts a response twice against a task's usage limit when its provider response id is stored encoded (one containing a lone surrogate or starting with the lossless codec's prefix), and such a response is no longer listed as owed again after its ledger is settled.

- c8efcb0: The per-turn connector availability notice now also names the chat's connectors that are connected for this turn, noting that their tools may appear only through tool search. Before, a turn with an unavailable connector named only that one, so an agent asked to use a connected service whose tools wait behind tool search could take a similarly named unavailable connector (Google Calendar beside a connected Outlook Calendar) for it and answer that the service wasn't available without searching. Connectors already reported unavailable, selections narrowed to no tools, and connectors whose every account needs reconnecting are not listed as connected. The line appears only on turns that already carry the notice.
- 8fae328: Connected tools that can do a task now win over a Connect card for an unconnected alternative. Tool search no longer shows an integration's Connect card by itself when the chat already has a connected account of the same kind (Outlook Mail beside an unconnected Gmail); the search result still names the integration, and the agent can show its card when the person asked for it. In the agent's integration catalog search, a service the person can already use in the chat comes before a same-category service they would still have to connect, unless the request names the unconnected service. The per-turn connector availability notice now says that a configured but unavailable connector is needed only when the person named it or no loaded tool can do the task.
- 47eb375: One verified account is now one connection, on every backend. Connections record a server-owned `account_identity_key` (the integration and the verified provider account), and the database allows one live connection per organization, owner and key, so a racing or legacy writer can no longer save a second connection to the same account; it fails as "already connected" instead. OAuth MCP logins, Nango connections and provider OAuth connections (personal GitHub and others) set it.

  Opengeni also no longer pays for two Nango connections for the same account. When a person connects the same verified account to the same Nango integration in several organizations, every organization's row now points at one shared Nango connection, and that connection is deleted in Nango only when the last row referencing it is gone. Reconnects, refused or failed connect attempts and disconnects release the replaced connection through the same reference check, and the worker now sweeps Nango every 15 minutes: for connections this release made (tagged with the deployment), it merges leftover duplicates, deletes abandoned and cascade-orphaned connections, and deletes connections whose refresh has failed for 24 hours. Older, untagged connections are left to `integrations:nango orphans`. Disconnecting a Nango-managed Google app still does not revoke the grant at Google, because Nango's OAuth client is shared across the person's connections.

  Email accounts are matched case-insensitively, and scopes Nango could not report never move another organization's connection onto a narrower one.

  Reconnecting the same verified account no longer breaks running turns: the connection keeps its authority generation when the new grant includes every scope it had, so tool calls in a turn accepted before the reconnect no longer fail with "Authentication required". A different account, fewer scopes, a revoke or a status change still end that authority.

  While a release rolls out, or after a rollback to an older release, pods of the older release still delete a replaced Nango connection directly; a connection shared by this release can then be revoked in another organization and must be reconnected there.

- Updated dependencies [6d7ea1e]
- Updated dependencies [b6b3579]
- Updated dependencies [8fae328]
- Updated dependencies [8fae328]
- Updated dependencies [c8efcb0]
- Updated dependencies [20e4937]
- Updated dependencies [47eb375]
- Updated dependencies [c8efcb0]
- Updated dependencies [33dd6da]
- Updated dependencies [5e3441a]
- Updated dependencies [c8efcb0]
- Updated dependencies [e1199c0]
  - @opengeni/contracts@6.26.0
  - @opengeni/db@6.26.0
  - @opengeni/sdk@6.26.0
  - @opengeni/core@6.26.0
  - @opengeni/runtime@6.26.0
  - @opengeni/tool-gateway@6.26.0
  - @opengeni/codemode@6.26.0
  - @opengeni/xai-subscription@6.26.0
  - @opengeni/capabilities@6.26.0
  - @opengeni/codex@6.26.0
  - @opengeni/config@6.26.0
  - @opengeni/decisions@6.26.0
  - @opengeni/documents@6.26.0
  - @opengeni/events@6.26.0
  - @opengeni/github@6.26.0
  - @opengeni/interaction@6.26.0
  - @opengeni/observability@6.26.0
  - @opengeni/storage@6.26.0
  - @opengeni/vaults@6.26.0
  - @opengeni/vaults-bitwarden@6.26.0
  - @opengeni/vaults-keeper@6.26.0
  - @opengeni/vaults-onepassword@6.26.0
  - @opengeni/vaults-protonpass@6.26.0
  - @opengeni/jev@6.26.0
  - @opengeni/agent-proto@6.26.0
  - @opengeni/network@6.26.0
  - @opengeni/subscriptions@6.26.0

## 6.25.0

### Patch Changes

- 43435d5: Connected-command output release sweeps no longer reread output that cannot be released yet. When a command's runner is offline, its output is due again after its age since exit (at least 30 seconds, at most 5 minutes) instead of being checked by every claim, and it is still released once the runner returns. A final output acknowledgement that the runner keeps answering as retained now backs off (30 seconds, doubling to 5 minutes) instead of retrying every reaper period. Foreground command completions no longer take the fenced command lookup or write anything; only runner processes with a matching background command (or one recorded before this release) do.
- 43435d5: Agent turns with long histories use less worker CPU per model request. The history prefix check compares canonical items instead of hashing the whole history, model context snapshots reuse unchanged content from the previous request, request copies avoid `structuredClone` for plain data, model provider and pricing settings are parsed once per value, and the row-level security scope statement is built once per shape. Outputs, stored snapshots and history rejections are unchanged.
- 43435d5: A tool call the model asks for is saved before its tool starts, so a worker that stops mid-step can always recover it: the call is closed as interrupted instead of being lost and run again. The response's usage is saved in the same write as its tool calls, before any of them runs; its billing runs alongside the tools, and the next model request still waits for it. If the worker stops, is replaced or its billing fails before billing finishes, recovery, the attempt's failure handling or the session's next idle point finishes it exactly once, at the price recorded with the usage. Recovery only looks at responses whose billing is still unfinished.
- bfd2970: Boxes kept warm only by open session pages are now also bounded after admission. A box a turn, process or readiness hold kept warm becomes viewer-only when that holder leaves, and a viewer-only hold had no end. The sandbox reaper now drains a warm box whose every holder is a viewer and whose sessions have no open work after 30 minutes without use (`OPENGENI_SANDBOX_VIEWER_IDLE_DRAIN_MS`, `0` disables): the server measures use from viewer attaches and turns, and the web client extends it by reporting on each attach and heartbeat how long ago the person last used the page (`lastInteractionAgeMs`), so an active person with an open tab keeps their box. Only a person's own signed-in session can report interaction; the API ignores it from API keys (including personal ones) and delegated or service callers, so their viewers are bounded by server-observed activity. For one more idle window after an idle drain, a re-attach without newer interaction or session activity is refused, so an unattended page cannot keep a box warm; the person's next interaction re-attaches and the box resumes from its saved workspace. The reaper also drains the least recently active viewer-only boxes over `OPENGENI_SANDBOX_MAX_VIEWER_ONLY_BOXES_PER_WORKSPACE` or the plan tier's `viewerOnlyBoxesPerOrganization`, taking only boxes nobody used for five minutes. Drains are logged with their reason and counted in `opengeni_sandbox_viewer_only_drains_total{reason}`.

  Organizations a host provisioned (the organization's own external source is set and is not a signup one; a workspace's external source never counts, since members can set it) resolve to a new `embedded` plan tier, unbounded by default and configurable in `OPENGENI_SANDBOX_PLAN_LIMITS_JSON`. `embedded` and `enterprise` organizations are also outside the per-workspace viewer-only limit and the reaper's drains; operators put other organizations that must not be bounded on `enterprise`. The `restricted` tier now applies only while promotion enforcement is on. A new `new` tier covers Free self-serve organizations in their first three days (`organizationsYoungerThanMs` in the tier; 1 viewer-only box per organization and per member, 3 running boxes), and tiers apply whatever credential the caller uses. Joining a box that a live process or Browser/ComputerSession keeps warm no longer counts as one more viewer-only box, and a 429 for a computer limit gets its own message in the web client instead of the viewer-limit one. Viewer attach refusals (429) now carry a machine-readable `details.viewerRefusal` (`viewer_idle`, `computer_limit`, `warm_allowance`), which the web client uses instead of the message.

- Updated dependencies [e126cb5]
- Updated dependencies [f99f940]
- Updated dependencies [43435d5]
- Updated dependencies [61abc98]
- Updated dependencies [81570f9]
- Updated dependencies [f99f940]
- Updated dependencies [bb55e5d]
- Updated dependencies [43435d5]
- Updated dependencies [7f09ad6]
- Updated dependencies [f99f940]
- Updated dependencies [f99f940]
- Updated dependencies [43435d5]
- Updated dependencies [bfd2970]
  - @opengeni/contracts@6.25.0
  - @opengeni/core@6.25.0
  - @opengeni/db@6.25.0
  - @opengeni/sdk@6.25.0
  - @opengeni/capabilities@6.25.0
  - @opengeni/config@6.25.0
  - @opengeni/runtime@6.25.0
  - @opengeni/codemode@6.25.0
  - @opengeni/codex@6.25.0
  - @opengeni/decisions@6.25.0
  - @opengeni/documents@6.25.0
  - @opengeni/events@6.25.0
  - @opengeni/github@6.25.0
  - @opengeni/interaction@6.25.0
  - @opengeni/observability@6.25.0
  - @opengeni/storage@6.25.0
  - @opengeni/tool-gateway@6.25.0
  - @opengeni/vaults@6.25.0
  - @opengeni/vaults-bitwarden@6.25.0
  - @opengeni/vaults-keeper@6.25.0
  - @opengeni/vaults-onepassword@6.25.0
  - @opengeni/vaults-protonpass@6.25.0
  - @opengeni/jev@6.25.0
  - @opengeni/agent-proto@6.25.0
  - @opengeni/network@6.25.0
  - @opengeni/subscriptions@6.25.0
  - @opengeni/xai-subscription@6.25.0

## 6.24.1

### Patch Changes

- Updated dependencies [f041392]
- Updated dependencies [e5ce845]
- Updated dependencies [5fd2c21]
- Updated dependencies [e4c5c29]
  - @opengeni/db@6.24.1
  - @opengeni/config@6.24.1
  - @opengeni/sdk@6.24.1
  - @opengeni/contracts@6.24.1
  - @opengeni/core@6.24.1
  - @opengeni/documents@6.24.1
  - @opengeni/events@6.24.1
  - @opengeni/github@6.24.1
  - @opengeni/runtime@6.24.1
  - @opengeni/storage@6.24.1
  - @opengeni/codemode@6.24.1
  - @opengeni/capabilities@6.24.1
  - @opengeni/codex@6.24.1
  - @opengeni/decisions@6.24.1
  - @opengeni/interaction@6.24.1
  - @opengeni/observability@6.24.1
  - @opengeni/tool-gateway@6.24.1
  - @opengeni/vaults@6.24.1
  - @opengeni/vaults-bitwarden@6.24.1
  - @opengeni/vaults-keeper@6.24.1
  - @opengeni/vaults-onepassword@6.24.1
  - @opengeni/vaults-protonpass@6.24.1
  - @opengeni/jev@6.24.1
  - @opengeni/agent-proto@6.24.1
  - @opengeni/network@6.24.1
  - @opengeni/subscriptions@6.24.1
  - @opengeni/xai-subscription@6.24.1

## 6.24.0

### Patch Changes

- e6c9e45: A Connected Machine background command no longer reads as running for minutes after it finished when its session switched to another machine and back, and its output keeps flowing to the session after such a switch. When a reader attached to a command that had produced a large backlog (thousands of output frames, for example a test run that finished while the session was elsewhere), the agent sent the whole backlog into its 1,024-frame output queue at once and dropped every frame past the queue's depth, including the exit frame. Nothing re-sent them until the reader's 30-second silence check, which recovered about one queue's worth per check, so collecting a 6,600-frame command took more than three minutes, and a large enough backlog could never be collected within one collector's claim. The agent now holds its next frame while the queue is full and sends it as soon as the queue drains, so nothing is dropped for want of room. Collectors store replayed output a batch per transaction instead of one transaction per frame, so a retry that replays frames an earlier collector already stored gets further each time. A look at a running command now follows its attachment until it holds everything the machine had retained when it attached, instead of stopping after a quarter of a second with the same prefix every time, and `command_read`/`command_wait` in a later attempt read a running command from the machine its ledger names (not the session's current machine). `readExisting` takes an `untilCaughtUp` option, `appendSessionCommandOutputs` stores several chunks of one command in one transaction, and `connectedCommandOutputLook` reads a session's running command from its ledger locator.
- 477f1db: Agent turns spend less time before each model request. The checks run before every model request (task usage limit, funding, workspace allowance and monthly limits) now read in parallel and still report the same refusal as before. Packaged Skills and interaction tool schemas are prepared once per process instead of on every turn.

  New latency metrics: `opengeni_model_response_to_next_dispatch_seconds` (the gap from one model response to the next request, by phase) and the parts of response metering (`response_usage_lease`, `_billing`, `_cache`, `_checkpoint` on `opengeni_model_step_phase_duration_seconds`). A small sample of agent turns also exports its database statement spans when OTLP tracing is configured.

  Prebuilt Sandbox Environment images on Modal are rebuilt again after a build stops for more than 20 minutes or fails with a retryable error, and the image snapshot has its own timeout (`OPENGENI_RIG_PROVIDER_IMAGE_SNAPSHOT_TIMEOUT_MS`, default 5 minutes) instead of the 60-second workspace snapshot timeout.

- Updated dependencies [8924854]
- Updated dependencies [0ad29b9]
- Updated dependencies [24104b1]
- Updated dependencies [8924854]
- Updated dependencies [e6c9e45]
- Updated dependencies [b9baad4]
- Updated dependencies [8924854]
- Updated dependencies [c0248a5]
- Updated dependencies [1b544b0]
- Updated dependencies [477f1db]
  - @opengeni/core@6.24.0
  - @opengeni/db@6.24.0
  - @opengeni/codex@6.24.0
  - @opengeni/runtime@6.24.0
  - @opengeni/capabilities@6.24.0
  - @opengeni/contracts@6.24.0
  - @opengeni/config@6.24.0
  - @opengeni/documents@6.24.0
  - @opengeni/events@6.24.0
  - @opengeni/sdk@6.24.0
  - @opengeni/codemode@6.24.0
  - @opengeni/decisions@6.24.0
  - @opengeni/github@6.24.0
  - @opengeni/interaction@6.24.0
  - @opengeni/observability@6.24.0
  - @opengeni/storage@6.24.0
  - @opengeni/tool-gateway@6.24.0
  - @opengeni/vaults@6.24.0
  - @opengeni/vaults-bitwarden@6.24.0
  - @opengeni/vaults-keeper@6.24.0
  - @opengeni/vaults-onepassword@6.24.0
  - @opengeni/vaults-protonpass@6.24.0
  - @opengeni/jev@6.24.0
  - @opengeni/agent-proto@6.24.0
  - @opengeni/network@6.24.0
  - @opengeni/subscriptions@6.24.0
  - @opengeni/xai-subscription@6.24.0

## 6.23.0

### Patch Changes

- cfde5ba: Retry of a failed turn that was resumed by an approval or a human-input answer now continues from the conversation, where the decided tool call and its result already are, instead of failing with "Open suffix resume has no interruption rows".
- 92a5650: A turn interrupted by a turn worker shutdown, such as a rolling deploy, now resumes on another worker within seconds instead of stalling for about five minutes. This fixes two separate causes.

  First, when the shutdown cancelled the turn while a Connected Machine command was still running (for example a generated-file download or a slow `exec_command`), finalization waited for the machine to prove the command had exited. A slow or silent machine could not do that before the worker's force stop. The worker then died without settling the activity, writing its quiescence receipt or releasing its subscription lease, and recovery waited for the two-minute heartbeat timeout. Now, when the turn ends because its worker is shutting down, each still-running machine command goes to the session's command ledger with a stop request (the custody already used for machines that stop answering), and finalization continues without waiting. Pause, Steer and normal completion still wait for exact exit proof.

  Second, a dead attempt's subscription turn lease was held until its five-minute TTL expired, so the next generation was refused with `subscription_lease_busy`. A newer generation of the same turn can now take over the lease once the holder's attempt has written its quiescence receipt, which proves it can no longer use the account. Renewal, current-lease checks and usage finalization still use the lease's own expiry.

- Updated dependencies [c0089e1]
- Updated dependencies [c0089e1]
- Updated dependencies [982cce9]
- Updated dependencies [9dd96b0]
- Updated dependencies [adc2409]
- Updated dependencies [f6a7c28]
- Updated dependencies [1d7e007]
- Updated dependencies [892b27b]
- Updated dependencies [5ba261b]
- Updated dependencies [cfde5ba]
- Updated dependencies [37c35ed]
- Updated dependencies [32a19a3]
- Updated dependencies [621f4d2]
- Updated dependencies [92a5650]
- Updated dependencies [f0cc559]
  - @opengeni/contracts@6.23.0
  - @opengeni/db@6.23.0
  - @opengeni/runtime@6.23.0
  - @opengeni/core@6.23.0
  - @opengeni/capabilities@6.23.0
  - @opengeni/vaults-protonpass@6.23.0
  - @opengeni/sdk@6.23.0
  - @opengeni/codemode@6.23.0
  - @opengeni/codex@6.23.0
  - @opengeni/config@6.23.0
  - @opengeni/decisions@6.23.0
  - @opengeni/documents@6.23.0
  - @opengeni/events@6.23.0
  - @opengeni/github@6.23.0
  - @opengeni/interaction@6.23.0
  - @opengeni/observability@6.23.0
  - @opengeni/storage@6.23.0
  - @opengeni/tool-gateway@6.23.0
  - @opengeni/vaults@6.23.0
  - @opengeni/vaults-bitwarden@6.23.0
  - @opengeni/vaults-keeper@6.23.0
  - @opengeni/vaults-onepassword@6.23.0
  - @opengeni/jev@6.23.0
  - @opengeni/agent-proto@6.23.0
  - @opengeni/network@6.23.0
  - @opengeni/subscriptions@6.23.0
  - @opengeni/xai-subscription@6.23.0

## 6.22.0

### Patch Changes

- 3bf1c71: A Connected Machine command's completion no longer reaches its session minutes late on a slow uplink. The agent sent the few-byte completion notice, its retries and its operation inventory through the same first-in-first-out connection as command output, so the notice waited behind every output frame already queued (or was dropped from a full queue) until the next reconnect. The agent now sends them on its control connection, repeating an unacknowledged completion with every heartbeat. Opengeni's collector also used to give up on a completed command's output after five seconds without it, attach again (queuing the same frames once more) and back off for up to five minutes; it now follows one attachment until the exit arrives or its claim budget ends. `replayConnectedCommandOutput` requires a deadline for terminal replays. Failed completion, inventory collection, probe, settlement and output release warnings now carry a closed `reason` code (`claim_deadline`, `exit_frontier_not_reached`, `exit_frontier_mismatch`, `output_transport_unavailable`, `control_<code>`, `database_<sqlstate>` or `unclassified`), exported by the new `connectedCommandFailureReason`, since telemetry does not export error text.
- 3604f11: Gemini 3 and later on Google's own OpenAI-compatible endpoints (AI Studio and Vertex) no longer fail on the first request after a tool call. Streamed Chat Completions tool calls now keep the fields the provider returned beyond the call itself, such as Gemini's `extra_content` thought signature, as non-streamed calls already did, so the follow-up request sends the signature back. Parallel tool calls streamed without an `index`, as Gemini on AI Studio sends them, now stay separate calls instead of being merged into one. The call records the provider that returned these fields: only that provider receives them again, and any other provider on Chat Completions or Responses gets the plain call. Provider error bodies wrapped in a JSON array, as Google sends them, are now read for the provider's bounded message and status code, so a failed turn shows the provider's reason instead of "400 status code (no body)". An exhausted-quota 429 sent this way now also stops the SDK's retries and fails the turn as provider quota, as object-shaped quota errors already did.
- 07ecbcc: Skills whose SKILL.md description is a multi-line YAML block install again: the installed Skill's summary folds line breaks into spaces, and any remaining invalid Skill metadata returns a 422 instead of a server error. Chat titles now work on chat-API routes that report unset usage counters as null, and a failed title logs a content-free reason (the failing stage, error name and provider status or code).
- Updated dependencies [1f25da5]
- Updated dependencies [3bf1c71]
- Updated dependencies [6597d38]
- Updated dependencies [d50092b]
- Updated dependencies [3604f11]
- Updated dependencies [c36183c]
- Updated dependencies [0d72a8b]
- Updated dependencies [07ecbcc]
- Updated dependencies [c105ed2]
  - @opengeni/db@6.22.0
  - @opengeni/runtime@6.22.0
  - @opengeni/contracts@6.22.0
  - @opengeni/sdk@6.22.0
  - @opengeni/observability@6.22.0
  - @opengeni/core@6.22.0
  - @opengeni/documents@6.22.0
  - @opengeni/events@6.22.0
  - @opengeni/capabilities@6.22.0
  - @opengeni/codemode@6.22.0
  - @opengeni/codex@6.22.0
  - @opengeni/config@6.22.0
  - @opengeni/decisions@6.22.0
  - @opengeni/github@6.22.0
  - @opengeni/interaction@6.22.0
  - @opengeni/storage@6.22.0
  - @opengeni/tool-gateway@6.22.0
  - @opengeni/vaults@6.22.0
  - @opengeni/vaults-bitwarden@6.22.0
  - @opengeni/vaults-keeper@6.22.0
  - @opengeni/vaults-onepassword@6.22.0
  - @opengeni/vaults-protonpass@6.22.0
  - @opengeni/jev@6.22.0
  - @opengeni/agent-proto@6.22.0
  - @opengeni/network@6.22.0
  - @opengeni/subscriptions@6.22.0
  - @opengeni/xai-subscription@6.22.0

## 6.21.0

### Patch Changes

- Updated dependencies [92396d0]
- Updated dependencies [7d0d52b]
- Updated dependencies [2349f2d]
- Updated dependencies [ef4c334]
- Updated dependencies [ce864c0]
- Updated dependencies [ff6dd8d]
- Updated dependencies [3a1bc06]
- Updated dependencies [6ac2cd4]
- Updated dependencies [6acbb24]
  - @opengeni/db@6.21.0
  - @opengeni/runtime@6.21.0
  - @opengeni/config@6.21.0
  - @opengeni/contracts@6.21.0
  - @opengeni/core@6.21.0
  - @opengeni/sdk@6.21.0
  - @opengeni/documents@6.21.0
  - @opengeni/events@6.21.0
  - @opengeni/github@6.21.0
  - @opengeni/storage@6.21.0
  - @opengeni/capabilities@6.21.0
  - @opengeni/codemode@6.21.0
  - @opengeni/codex@6.21.0
  - @opengeni/decisions@6.21.0
  - @opengeni/interaction@6.21.0
  - @opengeni/observability@6.21.0
  - @opengeni/tool-gateway@6.21.0
  - @opengeni/vaults@6.21.0
  - @opengeni/vaults-bitwarden@6.21.0
  - @opengeni/vaults-keeper@6.21.0
  - @opengeni/vaults-onepassword@6.21.0
  - @opengeni/vaults-protonpass@6.21.0
  - @opengeni/jev@6.21.0
  - @opengeni/agent-proto@6.21.0
  - @opengeni/network@6.21.0
  - @opengeni/subscriptions@6.21.0
  - @opengeni/xai-subscription@6.21.0

## 6.20.1

### Patch Changes

- @opengeni/agent-proto@6.20.1
- @opengeni/capabilities@6.20.1
- @opengeni/codemode@6.20.1
- @opengeni/codex@6.20.1
- @opengeni/config@6.20.1
- @opengeni/contracts@6.20.1
- @opengeni/core@6.20.1
- @opengeni/db@6.20.1
- @opengeni/decisions@6.20.1
- @opengeni/documents@6.20.1
- @opengeni/events@6.20.1
- @opengeni/github@6.20.1
- @opengeni/interaction@6.20.1
- @opengeni/jev@6.20.1
- @opengeni/network@6.20.1
- @opengeni/observability@6.20.1
- @opengeni/runtime@6.20.1
- @opengeni/sdk@6.20.1
- @opengeni/storage@6.20.1
- @opengeni/subscriptions@6.20.1
- @opengeni/tool-gateway@6.20.1
- @opengeni/vaults@6.20.1
- @opengeni/vaults-bitwarden@6.20.1
- @opengeni/vaults-keeper@6.20.1
- @opengeni/vaults-onepassword@6.20.1
- @opengeni/vaults-protonpass@6.20.1
- @opengeni/xai-subscription@6.20.1

## 6.20.0

### Minor Changes

- e37485b: An organization's Anthropic API connection can hold several API keys, for example one per Anthropic organization whose credits it uses. The connection's own key stays the first, so an organization with one key works exactly as before, and model ids stay `organization-anthropic/…`. Admins add, rename and remove keys under Models on the Anthropic API page; each new key is checked with Anthropic's free model listing first, stored encrypted and never shown again.

  Each chat keeps one key, so its prompt cache stays warm, and moves to another key only when Anthropic refuses its key for lack of credits. A refused key is marked **Out of credits** and left out until an admin chooses **Serve again**; when every key is out of credits, the request fails without being sent. Rate limits keep their usual handling. Claude subscription models never use these keys, and nothing buys credits or enables top-ups.

  New routes under `/v1/organizations/:organizationId/model-providers/anthropic/api-keys`; the SDK calls them with `listOrganizationAnthropicApiKeys`, `addOrganizationAnthropicApiKey`, `updateOrganizationAnthropicApiKey`, `removeOrganizationAnthropicApiKey` and `serveOrganizationAnthropicApiKeyAgain`.

### Patch Changes

- 08953be: A turn started by the platform after an answered turn (a delivered update such as a finished integration setup, or a reply reminder) no longer leaves Claude and similar models with nothing to answer on Responses and Chat routes, such as an organization AI gateway. Those routes moved the update out of the conversation, so the request ended on the model's own earlier reply: Claude read it as an unfinished message and returned an empty response, or continued the old reply. A request-local machine-origin user turn now goes before such a system message, as the native Claude route already did. It applies on every Responses and Chat route, including native OpenAI and Codex Responses; a session whose history already has such a message gets one prompt-cache miss after the update.

  A model response with no text and no tool call also no longer makes the turn sample again without end: the run ends at that step, the turn gets one reply reminder, and a second empty response ends it with the visible empty-reply notice. A reasoning-only response that stopped at the output-token limit is still continued, up to three in a row. A streamed Chat response that stopped at the output limit now carries `status: "incomplete"` in its provider data, as Claude responses do, so it reports a `length` finish. `RunAgentStreamOptions` takes an optional `onContentlessModelResponse` callback, and `isContentlessModelResponse`, `stoppedAtOutputLimit` and `ContentlessModelResponseHandover` are exported.

- cf65a72: Fix several failures seen in production:

  - An attached file whose name merely contains two dots (such as `notes..txt`) no longer fails the turn. Sandbox file names still refuse empty, `.`, `..`, path separators and NUL, and uploads name a bare `.` or `..` `file`.
  - A completed video from an Only-me chat is delivered to the chat. The reconciliation service read the result as a service actor that could not see the private chat, so the operation retried forever with "Completed video generation lost its retained artifact".
  - Checking a session's work while the session is being deleted reports it idle instead of failing the activity with `SessionControlInvariantError`.
  - A chat deleted while its title is generated ends the title operation quietly instead of warning "Independent session title failed".
  - A caller that disconnects from `POST /v1/workspaces/:workspaceId/tools/{resolve,invoke,target-approvals,manifest}` gets the client-gone 499 (empty body) instead of a 500, counted as `aborted` in `opengeni_tool_target_operations_total`.
  - A request that reads a session deleted while it runs no longer fails with a 500 "Session … does not exist in its workspace". A request that names that session (for example `GET /v1/workspaces/:workspaceId/machines?sessionId=…`) answers 404 "session not found"; any other request, such as a list whose page included it, answers 409 (retryable only for reads). The missing-session case of `SessionControlInvariantError` is now the `SessionMissingFromWorkspaceError` subclass.
  - The web app picks its root providers from the rendered route rather than the pending location, so navigating to Security settings or phone sign-in no longer shows "Opengeni app context is not ready".
  - Temporal "Activity failed" / "Workflow failed" logs add `failureMessageHash` (a hash of the explaining cause's message with identifiers, numbers and quoted values removed) and, for code-authored invariant errors, that template as `failureMessage`.

- Updated dependencies [c624443]
- Updated dependencies [08953be]
- Updated dependencies [ae3972e]
- Updated dependencies [0e273b0]
- Updated dependencies [52ef65b]
- Updated dependencies [e37485b]
- Updated dependencies [cf65a72]
- Updated dependencies [6c10a4d]
- Updated dependencies [2a207b4]
- Updated dependencies [9c17a87]
  - @opengeni/sdk@6.20.0
  - @opengeni/runtime@6.20.0
  - @opengeni/contracts@6.20.0
  - @opengeni/db@6.20.0
  - @opengeni/core@6.20.0
  - @opengeni/config@6.20.0
  - @opengeni/observability@6.20.0
  - @opengeni/codex@6.20.0
  - @opengeni/codemode@6.20.0
  - @opengeni/capabilities@6.20.0
  - @opengeni/decisions@6.20.0
  - @opengeni/documents@6.20.0
  - @opengeni/events@6.20.0
  - @opengeni/github@6.20.0
  - @opengeni/interaction@6.20.0
  - @opengeni/storage@6.20.0
  - @opengeni/tool-gateway@6.20.0
  - @opengeni/vaults@6.20.0
  - @opengeni/vaults-bitwarden@6.20.0
  - @opengeni/vaults-keeper@6.20.0
  - @opengeni/vaults-onepassword@6.20.0
  - @opengeni/vaults-protonpass@6.20.0
  - @opengeni/jev@6.20.0
  - @opengeni/agent-proto@6.20.0
  - @opengeni/network@6.20.0
  - @opengeni/subscriptions@6.20.0
  - @opengeni/xai-subscription@6.20.0

## 6.19.0

### Patch Changes

- Updated dependencies [227650c]
- Updated dependencies [a85adef]
- Updated dependencies [973329a]
- Updated dependencies [7c378ac]
- Updated dependencies [1b6b22f]
- Updated dependencies [226fe73]
  - @opengeni/db@6.19.0
  - @opengeni/sdk@6.19.0
  - @opengeni/contracts@6.19.0
  - @opengeni/runtime@6.19.0
  - @opengeni/core@6.19.0
  - @opengeni/documents@6.19.0
  - @opengeni/events@6.19.0
  - @opengeni/codemode@6.19.0
  - @opengeni/capabilities@6.19.0
  - @opengeni/codex@6.19.0
  - @opengeni/config@6.19.0
  - @opengeni/decisions@6.19.0
  - @opengeni/github@6.19.0
  - @opengeni/interaction@6.19.0
  - @opengeni/observability@6.19.0
  - @opengeni/storage@6.19.0
  - @opengeni/tool-gateway@6.19.0
  - @opengeni/vaults@6.19.0
  - @opengeni/vaults-bitwarden@6.19.0
  - @opengeni/vaults-keeper@6.19.0
  - @opengeni/vaults-onepassword@6.19.0
  - @opengeni/vaults-protonpass@6.19.0
  - @opengeni/jev@6.19.0
  - @opengeni/agent-proto@6.19.0
  - @opengeni/network@6.19.0
  - @opengeni/subscriptions@6.19.0
  - @opengeni/xai-subscription@6.19.0

## 6.18.0

### Patch Changes

- 3bc721a: A chat waiting for Codex subscription capacity now waits honestly and wakes on real capacity. Before a waiting turn is judged, the waiter re-reads both usage and every account's live model list, so it judges the same pool the resumed turn will be placed on: it no longer resumes a turn only to have it park again a second later, and the expected time it names is the reset of an account that actually offers the turn's model (and latency tier), or no time at all when none is known. A waiting turn no longer fails after ten resumptions with text only an operator could act on; it keeps waiting, with the existing backoff between resumptions. The chat and the inbox notification now say the message will be answered as soon as there is room, and that switching to another model continues sooner.
- 6628d1c: Tool search decision-model requests are now visible in traces and metrics. A tool search that asks the decision model runs inside the model step that called it, before the step's result and usage are recorded, so its wait showed up only as an unexplained gap after the model response. Each request is now a `worker.tool_search.decision` span (provider, question count, outcome, input tokens) and a sample in `opengeni_tool_search_decision_duration_seconds`, labelled `completed`, `cancelled` (a hedged request that lost the race, or a deadline) or `failed`. Requests and results are unchanged.
- Updated dependencies [f313a0e]
- Updated dependencies [6813960]
- Updated dependencies [9188c1d]
- Updated dependencies [3bc721a]
- Updated dependencies [d83e5f2]
- Updated dependencies [3105a8b]
- Updated dependencies [d83e5f2]
- Updated dependencies [ea2f259]
- Updated dependencies [07a9375]
- Updated dependencies [3d2f6ed]
- Updated dependencies [35a2a06]
- Updated dependencies [d83e5f2]
- Updated dependencies [3c366a7]
- Updated dependencies [f318955]
- Updated dependencies [a16189c]
- Updated dependencies [89cf4ba]
- Updated dependencies [4c6c0a4]
- Updated dependencies [c1b19a8]
- Updated dependencies [917393e]
  - @opengeni/contracts@6.18.0
  - @opengeni/core@6.18.0
  - @opengeni/db@6.18.0
  - @opengeni/sdk@6.18.0
  - @opengeni/config@6.18.0
  - @opengeni/observability@6.18.0
  - @opengeni/runtime@6.18.0
  - @opengeni/network@6.18.0
  - @opengeni/capabilities@6.18.0
  - @opengeni/codemode@6.18.0
  - @opengeni/codex@6.18.0
  - @opengeni/decisions@6.18.0
  - @opengeni/documents@6.18.0
  - @opengeni/events@6.18.0
  - @opengeni/github@6.18.0
  - @opengeni/interaction@6.18.0
  - @opengeni/storage@6.18.0
  - @opengeni/tool-gateway@6.18.0
  - @opengeni/vaults@6.18.0
  - @opengeni/vaults-bitwarden@6.18.0
  - @opengeni/vaults-keeper@6.18.0
  - @opengeni/vaults-onepassword@6.18.0
  - @opengeni/vaults-protonpass@6.18.0
  - @opengeni/xai-subscription@6.18.0
  - @opengeni/jev@6.18.0
  - @opengeni/agent-proto@6.18.0
  - @opengeni/subscriptions@6.18.0

## 6.17.0

### Patch Changes

- 65809d3: A model stream that ends with a temporary provider server error now retries the same turn instead of failing it. Azure OpenAI reports a mid-stream failure as an `error` event whose `type` names the HTTP status (`server_error` for 500, `too_many_requests` for 429) beside an open-ended specific `code`. An unrecognized code now defers to that documented status type, and Azure's service codes (`ServiceUnavailable`, `InternalServerError`, `BadGateway`, `GatewayTimeout`) and bare `500`/`502`/`503`/`504` codes are recognized. Safety, request and quota codes still stop the turn (Azure `DeploymentNotFound` and `model_not_found`, `invalid_value` and `unsupported_parameter` are now recognized request codes), and message wording alone still never triggers a retry. A streamed failure that does stop the turn now records the provider's bounded error code and type (`providerErrorCode`, `providerErrorType`) on `turn.failed`.
- 7f5d964: Model request audits for a stream already under way (headers, first byte or event, progress) are written in the background, in order, so the provider's response no longer waits on a database append. The started and terminal audits stay awaited.
- c72631f: When the compute service answers a sandbox restart with `503 unavailable` (most often because the host is restarting its own agent), commands now say so. The agent is told that the restart could not be carried out or confirmed, so the machine was probably not restarted, and that it should check running commands with `command_read` before re-running anything. Before, it was told that the workspace machine itself had stopped and that restarting it had failed. A new `host_unavailable` value of `UnresponsiveAgentRecovery` covers this case.

  `command_read` and `command_wait` also keep to their requested wait when live output refreshes hang on an unreachable machine. One bound covers all the commands in a read, and cancelling stops the wait. They return the retained output, marked as not fresh, instead of waiting minutes past the deadline.

- 1fcdfaa: A session workflow no longer retries a quiescence receipt forever when the session was archived after its turn was cancelled. The database refuses every write for an archived or imported session, so the receipt activity now proves the session is read-only, logs what the database refused, and fails non-retryably; the workflow drops the moot receipt and closes, and the session peek reports read-only sessions so nothing else is attempted. Temporal "Activity failed" log lines now also carry reviewed failure facts (error class, ApplicationFailure type and retryability, SQLSTATE, the constant reason and function our own database code raised, and the persistence stage) instead of only "temporal sdk failure logged".
- f2b4d85: A dictation or recording whose speech-to-text request hangs no longer sits in "Transcribing" until the connection ends and Temporal's 30-second retry comes round. A provider can now declare the request timing it documents (`requestTiming` on a speech-to-text provider): Azure Speech's fast transcription answers faster than real time and recommends retrying transient failures after 2, 4, 8, 16 and 32 seconds. A request unanswered after its audio's length, or one that fails with a transient error, is sent again on that schedule; a late request keeps running beside its retry and whichever answers first is used, and the others are stopped. Rate limits and permanent failures still end the request at once, and after the provider's recommended retries the activity's own retry takes over as before. Providers that declare nothing are sent once, as before.

  Each failed provider request is now logged ("Transcription provider request failed") with the provider, which request it was, how long it ran, our error code and what the provider said: its HTTP status, error code, scrubbed message and request id (Azure's `apim-request-id`), or the transport's code and message when the connection dropped. The observability boundary admits `providerRequestId`, `providerErrorMessage` (scrubbed and bounded like a client error message) and `recordingPurpose` under their own grammars. "recording processed" and "recording transcript failed" now give their code as `reason` instead of `errorCode`, which the boundary read as an operational error and reduced to a bare `OperationError`.

- Updated dependencies [8073ab6]
- Updated dependencies [43aa19d]
- Updated dependencies [65809d3]
- Updated dependencies [d189da5]
- Updated dependencies [c72631f]
- Updated dependencies [b1b69fc]
- Updated dependencies [10c2cce]
- Updated dependencies [deccb54]
- Updated dependencies [849c7f8]
- Updated dependencies [668c5ed]
- Updated dependencies [abd1271]
- Updated dependencies [e3cb3c1]
- Updated dependencies [1fcdfaa]
- Updated dependencies [f2b4d85]
- Updated dependencies [7797a90]
- Updated dependencies [389de66]
- Updated dependencies [2a1d906]
- Updated dependencies [bd3671d]
- Updated dependencies [8f94b2c]
- Updated dependencies [42ef2a2]
- Updated dependencies [241ce71]
- Updated dependencies [b2372f2]
- Updated dependencies [4d7c96e]
  - @opengeni/config@6.17.0
  - @opengeni/contracts@6.17.0
  - @opengeni/core@6.17.0
  - @opengeni/db@6.17.0
  - @opengeni/sdk@6.17.0
  - @opengeni/runtime@6.17.0
  - @opengeni/observability@6.17.0
  - @opengeni/subscriptions@6.17.0
  - @opengeni/documents@6.17.0
  - @opengeni/github@6.17.0
  - @opengeni/storage@6.17.0
  - @opengeni/capabilities@6.17.0
  - @opengeni/codemode@6.17.0
  - @opengeni/codex@6.17.0
  - @opengeni/decisions@6.17.0
  - @opengeni/events@6.17.0
  - @opengeni/interaction@6.17.0
  - @opengeni/tool-gateway@6.17.0
  - @opengeni/vaults@6.17.0
  - @opengeni/vaults-bitwarden@6.17.0
  - @opengeni/vaults-keeper@6.17.0
  - @opengeni/vaults-onepassword@6.17.0
  - @opengeni/vaults-protonpass@6.17.0
  - @opengeni/jev@6.17.0
  - @opengeni/agent-proto@6.17.0
  - @opengeni/network@6.17.0
  - @opengeni/xai-subscription@6.17.0

## 6.16.0

### Patch Changes

- e8495b3: `OpenGeniModelProviderTtftRegression` no longer fires when a change in request mix lengthens first tokens. Long contexts and long reasoning delay the first streamed delta without any change at the provider. Providers that report response start (`opengeni_model_request_phase_duration_seconds{phase="headers"}`: response headers, or the first provider event on a persistent socket) are now judged on that, because request shape barely moves it. Providers without that report keep first streamed content. The new `opengeni:model_provider_regression_signal_*` recording rules make the choice per provider from its headers baseline, so a window is never judged against a baseline of the other signal. The alert carries the choice as a `signal` label (`headers` or `first_content`). Ratio, floor, windows, sample minimums and the pre-dispatch suppression are unchanged. The `opengeni:model_provider_ttft_*` records stay for the Streaming Health dashboard. The alert text and runbook no longer suggest steering users away before ruling out a mix change.
- Updated dependencies [fb19875]
- Updated dependencies [7c610c5]
- Updated dependencies [54dc5da]
- Updated dependencies [4c84667]
- Updated dependencies [86e5358]
- Updated dependencies [01feadc]
  - @opengeni/contracts@6.16.0
  - @opengeni/db@6.16.0
  - @opengeni/runtime@6.16.0
  - @opengeni/sdk@6.16.0
  - @opengeni/xai-subscription@6.16.0
  - @opengeni/capabilities@6.16.0
  - @opengeni/codemode@6.16.0
  - @opengeni/codex@6.16.0
  - @opengeni/config@6.16.0
  - @opengeni/core@6.16.0
  - @opengeni/decisions@6.16.0
  - @opengeni/documents@6.16.0
  - @opengeni/events@6.16.0
  - @opengeni/github@6.16.0
  - @opengeni/interaction@6.16.0
  - @opengeni/observability@6.16.0
  - @opengeni/storage@6.16.0
  - @opengeni/tool-gateway@6.16.0
  - @opengeni/vaults@6.16.0
  - @opengeni/vaults-bitwarden@6.16.0
  - @opengeni/vaults-keeper@6.16.0
  - @opengeni/vaults-onepassword@6.16.0
  - @opengeni/vaults-protonpass@6.16.0
  - @opengeni/jev@6.16.0
  - @opengeni/agent-proto@6.16.0
  - @opengeni/network@6.16.0
  - @opengeni/subscriptions@6.16.0

## 6.15.0

### Patch Changes

- 20e9d79: An event added to a chat while Opengeni is archiving it, after the archive has read the chat's events, again appears in the stored transcript. Since the transcript started being written from the events the archive bundle reads, such an event was left out of both the bundle and the transcript. One more read after the bundle picks up these late events; normally it finds none.

  Purging an archived chat's content now treats an invalid starting table (not a whole number, negative, or past the last table) as the first table. Such a value could previously skip every table and record the purge as complete with content still left. Valid starting tables behave as before.

- c71c1d1: A turn refused for lack of credits or a paid plan when it starts (no credits, API credits required, own-key paid credit or Pro required, own subscription needing Pro, or a host entitlements deny) now stops like a turn that runs out of credits midway: the session stays idle with the credits or upgrade notice, instead of failing with "Activity task failed". This matters most when workers' messages wake a parent chat after its credits ran out; the parent no longer ends as failed, though each such wake is an empty stopped turn. Monthly limits and a connected subscription used for API work still fail the turn with their message at start.
- cd033ae: A Codex model gated above the client version Opengeni presents no longer strands turns. The version refusal ("requires a newer version of Codex") now fails the turn with `codex_client_version_rejected` and is never treated as a plan refusal, even when it carries an upgrade code. When the backend hides a model from every connected account's live model list, home-provider placement no longer waits behind another account's unrelated quota reset: it runs on capacity, and the provider's answer decides. Nothing is written against the account, so service returns as soon as the presented version is new enough.
- 08c0fe4: Claude and SuperGrok requests on the shared subscription core no longer read the source and the turn lease in two separate transactions right before their reservation: the reservation already checks both in its own transaction, as Codex requests have done since their admission change. A turn's credential read no longer runs a separate source check either: a disconnected connection is disabled and scrubbed, so the credential load itself already refuses it. Each Claude or SuperGrok model request makes three fewer sequential database transactions before it reaches the provider, and each Codex request one fewer.
- 05ac4a2: Existing meetings' audio is now converted to the compact kept format too. The recording retention sweep converts a few tracks per run to one Opus file per track and deletes their uploaded pieces, as new meetings already are.
- 6c6eac9: A missing runtime EXECUTE grant no longer takes the API and workers out of service. When the runtime role lacks EXECUTE on a routine the binary requires (a declared private routine or a target-schema capability), startup and readiness now report it as degraded and stay ready. It is reported through a structured warning, the `opengeni_runtime_database_degraded_findings` gauge and the new `OpenGeniRuntimeDatabaseGrantMissing` warning alert. Calls to the affected routines still fail with a permission error. A finding counts as degraded only when granting the missing EXECUTE removes it without raising any other finding.

  Unsafe posture still fails startup and readiness:

  - excess, PUBLIC or forbidden privileges
  - wrong owners or search paths
  - RLS problems
  - forbidden role attributes or memberships
  - missing CONNECT or schema USAGE
  - missing or ambiguous objects
  - anything that cannot be inspected

  The posture CLI (the Helm migration job), the runtime-posture compatibility workflow and the previous-binary checks keep the strict evaluation, where every finding still fails.

  Embedders: `runtimeDatabaseReadyCheck` and the worker's `databasePosture` readiness now also degrade on a missing required grant. Both take an optional listener for the degraded findings (`onDegraded`, and `onDegradedDatabasePosture` on `runOpenGeniWorker`). New exports from `@opengeni/db`:

  - `classifyRuntimeDatabasePosture`, `assertRuntimeDatabaseReadiness` and `reportRuntimeDatabaseDegraded`
  - the types `RuntimeDatabasePostureFindings`, `RuntimeDatabaseDegradedListener` and `RuntimeDatabaseDegradedObserver`
  - the constants `RUNTIME_DATABASE_DEGRADED_GAUGE`, `RUNTIME_DATABASE_DEGRADED_LOG_INTERVAL_MS` and `RUNTIME_DATABASE_DEGRADED_LOG_FINDINGS`

- c71c1d1: Agents are told when their managed sandbox was stopped. A stopped sandbox is restored from its saved `/workspace`, so files elsewhere (such as `/tmp`) and running programs may be gone, and agents used to find out only from failing commands. The first turn attempt after a stop the agent hasn't acted since now carries one sentence with the time and what may be gone. With the short idle grace, this appears on most turns that follow a pause after sandbox use. A box found lost during a turn is not covered. The reaper's stop event now records `providerStopped`, so a Connected Machine's drain, which stops nothing, is not reported.
- f22647a: The system prompt no longer changes when repository Skills are added or removed, the workspace becomes unreachable or degraded, or a turn switches between deferred and indexed Skill discovery. It keeps one stable "Repository skills" notice, and the live index reaches the model as a durable "Repository skills" developer history item, written only when it changes, frozen per turn and placed before the turn that first sees it. The current run sees the item at the same position later turns load it from, so earlier signed Claude thinking and cached prefixes stay valid. The one-shot request for a missing session title is now part of the turn's operational notice instead of being appended to the first request's system prompt. New exports: `ensureSessionRepositorySkills` (`@opengeni/db`), `repositorySkillsContextItem`, `readRepositorySkillsContext` and `latestRepositorySkillsIndex` (`@opengeni/contracts`), and the `publishRepositorySkills` agent option (`@opengeni/runtime`).
- 3d56fc2: The turn retry alert no longer fires when agents deliberately move their active sandbox mid-turn, for example to work on a connected machine and back. Such a swap or detach continues the turn on its new route in a fresh attempt by design; it now counts in `opengeni_turn_recoveries_total` as `cause="route_change"` instead of `sandbox`, and `OpenGeniTurnRecoveryRatioHigh` excludes it alongside `provider`. A home backend that still needs recovery remains `sandbox`.
- Updated dependencies [e6eeb48]
- Updated dependencies [708848c]
- Updated dependencies [a5e190e]
- Updated dependencies [b110015]
- Updated dependencies [20e9d79]
- Updated dependencies [5164413]
- Updated dependencies [5525e63]
- Updated dependencies [e5c3dcd]
- Updated dependencies [60d067d]
- Updated dependencies [bf236a6]
- Updated dependencies [da60317]
- Updated dependencies [c867798]
- Updated dependencies [db28286]
- Updated dependencies [19ab8c3]
- Updated dependencies [cd033ae]
- Updated dependencies [464e61f]
- Updated dependencies [a8137d2]
- Updated dependencies [3bab763]
- Updated dependencies [b81b7be]
- Updated dependencies [98fb3c7]
- Updated dependencies [1a1de47]
- Updated dependencies [f92ff08]
- Updated dependencies [2107e6f]
- Updated dependencies [060c983]
- Updated dependencies [bf804ef]
- Updated dependencies [dfeab20]
- Updated dependencies [ab4941f]
- Updated dependencies [6a5023d]
- Updated dependencies [e3df016]
- Updated dependencies [02ac654]
- Updated dependencies [dea4920]
- Updated dependencies [b0fce89]
- Updated dependencies [05ac4a2]
- Updated dependencies [9885d37]
- Updated dependencies [6c6eac9]
- Updated dependencies [c71c1d1]
- Updated dependencies [329ad8f]
- Updated dependencies [1050d28]
- Updated dependencies [f22647a]
- Updated dependencies [7a83f9b]
- Updated dependencies [3721c96]
- Updated dependencies [8e15b0b]
- Updated dependencies [850b4d5]
- Updated dependencies [4459bd7]
- Updated dependencies [ee44e4b]
  - @opengeni/core@6.15.0
  - @opengeni/contracts@6.15.0
  - @opengeni/sdk@6.15.0
  - @opengeni/runtime@6.15.0
  - @opengeni/config@6.15.0
  - @opengeni/db@6.15.0
  - @opengeni/subscriptions@6.15.0
  - @opengeni/jev@6.15.0
  - @opengeni/codex@6.15.0
  - @opengeni/interaction@6.15.0
  - @opengeni/observability@6.15.0
  - @opengeni/capabilities@6.15.0
  - @opengeni/codemode@6.15.0
  - @opengeni/decisions@6.15.0
  - @opengeni/documents@6.15.0
  - @opengeni/events@6.15.0
  - @opengeni/github@6.15.0
  - @opengeni/storage@6.15.0
  - @opengeni/tool-gateway@6.15.0
  - @opengeni/vaults@6.15.0
  - @opengeni/vaults-bitwarden@6.15.0
  - @opengeni/vaults-keeper@6.15.0
  - @opengeni/vaults-onepassword@6.15.0
  - @opengeni/vaults-protonpass@6.15.0
  - @opengeni/agent-proto@6.15.0
  - @opengeni/network@6.15.0
  - @opengeni/xai-subscription@6.15.0

## 6.14.0

### Patch Changes

- cb3cf2c: An archived session's purge now resumes at the table it left unfinished instead of calling every already-empty table again on each step, and still ends with one pass over every table that confirms nothing is left. It deletes the same rows with far fewer database calls.
- 936423e: Archiving a session now writes its readable transcript from the event rows the bundle export already read, instead of reading every kept event from the database a second time. The transcript reads exactly as before. A compressed JSON lines file that fails while its producer is busy elsewhere now fails the producer's next write instead of waiting forever, and no longer leaves an unhandled rejection behind.
- f80cd7a: Releases can roll out over the production binary again. Migration 1283 withholds the runtime grant on the inventory of meeting tracks not yet kept compact, because the binary in production rejects that grant on a routine it does not know. Until a later release grants it again, existing meetings' audio stays as it is; new meetings are still kept compact.
- ce94cda: A turn refused at admission now says why in `turn.failed` instead of "Activity task failed". This covers fixed refusal messages such as a connected subscription used for API work, missing workspace or API credits, a paid plan or paid credit being required, and a monthly agent-run or token limit being reached. These refusals now throw `TurnAdmissionRefusedError`, which the workflow lists as a diagnosable turn failure. The refusal policy itself is unchanged.
- Updated dependencies [23964f7]
- Updated dependencies [c976c87]
- Updated dependencies [cb3cf2c]
- Updated dependencies [936423e]
- Updated dependencies [6ae0528]
- Updated dependencies [4664732]
- Updated dependencies [e33947d]
- Updated dependencies [537656b]
- Updated dependencies [3b853ca]
- Updated dependencies [dd11dad]
- Updated dependencies [ec9cfe4]
- Updated dependencies [68b9dc4]
- Updated dependencies [904eae7]
- Updated dependencies [c243348]
- Updated dependencies [91320a4]
- Updated dependencies [c7ba98b]
- Updated dependencies [cbb6761]
- Updated dependencies [7c926f8]
- Updated dependencies [f80cd7a]
- Updated dependencies [5628a56]
- Updated dependencies [c472500]
- Updated dependencies [0b65ea4]
  - @opengeni/db@6.14.0
  - @opengeni/core@6.14.0
  - @opengeni/contracts@6.14.0
  - @opengeni/sdk@6.14.0
  - @opengeni/storage@6.14.0
  - @opengeni/config@6.14.0
  - @opengeni/runtime@6.14.0
  - @opengeni/observability@6.14.0
  - @opengeni/agent-proto@6.14.0
  - @opengeni/documents@6.14.0
  - @opengeni/events@6.14.0
  - @opengeni/capabilities@6.14.0
  - @opengeni/codemode@6.14.0
  - @opengeni/codex@6.14.0
  - @opengeni/decisions@6.14.0
  - @opengeni/github@6.14.0
  - @opengeni/interaction@6.14.0
  - @opengeni/tool-gateway@6.14.0
  - @opengeni/vaults@6.14.0
  - @opengeni/vaults-bitwarden@6.14.0
  - @opengeni/vaults-keeper@6.14.0
  - @opengeni/vaults-onepassword@6.14.0
  - @opengeni/vaults-protonpass@6.14.0
  - @opengeni/jev@6.14.0
  - @opengeni/network@6.14.0
  - @opengeni/subscriptions@6.14.0
  - @opengeni/xai-subscription@6.14.0

## 6.13.0

### Patch Changes

- Updated dependencies [b15212e]
- Updated dependencies [83d6c60]
- Updated dependencies [1c7aa2a]
- Updated dependencies [67905a7]
  - @opengeni/db@6.13.0
  - @opengeni/core@6.13.0
  - @opengeni/runtime@6.13.0
  - @opengeni/contracts@6.13.0
  - @opengeni/sdk@6.13.0
  - @opengeni/config@6.13.0
  - @opengeni/documents@6.13.0
  - @opengeni/events@6.13.0
  - @opengeni/capabilities@6.13.0
  - @opengeni/codemode@6.13.0
  - @opengeni/codex@6.13.0
  - @opengeni/decisions@6.13.0
  - @opengeni/github@6.13.0
  - @opengeni/interaction@6.13.0
  - @opengeni/observability@6.13.0
  - @opengeni/storage@6.13.0
  - @opengeni/tool-gateway@6.13.0
  - @opengeni/vaults@6.13.0
  - @opengeni/vaults-bitwarden@6.13.0
  - @opengeni/vaults-keeper@6.13.0
  - @opengeni/vaults-onepassword@6.13.0
  - @opengeni/vaults-protonpass@6.13.0
  - @opengeni/jev@6.13.0
  - @opengeni/agent-proto@6.13.0
  - @opengeni/network@6.13.0
  - @opengeni/subscriptions@6.13.0
  - @opengeni/xai-subscription@6.13.0

## 6.12.0

### Minor Changes

- f1999bf: Every finished agent turn now gets a timing profile that says where its wall time went: queue, startup, dispatch, model inference, provider overhead, network, model requests without provider timing, stalled requests, hosted web search, remote MCP tools, sandbox tools, Opengeni's own tools, sandbox setup, human and capacity waits, the gaps after model requests and tool calls, recovery and turn end. The control maintenance schedule computes it from the turn's session event log after the turn settles, so nothing is added to the turn itself, and stores it in the new `turn_timing_profiles` table (migration 1351) with the turn's model, reasoning effort, status and the steps of every model request and tool call, including each remote MCP call's id, tool name, start, end and outcome. Profiles are kept as long as the turn and are visible under the same workspace and chat rules as the event log.

  New metrics `opengeni_turn_timing_seconds_total` and `opengeni_turn_wall_seconds` feed dashboards, and `bun run db:backfill-turn-timing-profiles` profiles existing history. Migration 1352 adds a finished-turn index concurrently. `@opengeni/db` adds `computeTurnTimingProfile`, `recordTurnTimingProfile` and `recordMissingTurnTimingProfiles`. See `docs/turn-timing-profiles.md`.

### Patch Changes

- 64fd53f: An agent can now ask to attach a repository the workspace GitHub App offers to its own chat with the new first-party `github_repository_attach` tool. Every call waits for a person's approval through the ordinary tool approval card, in the app and in the Slack thread of a chat started from Slack. The card names the repository, the branch and the access, and says when a person removed the repository from the chat earlier. Where nobody can answer, such as a scheduled or unattended run, the call is refused.

  The API attaches only a call a person approved for exactly that repository and branch, from the same workspace GitHub App catalog and `github:use` permission as the repository picker, and never an archived or empty repository. The repository joins the chat's repositories as best effort (`optional`), ends any earlier removal record, and is one of the chat's repositories from the next turn. Asking for a repository the chat already has reports the branch it has, and a repository the App has since stopped offering no longer blocks attaching another. A new `session.resources.added` event records it.

  `@opengeni/core` adds `attachSessionRepositoryResource`, `@opengeni/db` adds `listPersonApprovedFirstPartyToolCalls`, and the timeline shows the call as "Attaching a code repository".

  An approval card for a first-party call whose review states its target facts now lists those facts, in the app and in Slack, as app action cards do; the call's raw arguments stay in Details. The Slack bot message card shows its channel and message this way too.

- 2aa8ba4: Consolidate response and tool-result persistence under their existing attempt fences and batch queued lifecycle observations, reducing per-step database round trips without changing model inputs.
- 43d3a37: The agent's shell now has `rg` (ripgrep 15.2.0) and `jq` (1.8.2) on every placement, including sandboxes on custom images, Connected Machines and run_on targets. Official release builds, pinned by SHA-256, ship with Opengeni's own runtime tools: the machine agent embeds its target's build and the worker delivers the Linux builds to managed sandboxes beside the Codemode client (agents without Codemode on those sandboxes keep only the image's own tools). Their directory is appended to the end of PATH, so a system `rg` or `jq` always wins, and nothing is downloaded when a command runs. Licence notices ship beside the binaries.
- af5b686: Report requested context checkpoints as normal transitions, preserve their trigger and size diagnostics, and distinguish context/request-size rejection and checkpoint failure from a generic worker failure. Compaction behavior and model inputs are unchanged.
- a898141: Background maintenance no longer sweeps connected-command output that can never be captured. A live runner reports the finished operations it still holds, and that report collects their output. Output that is still uncaptured is now recorded as unavailable instead of being retried every few minutes forever:

  - a day after its command exited, if its runner was seen alive at least an hour after the exit;
  - otherwise, after a week.

  A personal Connected Machine used from another workspace only gets the one-week limit, because its last-seen time is not visible from there.

  For a runner that reports its own operation inventory, such as a compute sandbox, the database recheck now backs off to once every six hours. That runner still collects its output itself whenever it talks. Captured output, recent output and the legacy Connected Machine retry schedule are unchanged.

- 2aa8ba4: Emit request lifecycle events for every generic model transport call, including AI Gateway tool-loop follow-ups, rather than only the first request of a turn.
- ccb5188: Keep best-effort attempt-private secret-file deletion out of turn finalization. Clean each original recipient independently without resolving a new route or waiting for workspace capture, and retain mandatory run-credential cleanup and writer-drain guarantees.
- bfe1ac6: Recover stalled workflow-wake dispatch through progress heartbeats and durable activity retries. Keep recovery discovery, pause timers, and title migration fanout off the committed-prompt delivery path, without shortening maintenance intervals.
- 8a667e3: Turn startup latency alerts no longer fire when messages simply wait behind a turn still running in the same chat. The worker now also records `opengeni_turn_startup_since_attempt_start_seconds` for the provider-dispatch and first-byte milestones, measured from the start of the turn attempt that reached them, so it leaves out time behind an earlier turn, subscription capacity waits and recovery gaps. The provider-dispatch and first-byte p95 alerts use it, and the cumulative queue p95 alert is replaced by `OpenGeniTurnReadyPromptWaiting` (warning above 60 seconds) and `OpenGeniTurnReadyPromptWaitingCritical` (page above 300 seconds), which watch the oldest prompt nothing in its session holds back. The Helm value `observability.prometheusRule.turnStartupQueueP95Seconds` is replaced by `turnReadyPromptAgeSeconds` and `turnReadyPromptAgeCriticalSeconds`. The cumulative milestone histogram is unchanged and stays on the Turn Startup dashboard.
- 76da55e: The `jq` bundled for Linux is now a static musl build of jq 1.8.2 instead of jq's official Linux release executable, which statically links glibc. Opengeni builds it reproducibly from the checksum-pinned jq source and zig toolchain (`scripts/build-static-jq.sh`); it gives the same results, runs on any Linux distribution, and is less than half the size. macOS and Windows keep jq's official builds, and the licence notices now list exactly what the Linux build contains.
- 20b5646: The turn retry alert no longer fires on short model-provider outages, which the per-provider model-call failure alert already covers. Every turn attempt that ends recovering now also counts in `opengeni_turn_recoveries_total{cause}`, with a closed cause chosen where the recovery is requested: `provider`, `sandbox`, `tool`, `worker`, `database`, `control` or `other`. `OpenGeniTurnRecoveryRatioHigh` counts every cause except `provider`. `opengeni_turns_total` is unchanged.
- 1445841: Pausing the whole workspace now stops turns waiting for subscription capacity, as a chat's Pause already did: the wait is released, the "continues by itself" notification is withdrawn, and Resume continues the turn, announcing the wait again if capacity is still missing.
- Updated dependencies [64fd53f]
- Updated dependencies [2aa8ba4]
- Updated dependencies [7332869]
- Updated dependencies [2e7c01e]
- Updated dependencies [34ff418]
- Updated dependencies [d29c500]
- Updated dependencies [43d3a37]
- Updated dependencies [6c69279]
- Updated dependencies [831f2ef]
- Updated dependencies [4eb53af]
- Updated dependencies [281af3a]
- Updated dependencies [af5b686]
- Updated dependencies [2117a2d]
- Updated dependencies [a898141]
- Updated dependencies [26c2fbd]
- Updated dependencies [85622d5]
- Updated dependencies [e9222e0]
- Updated dependencies [f8b792f]
- Updated dependencies [f817cf5]
- Updated dependencies [8cc1ddd]
- Updated dependencies [a43ce53]
- Updated dependencies [c63eeb2]
- Updated dependencies [33a26d7]
- Updated dependencies [a64e6e4]
- Updated dependencies [98938f0]
- Updated dependencies [3929153]
- Updated dependencies [ccb5188]
- Updated dependencies [752da12]
- Updated dependencies [a17033b]
- Updated dependencies [2e1e9c6]
- Updated dependencies [2e749ad]
- Updated dependencies [bd4f53a]
- Updated dependencies [fcdf7de]
- Updated dependencies [8099970]
- Updated dependencies [76da55e]
- Updated dependencies [bee1e4c]
- Updated dependencies [94360cf]
- Updated dependencies [65e1fb9]
- Updated dependencies [913e2b4]
- Updated dependencies [f1999bf]
- Updated dependencies [c0b9f88]
- Updated dependencies [00dd24b]
- Updated dependencies [1445841]
  - @opengeni/config@6.12.0
  - @opengeni/contracts@6.12.0
  - @opengeni/core@6.12.0
  - @opengeni/db@6.12.0
  - @opengeni/sdk@6.12.0
  - @opengeni/runtime@6.12.0
  - @opengeni/subscriptions@6.12.0
  - @opengeni/observability@6.12.0
  - @opengeni/events@6.12.0
  - @opengeni/network@6.12.0
  - @opengeni/decisions@6.12.0
  - @opengeni/documents@6.12.0
  - @opengeni/github@6.12.0
  - @opengeni/storage@6.12.0
  - @opengeni/capabilities@6.12.0
  - @opengeni/codemode@6.12.0
  - @opengeni/codex@6.12.0
  - @opengeni/interaction@6.12.0
  - @opengeni/tool-gateway@6.12.0
  - @opengeni/vaults@6.12.0
  - @opengeni/vaults-bitwarden@6.12.0
  - @opengeni/vaults-keeper@6.12.0
  - @opengeni/vaults-onepassword@6.12.0
  - @opengeni/vaults-protonpass@6.12.0
  - @opengeni/xai-subscription@6.12.0
  - @opengeni/jev@6.12.0
  - @opengeni/agent-proto@6.12.0

## 6.11.0

### Minor Changes

- 3f64150: Your GitHub can use **All my repositories** (offered once `OPENGENI_GITHUB_PERSONAL_ALL_REPOSITORIES_ENABLED` is on, after every API and worker runs this release; `allRepositoriesAvailable` on the connection status), read only or read and write, instead of a chosen list: any repository the person can currently reach on GitHub works in chats, the git broker and the `github_personal__*` tools, checked live with GitHub (cached for a minute; renamed repositories are followed). A repository a person removed from a chat stays refused in that chat. The chosen list is kept, so switching back restores it; turning the mode off, or narrowing it, ends work accepted before, even if it is turned back on. Catalog items keep `selectedAccess` as the saved choice and add `effectiveAccess`, the access usable now. Repository search in the chooser and the session picker now asks GitHub, so it finds repositories beyond the first 100 (`query` on the personal repositories list; `allRepositoriesAccess` on the selection state and the replace request). New read tools work without a sandbox: `organizations_list`, `owner_repositories_list`, `workflow_runs_list`, `workflow_run_get` and `workflow_job_logs_get` (bounded, tail first, paged, read with HTTP ranges from the log storage). `organizations_list` comes from the person's repository access, which the connection's `repo` scope allows. One shared check, `checkPersonalGitHubRepositoryAccess` in `@opengeni/core`, decides repository access for every caller, including the `gh` gateway. GitHub REST bridge bodies and commit messages (issues, pull requests, comments, reviews, merges) keep their line breaks and tabs instead of being rejected as invalid.
- 6abf872: Integration Knowledge sync is fully removed. A migration deletes the leftover Knowledge source sync tasks with their runs, sync state and wakes, and any saved `knowledge_source` facets; Automations no longer show "Sync retired" and the integration facets panel no longer shows "Retired" sources. Native Google Drive and Atlassian source connections left from the old sync stay hidden and inert; the generic connection DELETE still revokes them. Schedules only run agent turns. The native Google Drive and Atlassian source OAuth, callbacks, lifecycle and source routes are gone; Google Drive, OneDrive and Atlassian keep working through their agent-tool connections.

  - Removed internal entry points: `@opengeni/documents/google-drive`, `@opengeni/documents/atlassian` and `@opengeni/contracts/google-drive-native-retirement`. `@opengeni/contracts/knowledge-source-sync-retirement` now exports only `KNOWLEDGE_SOURCE_SYNC_RETIRED_MESSAGE`, and `@opengeni/contracts/atlassian-native-retirement` only the historical tool names.
  - Removed internal `@opengeni/contracts` root exports: `KnowledgeSourceSyncScheduleControl`, `scheduledTaskKnowledgeSource`, `requireScheduledTaskKnowledgeSource` and `knowledgeSourceAgentConfig`.
  - The `OPENGENI_GOOGLE_DRIVE_CLIENT_ID`, `OPENGENI_GOOGLE_DRIVE_CLIENT_SECRET`, `OPENGENI_GOOGLE_DRIVE_SYNC_*`, `OPENGENI_GOOGLE_DRIVE_PROVIDER_*`, `OPENGENI_ATLASSIAN_CLIENT_ID` and `OPENGENI_ATLASSIAN_CLIENT_SECRET` settings are no longer read.
  - Public SDK surface is unchanged until the next major: `browseAtlassianSources`, `saveAtlassianSources`, `setAtlassianLifecycle`, `transitionGoogleDriveLifecycle`, `browseGoogleDriveFacetSource`, `saveGoogleDriveFacetSource`, `disconnectGoogleDriveConnection`, `CreateKnowledgeSourceSyncScheduledTaskRequest`, `agentConfig.knowledgeSource` and `KnowledgeSourceSyncRunSummary` are deprecated. Their routes answer 410, except `disconnectGoogleDriveConnection`, which now revokes through the generic connection DELETE.

### Patch Changes

- c69598a: The agent's own texts no longer name the product, so an agent that a host gives its own identity presents only that identity. The `privacy_facts` result says "this deployment" and "Request settings" instead of naming Opengeni, and the provider table describes requests in the passive voice ("Chat turns ask Azure not to store …"); every privacy, model and provider fact is unchanged. Three system-prompt clauses (secret references, GitHub app repositories, the GitHub app in integration setup) say "built-in workspace tools" and "the workspace's GitHub app". The `wait_for_input` and `goal_complete` descriptions say "the runtime", the GitHub, secret-profile, scheduled-trigger and Slack-suggestion descriptions drop the name, the Connected Machine descriptions and the setup-card description name the deployment's configured browser extension, and tool results such as workspace-machine faults, owned-box repairs, cross-workspace refusals and the secret-approval reply use the passive voice. The default identity, tool names, provenance markers such as `[Opengeni setup notice]`, and names of software a person installs are unchanged.
- 8d1edfc: Self-hosted operators can let API-origin work (organization access keys, embedded products) use the organization's own connected subscriptions with `OPENGENI_API_CONNECTED_SUBSCRIPTIONS_ENABLED=true` (`apiConnectedSubscriptionsEnabled`, default `false`). It is deployment configuration on the API and worker processes, never a request or tenant setting. With it on, agent turns, goals, schedules, stateless model calls, transcription, realtime voice, titles, model lists and defaults no longer refuse or skip connected subscriptions for API work; paid-plan requirements still apply where credit billing is active. Off, API selections of a subscription still return `403 subscription_api_unavailable`, as before. The operator is responsible for its provider's terms.
- 276001c: An automation run in a chat now reads as what happened, not as its instructions. A run shows one plain, centered line (the automation's name and what the event that started it says, for example "Ticket assigned to you: T-4907 Refund request from Contoso"), then the agent's answer. The pending and delivered events for a run now carry the automation's name as their summary, plus `automation: {name, eventSummaries, eventCount}` on the member, so the instructions never reach a chat; the agent still reads them in the update as before. Older runs read "Automation run".

  A run with nothing for the person stays out of the chat. New occurrences tell the agent to answer exactly `NO_REPLY` when nothing needs the person, and the web and native timelines then draw neither the run's line, its work nor its answer; the token itself is never drawn anywhere, even while it streams. `NO_REPLY_SENTINEL`, `isNoReplyText` and `mayBecomeNoReplyText` come from `@opengeni/contracts/no-reply`, shared with Slack replies.

  `agentSignals={false}` on `SessionConversation`, `MessageTimeline`, `NativeSessionScreen` and the native `MessageTimeline` now also keeps turn rows to their status (no step preview or host `turnSummary` facets) and shows an automation run as only its line and answer: no work row, nothing while it works, and nothing for a failure only an operator can fix. `automationRunOutcomesOnly`, `automationRunLine`, `isAutomationRunBatch` and `readableWorkIsEmpty` are exported for hosts that build their own timeline.

- 336970a: A queued turn no longer waits two minutes when the session's pre-turn peek attempt is lost. Every session run peeks at durable session state on the control queue before it dispatches a turn; that activity used the general two-minute control timeout, so a lost or stuck attempt was retried only after two minutes while the turn queue showed no backlog. The peek now has its own 15-second attempt bound with the same unbounded retry.

  Migration 1274 grants the runtime role EXECUTE on the queued-turn hold summary that 0988 withheld, and readiness now requires it. The control worker therefore publishes `opengeni_turns_queued_by_hold{hold}` and `opengeni_turns_queued_oldest_age_seconds{hold}`; the `ready` class shows prompts waiting for dispatch wherever they wait, including before a turn-queue task exists. The startup-queue alert, launch runbook and worker-fleet dashboard now point at it next to the eligible turn backlog. The turn-slot gauge help explains that an idle worker's reserved slots are its open polls, which take turns as they arrive.

- f12070a: A turn that waits a long time for subscription capacity is no longer silent, and switching the chat's model or pausing it now releases the waiting turn.

  A wait is long when its reset is at least 15 minutes away, unknown, or needs a person. When one starts, a worker's parent gets a `child_waiting_capacity` notice right away: it now carries `resetsAt`, names the provider correctly, says how to continue sooner (switch the worker's model with `session_set_model`), wakes the parent instead of waiting for its next turn, and the worker delivers it as soon as the wait is armed. A top-level chat's person gets an inbox notification with the reset time, withdrawn when the wait ends. Short waits stay quiet. `OPENGENI_CHILD_LIFECYCLE_NOTICES_ENABLED` now defaults to on; every image since August 2026 understands these notices.

  Switching a chat's model moves a turn that is waiting for capacity onto the new model in the same commit, and the turn continues there now (the `session_set_model` receipt reports `capacityWaitingTurnContinuesNow`). Pausing a chat stops its capacity-waiting turn: the wait is removed and the turn waits for Resume, or for a model switch, like a paused running turn. A workspace pause still keeps the wait for Resume.

- 73d3702: A model call that reported no token usage at all (for example a Responses terminal event without a usage object, which the SDK turns into all-zero counts) is now counted as `opengeni_model_cache_read_telemetry_total{status="no_usage"}` instead of `status="missing"`; `missing` is kept for calls that reported usage but left out the cached-token field. `OpenGeniCodexPromptCacheTelemetryMissing` now needs at least 3 missing calls and over 5% of the calls that reported usage in 30 minutes, so one call can no longer page, and its absent-usage clause ignores no-usage calls.
- 8cdda9a: Codex model requests spend less time before dispatch when the database is busy. Each Codex request already rechecks the connection source (under the per-connection lock) and the subscription lease (with a key-share read) inside its reservation transaction, but the dispatch hook first repeated both reads in separate transactions. Under a lock-contended database every extra round trip costs tens of milliseconds, so those two redundant transactions are gone: the hook now checks the in-memory lease state and known credit usage, then reserves. A lost lease found by the reservation still marks the lease lost. Title requests, which do not reserve, keep the full checks.

  Pre-dispatch time is now exported per stage as `opengeni_model_request_pre_dispatch_stage_seconds{provider,stage}` (settlement_wait, admission, request_build, credential, dispatch_checkpoint, request_audit, provider_admission, transport). Stages are exclusive and sum to the existing pre-dispatch total. The pre-dispatch p95 alert and launch runbook point at it, so the slow stage can be read directly.

- 2a02889: A meeting's audio is now kept as one compact file per track: Opus at 16 kbit/s mono in MP4, about 7 MB an hour. Before, a meeting kept both its uploaded one-second pieces and a full prepared copy at 30 to 66 kbit/s. Once the compact file is stored, the worker deletes the track's uploaded pieces, and re-runs and speaker matching read the compact file. Models that name no audio formats get the same Opus in WebM. Existing meetings are converted by the retention sweep once a later release grants its new inventory (migration 1240 withholds it for one release). Dictations are unchanged.
- f987b58: A turn that runs without the person's GitHub authority, such as the idle compaction checkpoint after a person's turn, now leaves the personal GitHub tools out instead of failing with "Personal GitHub delegation is unavailable". Other turns that leave them out log a warning, and a malformed or ambiguous delegation still fails. A compaction checkpoint whose turn would otherwise end in the generic failed state now settles as a failed compaction: the chat shows "Couldn’t compact conversation history", returns to idle instead of failed, and consumes the request so it is not claimed again. An automatic compaction's failure (labelled Auto) now reads "Chat history is unchanged." without asking the person to request it again.
- f21e253: A compaction-only turn, such as the idle compaction checkpoint after a person's turn or an idle `/compact`, now runs with that person's current connection accounts, resolved the same way as other work that continues the turn. The compaction request normally carries the same account-routed connector and personal tools (such as personal GitHub) as the turn before it, so it reuses that turn's cached prompt prefix instead of missing the cache. A picked account that can no longer be used leaves its connector out. A private chat lends only its owner's accounts, and a turn from an external link or under a credential restriction lends none. If the accounts can't be resolved at all, the compaction still runs with only the session's shared tools and the worker logs a warning.
- 9b96f0e: Fresh compute sandboxes can now start with a Sandbox Environment's setup already done. Verification captures the set-up sandbox as a compute template, proves it with a separate cold boot, and new sandboxes start from it. Previously, every fresh compute sandbox ran the whole setup script again. Only environments with a setup script get a template. A template is tied to the compute image name and the deployment revision, so each release builds a new one. On compute, a version with setup that has no template, a failed or stopped build from an earlier release, and a build abandoned mid-way each ask once for a background build; a failed build of the current content waits for the next release. A build deletes only a template it created and no other build now owns. A capture is requested once and, if its answer is lost, found by name. A turn looks up the compute team once with a short timeout and remembers a failure briefly; a build never reuses a turn's failed lookup. A template deleted after it was chosen falls back to the plain image and the ordinary setup.
- 1ee6ee2: A compute sandbox whose guest agent stops answering is restarted where it is: its host ends its VM, forgets any saved memory image and boots it again from its files on the same host, without first archiving it (memory included) to object storage. Before, a restart was a hand-off of the whole sandbox, and on a slow store that archive could take hours while the host refused every wake, so every command failed with "sandbox was not ready". A hand-off that is still storing after two minutes now gives way to a wake: the wake cancels it and the sandbox runs on from its local copy, which stays the newest copy. Hosts also tell the server through the agent link while they hand a sandbox off; the server then no longer restarts that sandbox as unresponsive (the agent sees a plain "being moved or saved by its host" status instead of a restart loop) and `sandboxes_list` shows it as recovering, with `hostBusy: "handing_off"`, instead of ready. An older host without in-place restarts still gets the hand-off restart.
- 9661aa1: Deleting a meeting archives its built-in notes chat and stops any work still waiting in it, so a notes chat that was waiting for model capacity no longer wakes up later to a meeting that is gone and ends asking someone to check access. A notes chat someone wrote in is theirs and stays as it is.
- 2a02889: Dictated text arrives sooner after you stop. `GET /recordings/:id/transcripts` takes `waitSeconds` (at most 25) and an optional `waitFor` version, and answers the moment that version (or the newest) is complete or failed instead of at once; `listRecordingTranscriptVersions` passes them, and `useVoiceInput` waits this way instead of checking every second. The worker also downloads a track's uploaded pieces 16 at a time when preparing its audio, instead of one after another. A dictation longer than 25 seconds is cut at the speaker's pauses into pieces of about 15 seconds (never more than 50), found in its decoded 16 kHz audio, and all pieces are heard at once, at most 8 together, so a long dictation is ready about as soon as a short one. Before, it was cut every 50 seconds wherever that fell, and the pieces were heard one after another. A meeting's transcript is ready sooner too: a track's pieces go to the model 4 at a time instead of one after another, and each piece is cut by seeking to it rather than decoding the whole track up to it.
- a2abf51: Drain save fallback follow-ups. A save that lands just before (or right after) the drain stops a box whose saves kept failing is now an ordinary saved teardown: the drain waits briefly for it after the stop, and the cold commit re-checks the claim's publication under its lock, so the chat no longer shows "Files changed after {time} couldn't be saved" next to a fresh save. A reduced save whose hard bound expired keeps the lease's only capture slot until its tar has actually returned, so a retry never starts a second tar beside it; past the hour of failures (or in the save window) the next drain stops the box instead. The "restored from an older save" notice is now pending on the lease until it is written and is retried at the next turn start, so a failed write is delivered exactly once instead of being lost. Compute and OpenSandbox workspace tars use the same anchored, glob-escaped exclusions as the workspace fingerprint (`workspaceTarExcludeArgs`), so a nested folder with an ephemeral path's name, or a path containing `*`, `?` or `[`, no longer makes a restore unverifiable.
- 06606ef: A Modal sandbox whose drain snapshots keep failing no longer drains until the provider kills it. After three failed snapshots over at least 15 minutes (or one inside the pre-deadline save window) the drain saves the workspace without rebuildable folders such as `node_modules`, `.next`, `.venv` and caches (`omittedPaths` on the archive descriptor); the chat shows which folders were left out and the next turns' model input carries a note to rebuild them. The drain stops the box itself when that save fails or cannot be stored after an hour of failures or near the box's lifetime limit, or when near that limit it is still running at the end of the wait or cannot be tried at all; the chat then shows "Files changed after {time} couldn't be saved before this chat's workspace machine shut down." A re-armed box's drain failures no longer carry over to its next drain. New counter `opengeni_sandbox_drain_capture_fallback_total{backend,outcome}`.
- b631728: An expired connector account is no longer invisible. When a refresh token is rejected and a connection moves to `needs_reauth`, the turn that hit it posts one inbox notice to the person who started that turn ("Gmail needs reconnecting", naming the account), deduplicated per connection. The turn notice for unavailable connectors now lists the accounts that need reconnecting with the day they stopped working, and `capability_catalog_search` says the same in the item's setup text and a new `setup.reconnect` list. `capability_authorization_request` takes an optional `connectionId` (picked automatically when exactly one account can be reconnected) and posts a card that reconnects that same account, instead of a fresh Connect card that could not finish because the account was already connected. The web and native cards show "Reconnect <service>" and skip the ownership choice.
- 2553094: The workspace fingerprint, content manifest and size walk on compute and OpenSandbox now leave out leftover top-level `.opengeni-old-*` and `.opengeni-restore-*` restore folders, exactly as those backends' workspace archives always have. A save taken from now on while a failed cleanup has left one behind can be restored and verified; before, its fingerprint counted files the archive never held, so the restore could never verify. Saves already recorded beside such a folder still can't verify. The archive and the verification read one list of these folders and apply one check to it, so what the archive skips and what verification covers cannot drift apart again. Saves taken without such a folder keep the same fingerprint.
- 8a8864c: `gh` in a managed sandbox acts as the person on repositories mounted through Your GitHub, as on their own computer: `gh repo`, `gh pr`, `gh run`, `gh workflow`, `gh issue`, `gh release` and `gh api` all work. A new personal GitHub gateway on the API (`/v1/github/personal/gateway/{api,uploads,git}/...`) adds the person's token per request after checking the session's short-lived broker pass, the connection, the repository allowlist and repositories removed from the chat; the token never enters the sandbox. The sandbox `gh` wrapper runs `gh` against the gateway through a per-command local proxy, and `gh repo clone` clones through it. Each request maps to the existing GitHub action policy, so one Allow/Ask/Block setting covers the `github_personal__*` tools and `gh`: reads pass, ordinary writes follow the policy, and destructive or unrecognised requests always ask. A request waiting for approval fails with a clear message and the normal approval card, and the exact same request runs once when sent again after approval. Git pushes as the person that delete a ref or force-push now ask. Sessions without a repository mounted as the person, Opengeni app repositories and Connected Machines are unchanged. The agent prompt tells the agent that `gh` acts as the person there.
- 3345899: HEIC/HEIF photos (the iPhone camera format) now reach the model as an image. No model provider accepts HEIC, so an attached iPhone photo used to arrive as a file reference only and the agent had to convert it in its sandbox before it could look at it. The worker now decodes HEIC/HEIF attachments with libheif (WebAssembly) and shows them to the model as a JPEG, downscaled to the message's image bound like any other photo, with a note that the file itself is the original HEIC. This works for every upload path, including untyped `.heic` uploads, which qualify by their bytes. Messages are stamped with the converted formats when they are accepted, so images in earlier requests never change; older messages keep their reference-only receipt. `view_image` in the sandbox now converts HEIC/HEIF files the same way instead of answering that they are not a supported image.
- 11550b6: `request_human_input` costs less on every model call: its description keeps the same rules in fewer words, drops what its schema already says, and no longer repeats the "Let the agent decide" instruction that the tool result carries when it applies. Its schema no longer sends `allowOther` (new choice questions always offer Other) or the `$schema` marker; calls are validated against the unchanged contract. A session created with `unattended: true` keeps getting no question tool, and the docs now say to use it, or `humanInput: false`, for sessions nobody answers. A tool result too large to show now names `files__files_get_download_url` and the shell only when the session has them; otherwise it says the result was saved, which reader the session is missing, and to call the tool again with narrower arguments if it can. A Skill review question whose strict-schema call carries `secret: null` is no longer rejected as altered.
- 692d4d8: A machine whose `/bin/sh` or workspace folder was moved away keeps running commands. Before, after a command ran `mv /bin/sh …`, every later command failed with "not found: spawn or apply execution containment …", even after a restart, because the disk keeps the change; and after `/workspace` was moved away, every command failed with "not found: exec working directory /workspace" and the turn stopped until a later turn's setup made the folder again. The machine agent (0.1.153) now starts dash or bash when `/bin/sh` is missing or not executable and, running as root on Linux, points `/bin/sh` back at it. When it cannot restore the link, commands still start the fallback. A missing workspace root or home folder used as a command's working directory is created again, empty, and the command runs; placeholder homes such as `/nonexistent` and other missing folders still fail as not found. When no shell is left at all, the error says "the shell /bin/sh is missing and no dash or bash was found", the tool output says a restart does not bring the shell back, and on a Connected Machine the turn stops with "Your connected machine can't start programs because /bin/sh is missing. Put it back on the machine, then retry." The agent's other program starts (the self-update check, GPU and macOS metrics, service probes and the Linux app launcher) now also use the agent's retained `/dev/null`, so they keep working when `/dev/null` was removed.
- 2a02889: A meeting's speakers are told apart while it is still being recorded, so its transcript is ready sooner after it ends. While a meeting records, the worker goes through each audio track's new audio every minute or so (at most five minutes behind in a long meeting) and keeps the voice windows it found beside the audio; when the meeting ends, speaker detection only goes through what came after the last scan. Before, all of it was gone through after the end, which for an hour-long meeting took minutes. Results are the same either way. The kept windows are deleted once the transcript is made, and with the meeting's audio. The workflow client gains an optional `startRecordingSpeakerScan`; without it speakers are told apart only after the meeting ends, as before.

  A meeting's microphone and computer-audio tracks are also prepared and transcribed side by side instead of one after another.

- 7850181: A meeting's transcript no longer waits for its compact kept audio. Each track is decoded once, straight to 16 kHz speech PCM (seconds even for an hour), and transcribed, told apart and searched for sound from that; the 16 kbit/s Opus kept copy, which takes most of a minute to encode for an hour, is written beside the transcript from the same downloaded chunks. The uploaded chunks stay until the attempt's transcript is settled, so a retry decodes exactly the same samples and reuses every piece already heard. Pieces of speech PCM are cut from the samples in-process and sent as lossless FLAC, half the size of WAV and written in seconds even for an hour; only a model that takes nothing but WAV gets WAV. The meeting page and `useRecording` keep polling a ready meeting for up to ten minutes after it ends while an audio track is still being kept, and the player waits for every track.
- 9ea4868: A Modal sandbox whose `/bin/sh` is gone now recovers by itself. Modal runs every command through `/bin/sh`, so once the agent deleted it, every command failed with Modal's raw exec error, which repeats the whole command. The box stayed broken until it had been idle long enough to drain, and an open viewer could keep it alive. Now, when platform setup finds that the box cannot start programs, the worker checks that a trivial command also fails. It then asks the lease to replace that exact box, at most once per turn. New turns wait instead of reusing the box. The reaper saves `/workspace` with Modal's own snapshot, which needs no command in the box, and ends the box. The same turn then continues on a fresh box restored from that snapshot, shown as "Workspace machine restarted". If the fresh box still cannot start programs, or the replacement cannot be requested, the turn stops with the existing short message. If the box's save fails, the turns waiting on the replacement do not wait for it: they stop with "The workspace machine can't start programs and its files couldn't be saved yet. Opengeni will replace it once they're saved; retry then." A retry before the box is saved stops the same way. The box stays fenced, so no turn reuses it, and the existing capture policy keeps retrying the save. A command the model runs on such a box now returns a short explanation instead of Modal's command dump.
- a0b081b: A session switched to another Responses provider (for example from a Codex model to an xAI model, including a turn that was waiting for capacity) now continues instead of failing with "Could not decrypt the provided encrypted_content". Encrypted reasoning can be read only by the provider that issued it, so each such reasoning item now records its issuing provider, and a request to any other provider carries the readable summary in its place ("[Historical reasoning from another model]", as Claude and Chat models already got) instead of the ciphertext. The issuing provider still receives exactly the same request bytes as before. Reasoning stored before this change has no record; if a provider refuses it, that request is sent once more with the summaries, and later requests to that provider send the summaries directly. `classifyEncryptedArtifactRejection` recognizes that refusal from any provider.
- e10e748: Add configurable organization credit alerts, durable recipient/email receipts,
  unusual-spend detection and billing-authorized notification APIs. Expose settings
  and notices in the SDK without charging money or leaking organization billing
  events into workspace feeds.
- c663db0: A recovering session whose interrupted attempt lost its quiescence receipt is now re-woken by the workflow-wake reaper two minutes after its last delivered wake instead of ten (migration 1260), so it recovers about four minutes after the close. The ten-minute wait coincided with `OpenGeniSessionRecoveryBacklogStale` (ten minutes past due), so a normal self-repair paged. The windows are exported as `QUIESCENCE_REPAIR_CLOSE_GRACE_SECONDS` and `QUIESCENCE_REPAIR_WAKE_QUIET_SECONDS`, and a test keeps the alert clearly longer than the worst-case repair.
- 96443c4: Recording audio is put on its timeline in bounded memory. The timeline filter filled each hole in a track's timestamps with silence in a single step and held that whole stretch in memory, so a few-kilobyte chunk whose packets claimed a much later timestamp could make ffmpeg allocate gigabytes. Each run's packet timestamps are now read first, by a stream copy that never decodes; the run is then decoded plainly and put back on its timestamps while it streams to the encoder, with silence written in fixed-size pieces, so memory no longer depends on how long a hole is. No hole is too long: a browser track whose audio source stops or is suspended leaves a hole as long as the quiet, and such recordings are kept. A run whose timeline, or the audio its packets hold, runs more than five seconds and 1% past what its chunks declared fails as `invalid_audio` before anything is decoded, which is not retried. A file brought in without a known length, such as a WebM or Ogg file a phone cannot measure, may be as long as a recording can be (ten hours). A prepared file that still comes out materially longer than declared also fails as `invalid_audio` instead of being stored.
- 9420c9b: Existing meetings' audio is now converted to the compact kept format too. The recording retention sweep converts a few tracks per run to one Opus file per track and deletes their uploaded pieces, as new meetings already are.
- ba482ea: Archiving a chat no longer silently stops sub-chats that are still in use, and archived chats can be restored. Archive is refused (409 `session_archive_blocked`, blockers of kind `active_sub_chat`) while a sub-chat is running, waiting for input, working on a goal or was messaged by a person in the last 14 days; the refusal names each one with how many, and repeating the request with `confirmActiveSubChats` listing them archives them too. In the web app a notice names them and offers "Archive all". `{ "archived": false }` now restores a chat at any time: within the undo window it is the exact undo, and later the chat and the sub-chats archived with it come back, with content already in long-term storage put back from the verified bundle in the background (`retention.archive.restoring` until done). A restored chat whose running work the Archive stopped is put back to idle and resumed, so it takes new messages again; the turn the Archive cut off reads as interrupted. Archived chats show a "Restore chat" button.
- 6e9af8a: A chat with a repository attached now answers without first waiting for its sandbox.

  Indexing the repository's skills used to be the first workspace operation. On a lazily provisioned managed box, the first model request therefore waited for the box to start, the custom environment setup to run and the repository to clone, even when the turn needed no tool. On staging this took over a minute and a half for a one-word prompt.

  - **Deferred index:** these sessions now leave the repository skills index out of the instructions. Instead, they tell the model which skill folders to check and how to name a skill for `repository_skill_read`.
  - **Workspace preparation:** the workspace is still prepared when a sandbox tool first uses it, exactly as before, and the box create still starts early.
  - **Stable instructions:** the choice holds for the whole session, so the instructions stay the same from turn to turn. Sessions on Connected Machines, or with lazy provisioning off, keep the live index.
  - **Better errors:** a `repository_skill_read` call with an unknown identifier now lists the identifiers that exist, names skipped skill folders and why, or says the folders could not be read. A failed discovery is retried on the next call instead of being remembered for the rest of the run.
  - **Accurate startup metrics:** repository skill discovery that starts after the first model request is no longer counted as model-preparation startup.
  - **API:** `buildAgent` accepts `deferRepositorySkillIndex`, and `workspaceSkills` accepts `{ deferred: true }`. A deferred index never touches the sandbox session.

- 23e280b: A workspace machine the agent damaged no longer fails every later turn during platform setup. Before, when a step of the setup that runs at the start of every turn failed because of the box itself (for example `/workspace` was full, or `/workspace/.opengeni` had been replaced by a file), the turn stopped before the model ran, and because the box's saved copy kept that state, every later turn stopped the same way. Now the run credential files, the Codemode client and token, repository setup, Azure CLI sign-in and the document tools check fail softly when the cause is the box's own state (no space, a used-up quota, a read-only file system, a blocked path or denied permission reported by a file operation, or a setup command that exited with an error): the turn starts, and the model gets one short notice naming what failed, the cause and what to do, for example "No space left on the workspace machine's disk. Free space in /workspace or /tmp …; then they are installed again at the start of the next turn". The notice is added to the turn's input before the model runs, including when the worker started setup before the input was ready; only when the workspace machine is set up lazily by the first tool call does it follow the next shell command's result, through the same setup notices as a repository folder moved aside. A setup command's failure is read from the command's own exit and output, never from words in an unrelated error, and a repository or Azure sign-in failure tells the model to run git or `az login` itself to see the error. Setup still fails as before when the attempt was cancelled, the machine agent did not answer, the machine cannot start programs (including a Modal box whose `/bin/sh` is gone), a setup command timed out, or the cause is not recognised, so the existing recovery for those keeps working.
- b1b8f58: A scheduled task created over the API can now choose the Opengeni tools and permissions of the chats it starts, as on session create: `agentConfig.firstPartyMcpTools` and `agentConfig.firstPartyMcpPermissions` (tools within the deployment's allowed set, permissions the creating credential holds). They are stored as the task's creator selection, set once at creation (an update that names them is refused) and never on an existing-chat task. Before, these fields were dropped and every run got the full default tool list. Tasks that don't name them keep following the defaults. The schedule tools agents use are unchanged: an agent's task keeps its own chat's selection. A run of an ownerless task (created by a key or service, not as a person) is no longer offered `notify_user`, `notification_withdraw`, `inbox_tidy` or `call_user`, since nobody could receive them, and its chat keeps that exact tool list. Owned tasks' runs still notify their owner.
- 9c65c34: A session no longer stays stuck when its turn worker goes away in the middle of a tool call. Before, only owned-box setup that a shutting-down worker left open was settled, so a file write, editor change, command or stdin request cut off by a worker restart kept `reconcileSessionAttemptQuiescence` answering `pending` on every wake, and neither the interrupted turn nor queued messages ever ran. Once Temporal proves the attempt's activity settled and the turn worker's process-exit deadline has passed since its `worker_shutdown` closure or its worker-death closure (`lease_lost_recoverable`, or `failed` after the redispatch limit), every one of the attempt's own requests that has no holder and no retained process is settled `rejected` (never replayed), and the session is woken so the interrupted turn resumes or the next input runs. Pause, Steer, cancellation, other closures, retained commands and setup with a recorded-unknown start keep their gate.
- 5b15f1a: A Skill an agent saves for review now says plainly in the chat that it isn't in use yet. The collapsed "Review <name>" row is now a compact bar: the Skill's name, "New Skill · Not active until approved" (or "Skill update · Not applied until approved", or "Delete Skill · Can't be undone once approved") and inline Decline and Approve buttons. Clicking the name shows its description and files. Decline rejects the exact revision, as Knowledge > Review's Reject does, so the proposal leaves the chat and agents never use it. Approving or declining shows a one-line confirmation ("Approved · Agents can use it from your next message", or "Declined · Agents won't use it" or "Declined · The current version stays") that stays until the next turn and keeps focus on the card when the clicked button goes away. People who can't approve see no actions. The skill_save, skill_publish and skill_install descriptions and the skill-management Skill now tell agents that a Skill or change pending approval has no effect until someone who can manage it approves it, in Knowledge > Review or from its card in the chat where one is shown (an edited Skill keeps its current version until then), and to say so in their reply. The Skill tool descriptions, including skill_remove's, now name the review tab "Review", as the app does, not "Needs review".
- 54e9620: Files from a private Slack session now belong only to the person it belongs to. A bot DM or private handoff session was already visible only to its owner, but the images they attached to it and the files and screenshots its agent produced were ordinary workspace files that other members could list and download. Images imported from a private Slack interaction and files produced by agents in a session whose root a private Slack interaction owns now get that person as their private owner, as in an Only-me session; the Knowledge learning destination is unchanged. The session screenshot routes (`/sessions/:sessionId/artifacts/:artifactId` and its `/content`) now apply session read authorization to every caller, not only agent attempts, and answer a session the caller may not read like a missing artifact. Files created before this change keep their existing audience.
- 04d36ce: A configured agent is sent `goal_resume` and its prompt sentence only once its session has a goal (in any state, so pausing or resuming never changes the tool list); the effective-tools projection follows the same rule. The "Images and video" guidance is left out when no image or video tool is attached, and the blocked-tool sentence mentions a setup card only when the agent has a capability that can show one.
- bd6e642: The Helm chart's streaming p99 alerts (`OpenGeniEventAppendLatencyHigh`, `OpenGeniEventAppendLatencyCritical` and `OpenGeniEventPublishLatencyHigh`) now need at least 100 observations in their window before they can fire (`observability.prometheusRule.sessionEventMinSamples`, default 100), like the chart's other latency alerts. Below 100 observations a p99 is just the slowest single observation, so one or two slow writes on a quiet deployment could page as an outage. `OpenGeniModelProviderTtftRegression` is now suppressed only when the pre-dispatch latency condition holds with its own minimum request count, so a single slow pre-dispatch request no longer hides a provider regression. Promtool tests cover both.
- 2cc86fe: One `tool_search` now loads every tool the decision model judges the search needs, whatever its `limit`. Before, the model's picks were cut to `limit`, so an agent that asked for four things with `limit: 2` got two of them, and the model was told to choose the smallest set and leave out prerequisites, so "create a checklist from a template" loaded the create tool but not the template lister. The model now answers one question per candidate: will the agent need it to do what the query asks, including a tool a chosen tool needs called first, for example to get an id it requires. `limit` bounds only keyword-only results and the suggestions listed by name.

  Selection fallbacks: a selection still unanswered after 2.5 s sends one identical request beside it (the first answer wins, the other is cancelled), and the deadline is 8 s instead of 5 s. Fallbacks were almost all the old 5 s deadline cutting off slow decision calls. A fallback is now counted in `opengeni_tool_search_selection_fallbacks_total` by reason (`deadline`, `rate_limited`, `provider_error`, `request_failed`, `invalid_answer`) and logged with its time and attempts; before, its cause was discarded.

- c8f15a3: A connector configured for a chat that runs a turn without its tools now tells the agent which connector it is and why, so the agent can tell the person accurately instead of guessing. Before, a connector whose account was not accepted with the turn (for example a person's own sign-in that was not yet usable in the workspace after a membership change) was dropped without a word: its tools were missing from tool search and tool lists and nothing said so. A workspace default or a scheduled run's connector missing from the turn's registry vanished the same way. The turn's own input now carries one notice that names each such connector with a plain reason (not available in this workspace, no signed-in account for this turn, account setup changed, or an unsupported sign-in) and what the person can do. Tool search and tool listing report the same connectors in `unavailableSources`, and a connector whose setup was refused a credential at run time now says why (for example an expired sign-in, or a personal sign-in not usable in this workspace) instead of a bare HTTP 401. The notice replaces the earlier id-only "disconnected or no longer registered" text, is part of the current turn's input and never changes text an earlier request sent. Connectors the agent configuration excludes are not reported.
- e21c926: Agents get each waiting rule once, which costs about 450 fewer o200k tokens on every model call of a session that has `wait_for_input`. The `wait_for_input` description now opens with when not to use it (only waiting for the person's answer: reply and end the turn) and is the one place that explains `reply`, the deadline that persists across a question asked during a wait, the timeout minimum, and what starts the next turn; it no longer names goals, child sessions, Steer, Codemode or session tools a session may not have. Its `reply` field no longer invites agents to omit it; the description says when it is needed. The system prompt keeps only when to end a turn on a wait, and its other waiting guidance still follows the features the session has. Idempotency keys that agents make up for `wait_for_input`, goal updates and progress, and session messages, pauses, resumes, Steers and human-input answers now accept any 8-4-4-4-12 hex UUID, as their `format: "uuid"` says, instead of refusing keys without RFC version and variant digits; Opengeni's own tools no longer show the model the regular expression that only repeats that format. Wake behaviour and the reply guard are unchanged.
- cf9358a: A chat's own compute box is now called its workspace machine in its fault copy and turn-setup note, matching the rest of the app. Its machine-protocol faults start with "[workspace machine]" instead of "[cloud computer]" (for example "[workspace machine] this chat's workspace machine stopped answering; it is most likely restarting"), and the turn-setup clock and DNS note starts with "[Opengeni checked this chat's workspace machine before this turn]". `isConnectedMachineOutcomeUnknownOutput` recognizes the new prefix and still recognizes "[cloud computer]" receipts stored in earlier chats. Connected Machine wording is unchanged.
- 60a67e6: A command waiting for a workspace machine that is being saved, replaced or moved now settles as not started instead of "side-effect outcome unknown". This covers, for example, a Modal box replaced because it could not start programs. The model and the person both see "The command was not started because the workspace machine was not ready. Nothing ran, so it is safe to run it again." A command that had already reached the machine keeps the unknown-outcome receipt. The command row in the timeline now shows such a receipt as its sentence instead of raw JSON.
- Updated dependencies [7f1f108]
- Updated dependencies [9bb1b56]
- Updated dependencies [c69598a]
- Updated dependencies [10ee575]
- Updated dependencies [7e92bda]
- Updated dependencies [ee15e95]
- Updated dependencies [71395d6]
- Updated dependencies [8d1edfc]
- Updated dependencies [88de211]
- Updated dependencies [5dabaa2]
- Updated dependencies [80ff42d]
- Updated dependencies [d8e2bbc]
- Updated dependencies [d8e2bbc]
- Updated dependencies [276001c]
- Updated dependencies [336970a]
- Updated dependencies [0e8b3b2]
- Updated dependencies [90b961f]
- Updated dependencies [f12070a]
- Updated dependencies [10b6eb6]
- Updated dependencies [56801f4]
- Updated dependencies [2a02889]
- Updated dependencies [f21e253]
- Updated dependencies [a505ce8]
- Updated dependencies [9b96f0e]
- Updated dependencies [1ee6ee2]
- Updated dependencies [9ca7447]
- Updated dependencies [dd544c7]
- Updated dependencies [840a780]
- Updated dependencies [9d52126]
- Updated dependencies [2a02889]
- Updated dependencies [a2abf51]
- Updated dependencies [06606ef]
- Updated dependencies [8b01834]
- Updated dependencies [d7252be]
- Updated dependencies [b271f6d]
- Updated dependencies [888aaf5]
- Updated dependencies [0921bad]
- Updated dependencies [b631728]
- Updated dependencies [2553094]
- Updated dependencies [217bd09]
- Updated dependencies [8a8864c]
- Updated dependencies [b05587f]
- Updated dependencies [3345899]
- Updated dependencies [b5d8da2]
- Updated dependencies [11550b6]
- Updated dependencies [f9f18f9]
- Updated dependencies [aa5b122]
- Updated dependencies [5853742]
- Updated dependencies [692d4d8]
- Updated dependencies [c016ff1]
- Updated dependencies [d96bc4d]
- Updated dependencies [f45c58f]
- Updated dependencies [ca69414]
- Updated dependencies [2a02889]
- Updated dependencies [9a7e698]
- Updated dependencies [9ea4868]
- Updated dependencies [bb33f35]
- Updated dependencies [a31cd5d]
- Updated dependencies [650e54a]
- Updated dependencies [432bccf]
- Updated dependencies [d48ab91]
- Updated dependencies [7ab60df]
- Updated dependencies [a0b081b]
- Updated dependencies [e10e748]
- Updated dependencies [1b8dc89]
- Updated dependencies [7d86f8b]
- Updated dependencies [3f64150]
- Updated dependencies [486e0bf]
- Updated dependencies [c663db0]
- Updated dependencies [c8c10a8]
- Updated dependencies [cd349e6]
- Updated dependencies [386586f]
- Updated dependencies [9420c9b]
- Updated dependencies [99e117e]
- Updated dependencies [ba482ea]
- Updated dependencies [6abf872]
- Updated dependencies [6e9af8a]
- Updated dependencies [33fa324]
- Updated dependencies [23e280b]
- Updated dependencies [b1b8f58]
- Updated dependencies [6d81049]
- Updated dependencies [9c65c34]
- Updated dependencies [52302ae]
- Updated dependencies [5b15f1a]
- Updated dependencies [57748cf]
- Updated dependencies [54e9620]
- Updated dependencies [04d36ce]
- Updated dependencies [1a207de]
- Updated dependencies [3ef0bd4]
- Updated dependencies [84647c6]
- Updated dependencies [0b91aac]
- Updated dependencies [a531446]
- Updated dependencies [3b81d9b]
- Updated dependencies [d355388]
- Updated dependencies [de1210c]
- Updated dependencies [d8e2bbc]
- Updated dependencies [2495d3e]
- Updated dependencies [2cc86fe]
- Updated dependencies [547c03e]
- Updated dependencies [c8f15a3]
- Updated dependencies [b9523c1]
- Updated dependencies [e21c926]
- Updated dependencies [cf9358a]
- Updated dependencies [60a67e6]
- Updated dependencies [b1e049b]
  - @opengeni/runtime@6.11.0
  - @opengeni/contracts@6.11.0
  - @opengeni/db@6.11.0
  - @opengeni/sdk@6.11.0
  - @opengeni/codemode@6.11.0
  - @opengeni/core@6.11.0
  - @opengeni/config@6.11.0
  - @opengeni/github@6.11.0
  - @opengeni/codex@6.11.0
  - @opengeni/observability@6.11.0
  - @opengeni/capabilities@6.11.0
  - @opengeni/documents@6.11.0
  - @opengeni/tool-gateway@6.11.0
  - @opengeni/xai-subscription@6.11.0
  - @opengeni/events@6.11.0
  - @opengeni/interaction@6.11.0
  - @opengeni/storage@6.11.0
  - @opengeni/vaults@6.11.0
  - @opengeni/vaults-bitwarden@6.11.0
  - @opengeni/vaults-keeper@6.11.0
  - @opengeni/vaults-onepassword@6.11.0
  - @opengeni/vaults-protonpass@6.11.0
  - @opengeni/agent-proto@6.11.0
  - @opengeni/decisions@6.11.0
  - @opengeni/jev@6.11.0
  - @opengeni/network@6.11.0
  - @opengeni/subscriptions@6.11.0

## 6.10.0

### Patch Changes

- 14f3221: An approval decided at the very moment a turn paused for it now always resumes the turn. If the decision was saved while the session was still checking what to do next, its wake-up was missed and the turn could wait forever for a decision it already had. The wait now counts wake-ups from before that check, so a decision that lands mid-check triggers one more look. The same applies to a session waiting for provider capacity or retrying a recovering turn: a Pause, Steer or message that lands during that check now takes effect at once instead of at the end of the wait. Sessions already recorded before this change replay as they were; a session that is already stuck this way resumes on its next wake-up, such as a new message.
- 9f0b440: Before each turn on a chat's own cloud computer (a compute box), Opengeni checks the box's clock against the worker's and checks that the box can look up Opengeni's host. A clock more than five minutes off is set to the worker's time. A resolver that cannot look up Opengeni is restored to the name servers the platform gave the box, keeping the replaced file at `/etc/resolv.conf.opengeni-replaced`; a working resolver, a lookup that cannot be judged, or a file that lists only the platform's servers is never changed. A failed check never fails the turn. When setup runs before the first model request, the model gets a short note about what was repaired or is still broken. Connected Machines, Modal and every other backend are never touched.
- 1fd358c: A command that fails because the chat's own cloud computer stopped answering no longer says "[connected machine] the machine is unreachable … the enrolled machine did not respond; it appears offline". It now reads "[cloud computer] the cloud computer this chat runs on stopped answering; it is most likely restarting". A command that never reached the box says nothing ran and to retry; one that was in flight says to check whether it took effect, fully or partly, before re-running it. A box that does not come back after a wake says so, that nothing ran, and to tell the person if a retry fails. Other machine-protocol faults from a cloud computer carry the "[cloud computer]" prefix. Connected Machines keep their existing wording. `isConnectedMachineOutcomeUnknownOutput` also recognizes the cloud computer receipt, so the timeline shows "outcome unknown" for it.
- b032ab0: Drain snapshot failures are now visible. The worker records each settled drain snapshot failure with the lease's consecutive failure count (`opengeni_sandbox_drain_capture_failures_total`, `opengeni_sandbox_drain_capture_consecutive_failures`) and the `/workspace` file count and bytes when a drain snapshot settles (`opengeni_sandbox_workspace_snapshot_files`, `opengeni_sandbox_workspace_snapshot_bytes`; from the archive itself, or one bounded walk after a failed provider snapshot). New alerts fire when one lease's drain snapshot fails a fourth time in a row (`OpenGeniSandboxDrainSnapshotFailing`) and when a sandbox has been stuck draining for over an hour (`OpenGeniSandboxDrainExpiredLong`, critical). When a lost sandbox is restored from an older verified save, every chat sharing it now shows a notice with the save's time; the model's existing discontinuity instruction is unchanged.
- 2e02796: A chat computer whose workspace snapshot takes longer than the drain wait now finishes saving and shuts down, instead of retrying the same snapshot until Modal ends the box after 24 hours. The drain wait (`OPENGENI_SANDBOX_DRAIN_SNAPSHOT_TIMEOUT_MS`, or `OPENGENI_SANDBOX_SNAPSHOT_TIMEOUT_MS`) no longer doubles as Modal's own snapshot deadline: a drain gives the provider `OPENGENI_SANDBOX_DRAIN_PROVIDER_SNAPSHOT_TIMEOUT_MS` (default 10 minutes, and at least twice the wait), and a snapshot still running when the wait ends publishes late under its claim. After a snapshot fails, the next full attempt for the same box waits 30 seconds, doubling up to 10 minutes, and never past the start of the final save window before the provider deadline. Migration 1253 adds the per-lease count of drain snapshot failures since the last successful save that drives this backoff.
- a143aaf: A configured agent no longer gets `wait_for_input` and its waiting guidance only because it can ask a person a question: an answer resumes the paused turn and a new message starts one, so the prompt is the same whether the API or a person started the turn. A configured session with no sandbox, Connected Machine or `run_on` no longer gets the Codemode guidance. The Final answer sentence about reporting web sources needs `webSearch` or `browser`, and "Answer in chat by default" needs `artifacts`. Sessions that have these features keep the same prompt.
- fb37d99: A configured agent now pays only for what it can use on every model call. Under `capabilities: "none"` it gets a neutral introduction unless it shares a workspace, and no tool search when nothing is deferred. A configured session that cannot install the tool router (lazy tool search off for the deployment) no longer gets the Tool discovery guidance. It gets `wait_for_input` and its waiting guidance only when something can resume it (compute, children, goals, schedules, a browser, media, or a person who can answer). It gets no Skill index when it has no Skills. `request_human_input` offers the secret question only with `secrets`, Skill reviews only with Skill management, and parent-agent guidance only in child sessions. Prompt sections about web search, learning, monitoring, design choices with workspace tools and goal audits appear only with their capability. Two new capabilities, `notifications` (notify, withdraw, inbox tidy and call) and `privacyFacts` (`privacy_facts` and its prompt rule), are on under `"all"` and off under `"none"` for a session create request. Sessions stored before keep the tools they had, and saved workspace defaults and schedules that start from `"none"` keep both. The built-in meeting-summary and Site chats turn `privacyFacts` on and, with nothing that could wake them, no longer get `wait_for_input`. Sessions that have a feature get the same prompt as before; outside child sessions `request_human_input` no longer carries its parent-agent guidance. The model-context snapshot for the native Anthropic route now fills its instructions, layers and tools.
- be54294: A chat whose active sandbox is a Connected Machine always starts its turn on that machine. Turn start used to treat a failed read of the chat's route (for example while database connections were re-established after a redeploy) as "no machine", so the turn ran setup, credential seeding and file downloads on the chat's managed cloud box and was then discarded. These reads are now retried briefly and, if they still fail, stop the attempt before any box is touched so it is retried.
- 7fb4b0d: `ogtool` and the Codemode client now say why they cannot reach Opengeni instead of printing only "fetch failed". A broken DNS setup reads "Can't reach Opengeni: DNS lookup for <host> failed (ENOTFOUND). Check /etc/resolv.conf." (other systems are pointed at their DNS settings), and a wrong clock reads "Can't reach Opengeni: TLS certificate not yet valid. This machine's clock says <time>, so it is probably wrong." An expired certificate names both possibilities, the clock or the server. Refused, timed-out, unanswered and closed connections, unreachable networks and certificates that cannot be verified get their own sentence, including a connection lost while reading the answer. When a call was already submitted, the message adds that it may have run and how to check it with `ogtool read <operationId>`. The error is a new `CodemodeConnectionError` that keeps the original error as its `cause`; a failure with an unknown reason, or a caller's own abort, keeps its original error.
- 8acae3d: Repository setup no longer deletes work in a repository folder. It used to wipe and re-clone a folder Git could not read (another owner after `chown -R`, a corrupt `.git`, an interrupted clone) or whose `HEAD` was not the pinned commit, which lost uncommitted files and unpushed commits. A folder another user owns is now added to the workspace machine's global `safe.directory` and kept. Any other unreadable or mismatched folder is renamed to `<folder>.opengeni-recovered-<UTC time>`, a fresh clone takes its place, and the model is told where the moved copy is (in the turn's input, or with the next tool result when the workspace machine starts on demand). A pinned clone records the commit it materialized, so the agent's own commits and branches stay in place until the pin changes. The `repository-clone` completed event lists each move in `recoveredRepositories`.
- 783d955: Repository skill discovery no longer fails a turn when the workspace answers but its skill folders cannot be used (for example a permission error on Modal, a Connected Machine refusal, or too many skill folders). The turn starts without repository skills and the model sees a short notice naming the reason. Box, route, fence, transport, cancellation and unrecognized errors still reach the turn's existing recovery. An absent `.agents/skills` or `.claude/skills` folder now records `outcome="not_found"` instead of `failed` in `opengeni_sandbox_setup_operation_duration_seconds`, and failed discovery is counted by error class in `opengeni_repository_skill_discovery_failures_total`.
- 6674146: A sandbox that can no longer start programs now gets a short, actionable message instead of a raw script. Before, when a machine's `/dev/null` had been removed (for example by a command that ran `rm -rf /dev/null` as root), every command failed with "not found: spawn or apply execution containment for …" followed by the whole command text, such as the Codemode client install script, and the chat stopped with that text as its error. Now the error names only the program that was started (the machine agent quotes it), never the command text, and tool output says the machine could not start the program and what to try. When the machine itself can't start programs (its `/dev/null` is gone), a compute sandbox is restarted from its disk once per turn (files are kept, running programs stop). The restarted turn continues, shown as "Workspace machine restarted". The box is checked first: unless a trivial program also fails to start, it is not restarted (another session sharing it may have restarted it already), and the turn retries as an ordinary sandbox wait; one missing program, or brief memory or process pressure on a machine other sessions may share, never restarts anything; if it still cannot start programs, or on a Connected Machine, the turn stops with a message that says what to do. The machine agent also keeps starting programs when `/dev/null` is gone: it keeps the null device open from startup and, running as root on Linux, puts a missing or replaced `/dev/null` back. Compute's control service gains `POST /v1/sandboxes/{id}/restart`, which boots a sandbox afresh from its disk keeping its files and shape.
- 3b162f4: A turn paused or cancelled while a platform setup command runs no longer stalls its finalization. The setup command's registered shell kept the turn's cancellation signal on the reads the writer drain uses to prove the command exited, so after the cancel every proof read was refused, and a command that had already exited on its own could never be proven settled; the drain now reads without that signal, as it does for ordinary shells. A worker contained by a stalled finalizer now stops cleanly once every other in-flight turn has settled or checkpointed, instead of running into the Temporal SDK force stop, whose native worker finalization fails with "Worker still in use" while the stalled activity keeps its poll open, and exiting non-zero. Each containment request is a hold the finalizer releases if its stage recovers, so a worker never stops under a live turn. `CodemodeClient` treats `agent_attempt_caller_stale` as permanent for that bearer: later requests with the same bearer, from any client in the process, fail locally with the same non-retryable refusal instead of reaching the API again, while a renewed bearer is tried normally (`isCodemodeCallerStaleError`).
- 0ac2ae9: A model provider error that arrives without an HTTP status and asks to retry, such as an OpenAI-compatible server reporting "model returned malformed tool_call output; please retry" in the middle of a streamed response, now recovers the same turn within the usual provider recovery budget instead of failing the turn on the first bad generation. A real 4xx status still fails the turn as a request fault.
- 7a5607c: A Steer sent just as a running turn finished a tool call now takes over within moments. The turn checks for a waiting Steer before each model request, and that check runs alongside slower ones; when the Steer arrived while they were still running, the turn could treat its own earlier read as proof that the Steer had been withdrawn, send one more model request that could no longer be cut short, and leave the Steer waiting for that whole extra step (often 10 seconds or more when the step was a long command wait). The turn now reads again before it concludes the Steer is gone, and a restarted Steer watch checks at once instead of at its next 10-second safety recheck.
- 9cf9b58: Refuse connected subscriptions for API-origin work, including scheduled and
  goal continuations, transcription and realtime voice, and skip them when choosing API defaults. Keep app
  subscription use fee-free and own-key billing configuration-driven. Clarify
  paid-plan and API pricing in the billing page, docs and bundled help.
- Updated dependencies [2caf31f]
- Updated dependencies [c9e5547]
- Updated dependencies [9f0b440]
- Updated dependencies [1fd358c]
- Updated dependencies [232e713]
- Updated dependencies [2a27f11]
- Updated dependencies [f96cab4]
- Updated dependencies [25a0452]
- Updated dependencies [681bbac]
- Updated dependencies [b032ab0]
- Updated dependencies [2e02796]
- Updated dependencies [b5a7db4]
- Updated dependencies [168d812]
- Updated dependencies [a143aaf]
- Updated dependencies [fb37d99]
- Updated dependencies [4fc9529]
- Updated dependencies [f619179]
- Updated dependencies [7fb4b0d]
- Updated dependencies [b5201d5]
- Updated dependencies [15763a2]
- Updated dependencies [b089060]
- Updated dependencies [8acae3d]
- Updated dependencies [783d955]
- Updated dependencies [c672cf7]
- Updated dependencies [6674146]
- Updated dependencies [116acad]
- Updated dependencies [e551a50]
- Updated dependencies [3b162f4]
- Updated dependencies [f45ab2f]
- Updated dependencies [9cf9b58]
- Updated dependencies [f0d27b2]
- Updated dependencies [d717b72]
- Updated dependencies [3cb57d8]
- Updated dependencies [2c39231]
  - @opengeni/db@6.10.0
  - @opengeni/contracts@6.10.0
  - @opengeni/sdk@6.10.0
  - @opengeni/config@6.10.0
  - @opengeni/runtime@6.10.0
  - @opengeni/codex@6.10.0
  - @opengeni/observability@6.10.0
  - @opengeni/capabilities@6.10.0
  - @opengeni/core@6.10.0
  - @opengeni/codemode@6.10.0
  - @opengeni/network@6.10.0
  - @opengeni/documents@6.10.0
  - @opengeni/tool-gateway@6.10.0
  - @opengeni/events@6.10.0
  - @opengeni/github@6.10.0
  - @opengeni/interaction@6.10.0
  - @opengeni/storage@6.10.0
  - @opengeni/vaults@6.10.0
  - @opengeni/vaults-bitwarden@6.10.0
  - @opengeni/vaults-keeper@6.10.0
  - @opengeni/vaults-onepassword@6.10.0
  - @opengeni/vaults-protonpass@6.10.0
  - @opengeni/xai-subscription@6.10.0
  - @opengeni/agent-proto@6.10.0
  - @opengeni/decisions@6.10.0
  - @opengeni/jev@6.10.0
  - @opengeni/subscriptions@6.10.0

## 6.9.0

### Patch Changes

- fdc2747: A chat no longer stays stuck when its worker crashes during shutdown while the sandbox is still being set up. Once the worker's shutdown exit deadline (about two minutes by default) has passed and Temporal shows the closed attempt's activity has settled, the unfinished setup step is settled, so the recovery, a waiting Steer or the next message runs within minutes. Pause, Steer and cancellation, a setup whose start outcome is recorded unknown, and model commands keep their existing protection.
- 0037e79: Sandbox environments start from a prebuilt image again after a platform release: a turn that finds its version's image built on an older base starts one background rebuild on the current base, and re-verifying a version no longer fails because an earlier verification left its lease behind.
- Updated dependencies [ff8b164]
- Updated dependencies [f1c6437]
- Updated dependencies [8572155]
- Updated dependencies [54bf495]
  - @opengeni/db@6.9.0
  - @opengeni/sdk@6.9.0
  - @opengeni/runtime@6.9.0
  - @opengeni/contracts@6.9.0
  - @opengeni/core@6.9.0
  - @opengeni/documents@6.9.0
  - @opengeni/events@6.9.0
  - @opengeni/codemode@6.9.0
  - @opengeni/capabilities@6.9.0
  - @opengeni/codex@6.9.0
  - @opengeni/config@6.9.0
  - @opengeni/github@6.9.0
  - @opengeni/interaction@6.9.0
  - @opengeni/observability@6.9.0
  - @opengeni/storage@6.9.0
  - @opengeni/tool-gateway@6.9.0
  - @opengeni/vaults@6.9.0
  - @opengeni/vaults-bitwarden@6.9.0
  - @opengeni/vaults-keeper@6.9.0
  - @opengeni/vaults-onepassword@6.9.0
  - @opengeni/vaults-protonpass@6.9.0
  - @opengeni/agent-proto@6.9.0
  - @opengeni/decisions@6.9.0
  - @opengeni/jev@6.9.0
  - @opengeni/network@6.9.0
  - @opengeni/subscriptions@6.9.0
  - @opengeni/xai-subscription@6.9.0

## 6.8.0

### Patch Changes

- 58b04d1: Known-value secret masking no longer rewrites unrelated text. A saved value that is weak (one or two dictionary words, a word with a few digits, a camelCase or snake_case name, a host or an email) is replaced only where it is the credential: alone on its line, as a URL's password, as a whole token that a credential name leads into (`password=…`, `"token": "…"`, `--password …`), after a password option of a program that takes one (`mysql -p…`, `docker login -p …`, `redis-cli -a …`, `ldapsearch -w …`, `curl -u user:…`), in a `.pgpass` line, an XML password element or `IDENTIFIED BY '…'`, printed into a command that reads a password, or as the value under a key that names a credential. File names, paths, imports, identifiers, hosts and URL segments that merely contain the word stay as written. Distinctive values (tokens, keys, random passwords, including random letters, which a letter pair and triple test tells apart from words) are masked everywhere and in every form, as before, and browser typed values and the history scrub still search weak values anywhere. New shape detectors catch Google OAuth client secrets, Hugging Face, SendGrid, Shopify, PyPI, Databricks, DigitalOcean, Linear, Doppler and Atlassian tokens, AWS secret access keys next to their name, and Bearer, token and Basic authorization values. Run-credential and MCP header names still match a credential word anywhere (`PRIVATEKEYPEM`, `AUTHHEADER`), but ordinary words that contain one are set aside, so `GIT_AUTHOR_NAME` and `SESSION_NAME` are no longer treated as secrets. `secret_save` saves a new plain field whose value looks like a secret as concealed and reports it in `fieldNotes`; an explicit `text` kind, and a standard text field such as a login's username, is kept with a note. The item editor offers "Make concealed" under a text field whose value looks secret. `secretValueStrength`, `plainFieldSecretHint`, `credentialNameSaysSecret` and `credentialNameMayHoldSecret` are exported from `@opengeni/contracts`, and the worker counts occurrences in `opengeni_secret_mask_matches_total` (metadata only).
- 15606f6: A turn working on a Connected Machine no longer keeps sending commands to that machine after the chat is moved to its own managed box mid-turn. Every later tool call used to fail with a raw database query error, because the machine's per-operation authority (correctly) refuses a machine that is no longer the chat's active sandbox. The turn now hands off typed to the chat's managed box and continues there in a fresh attempt, as chats that started on a managed box already did. When a Connected Machine authority check is refused, the worker now logs the database's SQLSTATE, its raised reason and the refusing function, so the next such failure is diagnosable from logs. The tool result text the model sees is unchanged.
- 3cd5677: Turns no longer fail because a provider rejects a tool name. Just before each model request is sent (OpenAI Responses including the Codex websocket, Chat Completions and gateways, and Anthropic Messages), every tool name in the request is checked: valid names are sent unchanged, and any other name gets a stable alias used consistently across the tools list, tool choice and history. Calls to an alias are mapped back to the original tool. If a provider still rejects a tool name, the request is resent once with portable names, and later requests to that model alias the rejected name straight away. New metrics count these repairs and resends.
- Updated dependencies [58b04d1]
- Updated dependencies [b0e03f8]
- Updated dependencies [fbb70bc]
- Updated dependencies [15606f6]
- Updated dependencies [3cd5677]
- Updated dependencies [feaecf8]
  - @opengeni/contracts@6.8.0
  - @opengeni/core@6.8.0
  - @opengeni/db@6.8.0
  - @opengeni/runtime@6.8.0
  - @opengeni/sdk@6.8.0
  - @opengeni/codex@6.8.0
  - @opengeni/capabilities@6.8.0
  - @opengeni/codemode@6.8.0
  - @opengeni/config@6.8.0
  - @opengeni/documents@6.8.0
  - @opengeni/events@6.8.0
  - @opengeni/github@6.8.0
  - @opengeni/interaction@6.8.0
  - @opengeni/observability@6.8.0
  - @opengeni/storage@6.8.0
  - @opengeni/tool-gateway@6.8.0
  - @opengeni/vaults@6.8.0
  - @opengeni/vaults-bitwarden@6.8.0
  - @opengeni/vaults-keeper@6.8.0
  - @opengeni/vaults-onepassword@6.8.0
  - @opengeni/vaults-protonpass@6.8.0
  - @opengeni/agent-proto@6.8.0
  - @opengeni/decisions@6.8.0
  - @opengeni/jev@6.8.0
  - @opengeni/network@6.8.0
  - @opengeni/subscriptions@6.8.0
  - @opengeni/xai-subscription@6.8.0

## 6.7.0

### Patch Changes

- c08233e: Background commands that finish while the agent is working now report themselves. Their exit status and the start and end of their output follow the agent's next plain-text tool result (including `apply_patch` edits), and are recorded as read exactly like a terminal `command_read`, so the same result is never delivered again. The agent no longer spends a `command_read` only to learn that a command finished. The `background_command_result` input that wakes a waiting session, or reaches its next turn, now carries the same bounded output, so that turn needs no extra read either. Earlier history never changes, JSON and image tool results are left as they were, and results not delivered during a turn still arrive as ordinary input. The timeline keeps showing each tool's own output. Results only use the room a tool's own output leaves in the model's tool-output budget, and are masked for known secret values. `OPENGENI_EXPERIMENT_CUT_POLLING=false` turns the in-turn delivery off, along with the prompt sentence that tells the agent not to poll.
- 6659742: Agents receive less fixed guidance on every model call: the Codemode guidance is shorter, Knowledge and instruction-saving guidance is left out when that learning is Off for the chat, and how to work with an open browser now comes with the browser_open result instead of its description.
- 6659742: Sessions that cannot create child sessions (their nesting depth has reached its maximum) no longer receive delegation and child-integration guidance in their instructions, about 470 fewer prompt tokens on every model call. The bundled projects Skill is listed only when the session has the project tools.
- 57237db: Your GitHub keeps working past its token's 8-hour lifetime. Opengeni now asks GitHub for a JSON reply when it renews the token. Without that, GitHub answered form-encoded and every renewal failed silently. The connection still showed as connected, while Git and the `github_personal__*` tools failed with "authorization is no longer current" or "credential is unavailable".

  When GitHub refuses a renewal, which it reports as a successful response carrying an error, the connection is now marked as needing a reconnect instead of staying "connected". Temporary GitHub errors, such as `slow_down` or a server error, leave the connection connected and Git and the tools say GitHub is temporarily unavailable. The GitHub settings page shows "needs to reconnect" with a Reconnect button. A Reconnect toast stays until the person acts on it or closes it, and appears once per stale connection. Git and the GitHub tools say the person must reconnect. A repository list that couldn't load no longer reads "0 repos", and a background read that needs nothing from the person no longer shows a toast.

  Disconnecting Your GitHub always works for its owner. If the connection changed while the dialog was open, for example after a reconnect, Opengeni reads it again and disconnects the current one instead of asking the person to refresh.

- cedf9f8: After a chat whose home box starts on demand switches to a machine with another workspace root, the attempt now ends before the next model request and the turn continues on the new machine. Previously the check read the raw home box, saw no route, and every later sandbox call in that attempt was refused as "Not run".
- 1d0386f: A chat no longer stays stuck in "recovering" after a worker shuts down while its sandbox is still being set up. The attempt's writer drain now also settles a setup step that only ever writes through the drained command fence, so the attempt reaches quiescence and the recovery or next turn runs. A turn also no longer fails when the sandbox's machine agent is briefly offline, reconnecting, draining, timed out or replaced during setup: nothing the model asked for has run yet, so the same turn retries after a short delay within the usual recovery limit.
- Updated dependencies [c08233e]
- Updated dependencies [cb37e4d]
- Updated dependencies [0d04cf4]
- Updated dependencies [e764a94]
- Updated dependencies [6659742]
- Updated dependencies [6659742]
- Updated dependencies [a064a2a]
- Updated dependencies [b0736b7]
- Updated dependencies [57237db]
- Updated dependencies [cf35731]
- Updated dependencies [af08d2a]
- Updated dependencies [d7a740f]
- Updated dependencies [4a7da4c]
  - @opengeni/runtime@6.7.0
  - @opengeni/db@6.7.0
  - @opengeni/contracts@6.7.0
  - @opengeni/sdk@6.7.0
  - @opengeni/core@6.7.0
  - @opengeni/subscriptions@6.7.0
  - @opengeni/documents@6.7.0
  - @opengeni/events@6.7.0
  - @opengeni/capabilities@6.7.0
  - @opengeni/codemode@6.7.0
  - @opengeni/codex@6.7.0
  - @opengeni/config@6.7.0
  - @opengeni/github@6.7.0
  - @opengeni/interaction@6.7.0
  - @opengeni/observability@6.7.0
  - @opengeni/storage@6.7.0
  - @opengeni/tool-gateway@6.7.0
  - @opengeni/vaults@6.7.0
  - @opengeni/vaults-bitwarden@6.7.0
  - @opengeni/vaults-keeper@6.7.0
  - @opengeni/vaults-onepassword@6.7.0
  - @opengeni/vaults-protonpass@6.7.0
  - @opengeni/agent-proto@6.7.0
  - @opengeni/decisions@6.7.0
  - @opengeni/jev@6.7.0
  - @opengeni/network@6.7.0
  - @opengeni/xai-subscription@6.7.0

## 6.6.0

### Patch Changes

- 3d82830: Claude Opus 5.5 and Sonnet 5.5 ask for summarized thinking again, so their reasoning shows in the chat timeline instead of only occasional progress notes. A progress note is still told apart from reasoning, by the marker in its signature.
- 09bc485: An agent can now finish a goal and answer in one step: `goal_complete` takes an optional `reply`, and once the completion succeeds that reply ends the turn as its final answer, shown exactly as written. A session created through the API with `unattended: true` and a first message now gets a goal to complete that message unless the request names a goal. Like any goal, it makes the run continue when the agent stops without completing or pausing it, within the deployment's continuation and budget limits, so such runs can take more turns than before; pass `goal: null` to create one without a goal, as before. A keyed retry of such an unattended create now returns the original session instead of a conflict. A task that seems infeasible, missing data or a result the agent cannot verify is no longer by itself a reason to pause a goal: the agent tries the plausible alternatives first and, if it still pauses, names them in the rationale. The goal tools' and `wait_for_input`'s descriptions are shorter.
- 7608f89: A turn whose model provider address answers with a web page (for example a wrong base URL) fails with a plain explanation and the page's title instead of the page's HTML.
- 4930632: When no sandbox can be created or woken because the sandbox fleet has no free capacity (compute's "no host can take it now", or E2B's typed busy error), the turn no longer reports the chat model or its provider as unavailable. It now records `sandbox_capacity_unavailable`, shows "No sandbox capacity is available right now" while the same turn retries about once a minute, and says so again if the retries run out. Other retryable sandbox control service failures record `sandbox_service_unavailable`; refusals that retrying cannot fix record `sandbox_service_refused` and stop. A capacity failure inside a tool call, which previously stopped the turn with raw error text, now retries the same way, unless an uncertain sandbox action in the same failure forbids a replay. Other sandbox provider SDK failures that read as a model provider outage are relabelled as the sandbox service. The person-facing text for these failures never includes the sandbox service's raw message.
- ddd5f50: Speaker detection tells voices apart better on phone and laptop meetings. The worker image now ships 3D-Speaker CAM++ "common advanced", trained on about 200,000 speakers, instead of the VoxCeleb-only CAM++. On real meetings it confuses two voices about half as often (12 instead of 22 percent equal error rate) and attributes fewer words to the wrong person; on AMI it scores the same. WeSpeaker models also get the mean-normalized features they were trained on. Voiceprints learned with the earlier model are kept apart from the new model's, so people need confirming again before they are suggested.
- c0ba1cc: Opengeni now refuses to build a sandbox on the worker or API host (`local` or `docker`) when that is not the deployment's configured default, for existing sessions too. Creating such sessions is already rejected, but sessions stored before that check, and shared-box children inheriting a parent's backend, could still name one. A turn on such a session now fails before any box, repository clone, setup, Rig or hydration hook or credential is prepared, with the terminal, non-retryable code `sandbox_backend_not_served` and a message telling the person to start a new chat. Terminal, files, browser, computer and viewer requests for it get a 409 with the same message. The deployment default is kept in `Settings.deploymentSandboxBackend`, which per-session settings rebinds preserve, so the sandbox client builder applies the same rule to every other caller, whatever is installed on the host. Remote providers and the default backend are unchanged.
- Updated dependencies [01b3fcd]
- Updated dependencies [3d82830]
- Updated dependencies [fb49abf]
- Updated dependencies [074f212]
- Updated dependencies [2c76a2a]
- Updated dependencies [80eb21d]
- Updated dependencies [58a7f9f]
- Updated dependencies [09bc485]
- Updated dependencies [2e72a00]
- Updated dependencies [029497c]
- Updated dependencies [538a433]
- Updated dependencies [4930632]
- Updated dependencies [3cb05f9]
- Updated dependencies [5a26902]
- Updated dependencies [c0ba1cc]
  - @opengeni/runtime@6.6.0
  - @opengeni/config@6.6.0
  - @opengeni/db@6.6.0
  - @opengeni/sdk@6.6.0
  - @opengeni/contracts@6.6.0
  - @opengeni/core@6.6.0
  - @opengeni/documents@6.6.0
  - @opengeni/github@6.6.0
  - @opengeni/storage@6.6.0
  - @opengeni/events@6.6.0
  - @opengeni/codemode@6.6.0
  - @opengeni/capabilities@6.6.0
  - @opengeni/codex@6.6.0
  - @opengeni/interaction@6.6.0
  - @opengeni/observability@6.6.0
  - @opengeni/tool-gateway@6.6.0
  - @opengeni/vaults@6.6.0
  - @opengeni/vaults-bitwarden@6.6.0
  - @opengeni/vaults-keeper@6.6.0
  - @opengeni/vaults-onepassword@6.6.0
  - @opengeni/vaults-protonpass@6.6.0
  - @opengeni/agent-proto@6.6.0
  - @opengeni/decisions@6.6.0
  - @opengeni/jev@6.6.0
  - @opengeni/network@6.6.0
  - @opengeni/subscriptions@6.6.0
  - @opengeni/xai-subscription@6.6.0

## 6.5.1

### Minor Changes

- 3f9ef93: The agent knows both GitHub identities, and the GitHub sheet names them. `github_connect_link` adds a `personal` field for the person's own account ("Your GitHub"): `{ enabled, connected, status, login, repositoryCount, connectUrl, manageUrl }`, with links only for `connections:write` and no token; the App fields are unchanged. `capability_catalog_search` offers a new `api:github-personal` capability ("Your GitHub") when personal OAuth is enabled, and `capability_authorization_request` posts its in-chat card (connect, then choose repos). Agent guidance maps "connect my GitHub" or "do it as me" to Your GitHub and "install the GitHub app" to the Opengeni app. The repositories prompt lists each mounted GitHub repository's identity (as the person, with their login, or as the Opengeni app) and says that `gh` and raw API calls do not act as the person. The GitHub sheet shows two sections, "Your GitHub" and "Opengeni app", each with one action; the header's "Connect another account" is gone, and the repository chooser opens right after connecting. New exports: `PERSONAL_GITHUB_CAPABILITY_ID`, `PERSONAL_GITHUB_SETUP_QUERY_VALUE` and `personalGitHubSetupPath` in `@opengeni/contracts/personal-github`; `AgentPromptRepositoryIdentity`, `repositoryIdentitiesFor` and the `personalGitHubLogin` build option in `@opengeni/runtime`; and `IntegrationSection` with `IntegrationViewModel.sections` in `@opengeni/react`.

### Patch Changes

- ab9d32d: Drain completed tool events before context compaction so successful tools do not remain unfinished in the chat timeline.
- ebfd447: A value that JSON cannot carry (a symbol key, a function, a bigint, a cycle, a class instance such as a Response, Headers, AbortSignal or Error) no longer fails a turn where it is stored or sent. Every protocol JSON boundary (history, tool receipts, run events, approvals, MCP results and custom data, the sandbox envelope) and the database's canonical JSON encoder now convert or drop such a value as `JSON.stringify` would and log the paths and kinds they changed, never the values. A `JSON.stringify` refusal from any other serializer ends the turn with the same clear, recoverable failure instead of stopping the chat.
- 468e8c3: A meeting's transcript can be told how many people spoke. `transcription.speakers` (1 to 32) on a recording or a transcript re-run makes Opengeni's speaker detection find exactly that many on a recording with one track, and is each track's upper bound when the recording has several. Models with their own diarization get it as their speaker count. The meeting page's "Transcribe again" asks for the "Number of speakers", also for models that rely on Opengeni's speaker detection, and "Wrong number of speakers?" under the speakers list opens it.
- 7f81248: Older images no longer ride along in every model request. When a turn attempt starts, tool-result images older than the newest three are replaced, five at a time, by a short note, one per tool result. For `view_image` the note names the path to view again; for other tools it asks for a fresh screenshot or observation instead of repeating an action. The model keeps three to seven recent images with their pixels when an attempt starts, plus any it adds during the attempt. The note is fixed for the whole attempt and the omitted set only grows, so the provider's prompt cache stays valid between batches. Stored history is unchanged, omitted images are not read from storage, and user attachments and native `computer_call_result` screenshots are not affected.
- 1aa4b2d: When a protocol JSON boundary refuses a value a turn prepared (such as "Protocol JSON value at $ cannot contain symbol keys"), the turn now ends with a clear message and the chat takes the next message, instead of the chat stopping with a Retry that fails the same way. A goal does not keep continuing into the same refusal, and a turn whose completed work cannot be saved still stops the chat. As hardening, the history identity check also leaves out request-local marks below the top level of an item.
- c314c95: A meeting transcript retried after its worker was lost no longer pays the provider again for audio it already transcribed. Each piece of a track is kept with its version as soon as the provider answers (before a text-only model's words are placed), keyed by the model, options, piece and a hash of the audio, and a retry reuses it. Kept pieces are removed when the version completes or fails (migration 1227).
- 707c444: Creating a session now fails with a clear 422 when it asks for a sandbox backend the deployment does not serve. Previously any `sandboxBackend` value was accepted, so on a cloud deployment an agent's `session_create`, a REST/SDK create or a schedule could ask for `local` and get a box that ran as processes on the worker host. A deployment serves its configured default backend, `none`, `selfhosted` when Connected Machines are enabled, and any provider whose credentials are configured; `local` and `docker` only as the default. Forks of a session on an unserved backend are refused too. Schedules are checked when saved and again when a run is admitted, and `session_create` advertises only the served backends. A keyed retry of an already-created session still returns it. Shared children, Connected Machine targets and `new` boxes on a served backend are unchanged.
- f866a11: Schedules that start a new chat per run and were saved before the secret permission names were unified run again. Every run of such a schedule was refused with `scheduled_run_authority_proof_rejected`, because its chat stored the current permission names while the run still named the retired ones. A run now names the same canonical permissions as the chat it creates.
- ce4921e: Recover the same turn when a shared sandbox creator outlasts a sibling's warming wait, preserving the elected owner and crash recovery instead of terminally failing waiting sessions.
- Updated dependencies [4e4f77e]
- Updated dependencies [e797d94]
- Updated dependencies [4b67778]
- Updated dependencies [7de2adf]
- Updated dependencies [89eabf0]
- Updated dependencies [b1f7c2c]
- Updated dependencies [f1998df]
- Updated dependencies [564efe9]
- Updated dependencies [ab9d32d]
- Updated dependencies [6bdd4d0]
- Updated dependencies [89eabf0]
- Updated dependencies [3f9ef93]
- Updated dependencies [02e68d1]
- Updated dependencies [8a5a03a]
- Updated dependencies [ebfd447]
- Updated dependencies [7a9c492]
- Updated dependencies [468e8c3]
- Updated dependencies [d5ce7de]
- Updated dependencies [e4484f1]
- Updated dependencies [7f3d037]
- Updated dependencies [c649c2e]
- Updated dependencies [f4f82c0]
- Updated dependencies [317fb4d]
- Updated dependencies [033cd63]
- Updated dependencies [05ce0d6]
- Updated dependencies [b18bd6c]
- Updated dependencies [83ccc2b]
- Updated dependencies [da9b7e5]
- Updated dependencies [0f7f559]
- Updated dependencies [0f7f559]
- Updated dependencies [de8fc61]
- Updated dependencies [dd7759c]
- Updated dependencies [70c726c]
- Updated dependencies [a8d1310]
- Updated dependencies [7b0f510]
- Updated dependencies [1aa4b2d]
- Updated dependencies [c314c95]
- Updated dependencies [707c444]
- Updated dependencies [6099e32]
- Updated dependencies [27ac6cd]
- Updated dependencies [f866a11]
- Updated dependencies [a6f7072]
- Updated dependencies [4682263]
- Updated dependencies [52c8c3b]
- Updated dependencies [52c8c3b]
- Updated dependencies [52c8c3b]
- Updated dependencies [abb4af1]
- Updated dependencies [86e35f1]
- Updated dependencies [0f7f559]
  - @opengeni/db@6.5.0
  - @opengeni/core@6.5.0
  - @opengeni/capabilities@6.5.0
  - @opengeni/runtime@6.5.0
  - @opengeni/contracts@6.5.0
  - @opengeni/config@6.5.0
  - @opengeni/sdk@6.5.0
  - @opengeni/subscriptions@6.5.0
  - @opengeni/documents@6.5.0
  - @opengeni/events@6.5.0
  - @opengeni/codemode@6.5.0
  - @opengeni/codex@6.5.0
  - @opengeni/github@6.5.0
  - @opengeni/interaction@6.5.0
  - @opengeni/observability@6.5.0
  - @opengeni/storage@6.5.0
  - @opengeni/tool-gateway@6.5.0
  - @opengeni/vaults@6.5.0
  - @opengeni/vaults-bitwarden@6.5.0
  - @opengeni/vaults-keeper@6.5.0
  - @opengeni/vaults-onepassword@6.5.0
  - @opengeni/vaults-protonpass@6.5.0
  - @opengeni/agent-proto@6.5.0
  - @opengeni/decisions@6.5.0
  - @opengeni/jev@6.5.0
  - @opengeni/network@6.5.0
  - @opengeni/xai-subscription@6.5.0

## 6.4.0

### Minor Changes

- cdb9d27: Agents answer privacy, retention, training and "where does it run" questions from server facts. The new always-visible `privacy_facts` tool reports the chat's model, provider route and how it is paid for, the route's declared region, whether the workspace is EU-only, the provider's training, retention and processing location from one reviewed table with source links and the date checked, Opengeni's own retention facts, where the deployment hosts app data and where this chat's sandbox runs, and the deployment's privacy policy, subprocessor list, terms and support contact. New optional settings `OPENGENI_DATA_HOSTING_LOCATION` and `OPENGENI_LEGAL_SUBPROCESSORS_URL` declare the hosting and subprocessor list; unset, they are reported as unknown and the agent is pointed to the privacy policy. Unknowns are stated as unknown. The operational contract tells agents to call it for these questions and answer only from it.
- 237329e: A schedule runs as its owner, so its owner's own (personal) Connected Machine can now run it whoever can see it: Workspace schedules included, not only Only me ones. Picking the machine on the schedule is the consent; following a workspace default that is a personal machine is still refused. Each run's chat gets the schedule's audience and a grant for that chat alone, and other people's messages in a shared run chat wait for the owner, as in any chat on a personal machine. Nobody else's schedule can use the machine.

  Create and update no longer refuse a Workspace schedule on the owner's machine, and widening such a schedule to Workspace is allowed. The schedule form offers your own machines whatever the schedule's audience. When a machine becomes someone's Only me machine, that person's schedules on it keep running unchanged; before, their Workspace schedules there became Only me or paused. Everyone else's still pause. The audience preview no longer produces the `make_only_me` action, and `summary.schedulesMadeOnlyMe` is always 0.

### Patch Changes

- 3d34521: Speaker detection no longer splits one voice into many speakers on room
  recordings. After clustering, speakers whose average voices nearly match are
  joined. A one-hour in-room meeting that showed 16 speakers now shows 3, and
  the AMI reference meetings ES2004a and EN2002a still find all 4 of 4 speakers
  with unchanged error rates.
- d82064d: Meeting transcription no longer pays to transcribe silence. Before sending a
  track, the worker finds its quiet stretches (below -55 dBFS for at least
  20 seconds). A track that is silent throughout, like the computer's audio in
  a room meeting, is not sent at all. When our own diarizer tells the speakers
  apart, or the model doesn't, only the stretches with sound are sent, each
  with a second of margin. A model's own speakers don't carry across pieces, so
  a track that relies on them is still sent whole. The transcript's provider
  cost counts only the audio sent, and the new
  `opengeni_recording_sent_audio_seconds_total` counter and the
  `sentAudioSeconds` log field show it. `@opengeni/core` exports
  `planRecordingSoundPieces`.
- 8a7d1c8: Provider-hosted web search and OpenAI hosted image generation now cost credit on turns whose model Opengeni pays for while credit billing is active (one check point, `paidHostedToolsChargeCredits`). Such a turn gets Opengeni's billed `web_search`/`web_fetch` tools instead of hosted search whenever a search provider is configured. Without one, the hosted searches each response reports (Claude's count, and now OpenAI `web_search_call` items) are charged at $10 per 1,000 plus the 5% web-search margin, as a separate, idempotent web-search debit per response, including a response that reported no token usage. Gateway-reported costs already include search and are not charged again. OpenAI hosted image generation on the deployment's own key is no longer offered on those turns. They use the priced Gateway image tool, so they have no image tool unless the managed Gateway image credential or a workspace Gateway key is configured.

  Paid tools on those turns are paid like other app tools: plan credit first (the Free plan's monthly credit included, whatever models its scope lists), then grants that list the turn's model, then general credit. The new tool credit usage (`toolCreditUsage`) applies to Gateway images too, so Free plan credit now pays for them on any model. These debits keep the turn's billing origin, so API work pays from credits only. Turns on the user's own keys or subscriptions, free models, billing-off deployments and legacy billing accounts (`OPENGENI_BILLING_LEGACY_ACCOUNT_IDS`, CloudGeni's host account by default) are unchanged. `OPENGENI_PAID_HOSTED_TOOLS_CREDIT_BILLING=false` (default `true`) turns the new charges off and restores free hosted search and images on every turn.

- bafcf53: A meeting or dictation whose processing is cut off by the worker stopping (a deploy or a lost pod) is retried on another worker instead of failing. ffmpeg or the speaker models killed by a signal, ffmpeg's "received signal" exit, and Temporal's shutdown cancellation are now interruptions, not invalid audio, and an interrupted speaker detection no longer silently falls back to the model's speakers.
- d15a531: Main agent turns on Azure OpenAI and the OpenAI platform now send `store: false`, so the provider no longer keeps each response for 30 days. Compaction and single model calls on Azure are storeless too. Nothing read stored responses back: history is resent in full (WebSocket continuations chain only on the same connection), provider item ids are stripped, and reasoning round-trips encrypted. Operator registry providers, compatible servers and gateways are unchanged. The agent's `privacy_facts` tool now says Opengeni sends `store: false` on the routes that do, and that storage is not turned off for every request on the others.
- cfce969: Integration Knowledge sync is retired. Integrations give agents tools and access; for recurring work, create an ordinary agent schedule that uses the integration's tools.

  - Google Drive and OneDrive no longer offer a "Knowledge source" (`drive-content`) facet. Configuring a `knowledge_source` facet, or browsing or saving a source, returns 410.
  - Creating a schedule with `agentConfig.knowledgeSource`, or changing a saved task's source, returns 410.
  - Saved source tasks (a `knowledge_source_sync` action or `agentConfig.knowledgeSource`) for any provider now read as retired. Fires, manual runs and resume are refused, and queued runs fail with `knowledge_source_sync_retired`. Google Drive and Atlassian tasks keep their existing retirement reasons. You can still read and delete these tasks.
  - The worker no longer contains the source sync workflow, its activities, or the `knowledge_source_fetch` and `knowledge_source_read` attempt tools.
  - New in `@opengeni/contracts/knowledge-source-sync-retirement`: `retiredKnowledgeSourceSyncTask`, `isRetiredKnowledgeSourceSyncTask` and the shared retirement reasons. `isRetiredNativeGoogleDriveTask` and `isRetiredNativeAtlassianTask` are deprecated.
  - Imported Documents, Knowledge entries, source provenance and run history stay readable. Public schemas and SDK types are unchanged, and no data or tables are removed.

- 0082071: A session whose agent may not use secrets no longer tries to save secrets found in tool output into a Task vault it does not have; the values are masked with their marker from the start, without failing vault writes and warnings.
- 3b9a997: Add `POST /v1/workspaces/:workspaceId/sessions/:sessionId/resources/remove` and SDK `removeSessionResources` to remove repositories from a running session and its child sessions, recorded as `session.resources.removed` events. Access through Opengeni-brokered paths and new credential mints ends on the next call: the personal Git broker, the GitHub tools and Git token minting refuse a removed repository, including for running turns, children and goal continuations. Tokens already in a sandbox stay valid until they expire, except that a dedicated token Opengeni's own GitHub App minted is best-effort revoked. The next managed-sandbox turn removes the repository folder and credential binding.

  `Session` gains an optional `removedRepositories` list (migration 1140). A removal lasts until a person attaches the repository again: an agent cannot re-attach it (with a message or a child session, which now returns 403), turns queued earlier leave it out, and child sessions inherit it. Only a person or an API caller can remove repositories. `SessionAuthorizationOperation` gains `"session.resources.write"`; hosts with an exhaustive switch over it must handle the new value.

  In the chat composer, a mounted repository can now be switched off in the repository picker. A confirmation names the repository and warns when its folder has uncommitted or unpushed changes. The SDK `Session` type gains the optional `removedRepositories` field and the `SessionRemovedRepository` type.

- ed0ba73: A short personal Skill, such as a saved standing preference ("always answer in Norwegian"), now applies without an extra model round trip. The Skill index shows the complete instructions of a single-file personal Skill whose body renders in at most 1,024 bytes (counted as JSON-escaped in the index), up to 4,096 bytes in total, in an `instructions` field on its entry, and its descriptor notice line then also explains that field. Larger, multi-file, workspace and organization Skills, and Skills whose frontmatter has no closing line, stay descriptors that the agent reads on demand, and an index without such Skills renders byte for byte as before.

  `SkillCatalogDescriptor` gains an optional `instructions` field, `formatSkillCatalog` applies the per-entry and total bounds and lists shown-in-full entries first, and `skillInstructionsBody` returns a SKILL.md body without its frontmatter, with line endings normalised. `listSkillDescriptors` takes an optional `personalSkillMarkdownMaxBytes` that also returns `personalSkillMarkdown` for small single-file personal Skills.

- 082e479: A session with repositories from more than one GitHub App installation, or with an installation next to your own GitHub, now starts. The built-in GitHub App credential broker echoes the repository binding it minted for, which mixed sessions require.

  Your GitHub's pull request, review and merge tools now get your credential. They were refused as "Personal GitHub credential is unavailable" because the frozen-connection check only knew connectors listed as MCP servers.

- 0118724: Automatic chat titles now use the language the person writes in, and a chat that opens with only a greeting, thanks or small talk is no longer named after the greeting (for example "Casual Greeting"). It stays untitled, so apps keep showing the first message, until a message with a task, question or subject arrives; that message then sets the title.
- Updated dependencies [1f918a4]
- Updated dependencies [106652b]
- Updated dependencies [92f419c]
- Updated dependencies [21d0e30]
- Updated dependencies [1cc48d0]
- Updated dependencies [000c023]
- Updated dependencies [6708419]
- Updated dependencies [940e7aa]
- Updated dependencies [bc5c6d5]
- Updated dependencies [5b3b5d2]
- Updated dependencies [f13df88]
- Updated dependencies [7a9dc90]
- Updated dependencies [b4e780e]
- Updated dependencies [d82064d]
- Updated dependencies [06adef4]
- Updated dependencies [ace882b]
- Updated dependencies [dcb2352]
- Updated dependencies [894121c]
- Updated dependencies [f3e6835]
- Updated dependencies [0b19c29]
- Updated dependencies [b098518]
- Updated dependencies [a853c7a]
- Updated dependencies [a99a7d6]
- Updated dependencies [c2f978b]
- Updated dependencies [c59d7f8]
- Updated dependencies [b3cc70d]
- Updated dependencies [53f851d]
- Updated dependencies [237329e]
- Updated dependencies [8a7d1c8]
- Updated dependencies [bf3cf84]
- Updated dependencies [3c16116]
- Updated dependencies [d55f740]
- Updated dependencies [227e8e6]
- Updated dependencies [5ebed12]
- Updated dependencies [4a48589]
- Updated dependencies [cdb9d27]
- Updated dependencies [0d409a7]
- Updated dependencies [bafcf53]
- Updated dependencies [d15a531]
- Updated dependencies [1e98c19]
- Updated dependencies [cfce969]
- Updated dependencies [df44bd8]
- Updated dependencies [cf9415d]
- Updated dependencies [4bd54f1]
- Updated dependencies [67f4f3e]
- Updated dependencies [3b9a997]
- Updated dependencies [1efa378]
- Updated dependencies [237329e]
- Updated dependencies [ed0ba73]
- Updated dependencies [1adc5d2]
- Updated dependencies [082e479]
- Updated dependencies [e9e5640]
- Updated dependencies [0118724]
- Updated dependencies [1984d0e]
- Updated dependencies [af8a173]
- Updated dependencies [dbfcd1e]
  - @opengeni/contracts@6.4.0
  - @opengeni/db@6.4.0
  - @opengeni/sdk@6.4.0
  - @opengeni/runtime@6.4.0
  - @opengeni/observability@6.4.0
  - @opengeni/config@6.4.0
  - @opengeni/core@6.4.0
  - @opengeni/capabilities@6.4.0
  - @opengeni/documents@6.4.0
  - @opengeni/codemode@6.4.0
  - @opengeni/codex@6.4.0
  - @opengeni/events@6.4.0
  - @opengeni/github@6.4.0
  - @opengeni/interaction@6.4.0
  - @opengeni/storage@6.4.0
  - @opengeni/tool-gateway@6.4.0
  - @opengeni/vaults@6.4.0
  - @opengeni/vaults-bitwarden@6.4.0
  - @opengeni/vaults-keeper@6.4.0
  - @opengeni/vaults-onepassword@6.4.0
  - @opengeni/vaults-protonpass@6.4.0
  - @opengeni/agent-proto@6.4.0
  - @opengeni/decisions@6.4.0
  - @opengeni/jev@6.4.0
  - @opengeni/network@6.4.0
  - @opengeni/subscriptions@6.4.0
  - @opengeni/xai-subscription@6.4.0

## 6.3.1

### Minor Changes

- c35704f: Meetings name themselves. Nobody has to type a name: a meeting started without one is named after the event on its owner's connected Google or Outlook calendar at the time it started, or else, once its notes are written, from what was said (the built-in summary passes a short name to `meeting_notes_save` as the new `title`). A name someone types, at start or by renaming, always wins and is never replaced. Recordings carry `titleSource` (`person`, `calendar`, `conversation`, `app` or `default`; migration 1132 adds it, and existing recordings are `person`), and create requests may pass `titleSource: "app"` for a title the app only guessed, such as the desktop app's "Zoom meeting". The web and phone recorders no longer send a made-up date name, the recorder shows the calendar name once the server has it (`serverTitle` in the upload status), and the meeting page shows the new name when the notes arrive. Private, declined, cancelled and all-day events are never used, and the calendar lookup never holds up capture.

### Patch Changes

- 99159e9: A session can now mix GitHub repositories from several GitHub App installations and from your personal GitHub. Each mounted repository commits as its own identity: the Opengeni app's bot for App repositories, your `users.noreply.github.com` address for repositories used through your GitHub. The worker writes `user.name`/`user.email` into each repository's local git config (marked `opengeni.managedIdentity`; an identity you set yourself is kept) instead of one sandbox-wide `GIT_AUTHOR_*`/`GIT_COMMITTER_*` identity, so a sandbox with both no longer fails setup with "repository resources require different Git commit identities". New sandboxes no longer carry a bot identity in their environment, so the sandbox viewer and terminal create the same environment as the worker and a session with only personal repositories never commits as the bot. Sandboxes created before this change keep their pinned environment; a `git` wrapper written to the per-turn CLI wrapper directory (`$HOME/.opengeni/bin`, ahead of the real git on PATH) runs git without the baked identity when the repository has a managed identity, and passes through otherwise. A deployment-configured `OPENGENI_GIT_AUTHOR_NAME`/`OPENGENI_GIT_AUTHOR_EMAIL` stays the default identity for App and host repositories. `applyGitAuthPointerEnvironment` from `@opengeni/config` ignores its deprecated identity argument; `GitCredentialBindingSeed` in `@opengeni/runtime` gains an optional `identity`.

  The repository picker shows one row per repository. A repository reachable both through the Opengeni app and your GitHub has an "Acts as" choice when selected (you by default when your GitHub can write to it), and repositories from any number of App installations can be selected together with your own. The picker footer is now "GitHub access", with "Your GitHub" (connect, or choose which repositories Opengeni may use) and "Opengeni app" (installations and "Install on another account"). Automations can also select repositories from several installations. `RepositoryContextPickerProps` drops `selectedInstallationId` and gains `personalGitHubManageUrl`; the app context drops `selectedInstallationId`.

- bb16142: Hosted web-search results reach the model as a labelled search record in the user role instead of as the assistant's own message, so models stop imitating them and writing raw search JSON into the chat. The form belongs to the session: new sessions use the record from their first turn, and an existing session switches only once its history no longer holds a search (after compaction or clearing), so no text an earlier request sent changes and prompt caches stay intact. A record never separates a tool call from its result. In every session, a model-written copy is not shown while it streams, and a reply that is only a copy gets the usual nudge for a real final answer.
- Updated dependencies [d5db2de]
- Updated dependencies [d91058a]
- Updated dependencies [b5c112c]
- Updated dependencies [32bc3e9]
- Updated dependencies [c2e0db6]
- Updated dependencies [923c161]
- Updated dependencies [e104fbb]
- Updated dependencies [ced76d5]
- Updated dependencies [40b79c9]
- Updated dependencies [4260008]
- Updated dependencies [d872b12]
- Updated dependencies [64beb77]
- Updated dependencies [d010825]
- Updated dependencies [c35704f]
- Updated dependencies [98542ad]
- Updated dependencies [6bbd24f]
- Updated dependencies [c0b945b]
- Updated dependencies [008d073]
- Updated dependencies [d0295f8]
- Updated dependencies [e8b24d1]
- Updated dependencies [99159e9]
- Updated dependencies [f4ad926]
- Updated dependencies [e53c5ad]
- Updated dependencies [83520e5]
- Updated dependencies [a550481]
- Updated dependencies [278ad58]
- Updated dependencies [59d708c]
- Updated dependencies [79605f2]
- Updated dependencies [af8fb16]
- Updated dependencies [bb16142]
- Updated dependencies [94ba6a2]
- Updated dependencies [3a47d0b]
- Updated dependencies [139a2be]
- Updated dependencies [2c3a01c]
- Updated dependencies [1afdda0]
  - @opengeni/sdk@6.3.0
  - @opengeni/contracts@6.3.0
  - @opengeni/db@6.3.0
  - @opengeni/core@6.3.0
  - @opengeni/config@6.3.0
  - @opengeni/runtime@6.3.0
  - @opengeni/subscriptions@6.3.0
  - @opengeni/codemode@6.3.0
  - @opengeni/capabilities@6.3.0
  - @opengeni/codex@6.3.0
  - @opengeni/documents@6.3.0
  - @opengeni/events@6.3.0
  - @opengeni/github@6.3.0
  - @opengeni/interaction@6.3.0
  - @opengeni/observability@6.3.0
  - @opengeni/storage@6.3.0
  - @opengeni/tool-gateway@6.3.0
  - @opengeni/vaults@6.3.0
  - @opengeni/vaults-bitwarden@6.3.0
  - @opengeni/vaults-keeper@6.3.0
  - @opengeni/vaults-onepassword@6.3.0
  - @opengeni/vaults-protonpass@6.3.0
  - @opengeni/agent-proto@6.3.0
  - @opengeni/decisions@6.3.0
  - @opengeni/jev@6.3.0
  - @opengeni/network@6.3.0
  - @opengeni/xai-subscription@6.3.0

## 6.2.1

### Patch Changes

- Updated dependencies [cbfd911]
- Updated dependencies [7c94b6e]
- Updated dependencies [7af3643]
  - @opengeni/contracts@6.2.0
  - @opengeni/sdk@6.2.0
  - @opengeni/core@6.2.0
  - @opengeni/db@6.2.0
  - @opengeni/config@6.2.0
  - @opengeni/runtime@6.2.0
  - @opengeni/capabilities@6.2.0
  - @opengeni/codemode@6.2.0
  - @opengeni/codex@6.2.0
  - @opengeni/documents@6.2.0
  - @opengeni/events@6.2.0
  - @opengeni/github@6.2.0
  - @opengeni/interaction@6.2.0
  - @opengeni/observability@6.2.0
  - @opengeni/storage@6.2.0
  - @opengeni/tool-gateway@6.2.0
  - @opengeni/vaults@6.2.0
  - @opengeni/vaults-bitwarden@6.2.0
  - @opengeni/vaults-keeper@6.2.0
  - @opengeni/vaults-onepassword@6.2.0
  - @opengeni/vaults-protonpass@6.2.0
  - @opengeni/agent-proto@6.2.0
  - @opengeni/decisions@6.2.0
  - @opengeni/jev@6.2.0
  - @opengeni/network@6.2.0
  - @opengeni/subscriptions@6.2.0
  - @opengeni/xai-subscription@6.2.0

## 6.1.1

### Minor Changes

- 6573dc7: The system instructions and tool list follow how a chat started and never change mid-chat, so earlier requests stay cacheable. A chat that a scheduled task or event trigger starts unattended is told so from its first turn, like a session created with `unattended: true`. When the switch, or a person writing in an automation's chat, makes a turn's attendance differ from how the chat started, that turn's input carries a short note saying so (the unattended guidance, or that a person is now present and can answer). In a chat switched to unattended after it started, a question or hand-off to a person returns at once with a result saying no one will answer.

  Unattended sessions no longer wait on a person anywhere. A call that needs someone's approval under the workspace's tool permissions is refused at once with an error result saying nobody can approve it in an unattended session, in model tool calls and in Codemode, so the agent works around it and lists it as a step left for a person. Nothing is approved and no approval request is opened; permissions stay exactly as configured. Chats that scheduled tasks and event triggers start are unattended by default; a task chooses with `agentConfig.unattended`, and a task that sets `approvalTimeoutSeconds` without it stays attended. A new **Work without me** switch in a chat's Agent tab turns unattended mode on or off from the next turn, through `PUT /v1/workspaces/:workspaceId/sessions/:id/unattended` (SDK `updateSessionUnattended`); session reads include `unattended`. Explicit choices (the switch, the create option, a task's `agentConfig.unattended`) stay; only the automatic default of a scheduled or event-triggered chat ends when a person writes in it from the web app, Slack or a voice call. Interactive sessions are unchanged.

### Patch Changes

- 258accd: Pass the acquired lease identity when creating a clean sandbox for Sandbox Environment verification, so compute-backed verification can start successfully.
- c042f45: A turn reaches its first model request sooner. The startup progress receipts a turn writes while it prepares (credentials ready, preparing tools, tools ready, client ready, preparing the model request) no longer hold up the next startup step: each starts at once in an ordered per-attempt lane, and the model-request audit and every other awaited append or settlement still commit after the receipts issued before them, so the event log keeps the same order. A receipt that cannot be delivered no longer fails the turn; a fenced attempt is still refused by its next awaited append. Model requests are byte-for-byte unchanged.
- Updated dependencies [9552358]
- Updated dependencies [0422c7b]
- Updated dependencies [9f02c05]
- Updated dependencies [6573dc7]
- Updated dependencies [9cf4bc0]
  - @opengeni/core@6.1.0
  - @opengeni/contracts@6.1.0
  - @opengeni/sdk@6.1.0
  - @opengeni/runtime@6.1.0
  - @opengeni/db@6.1.0
  - @opengeni/capabilities@6.1.0
  - @opengeni/codemode@6.1.0
  - @opengeni/codex@6.1.0
  - @opengeni/config@6.1.0
  - @opengeni/documents@6.1.0
  - @opengeni/events@6.1.0
  - @opengeni/github@6.1.0
  - @opengeni/interaction@6.1.0
  - @opengeni/observability@6.1.0
  - @opengeni/storage@6.1.0
  - @opengeni/tool-gateway@6.1.0
  - @opengeni/vaults@6.1.0
  - @opengeni/vaults-bitwarden@6.1.0
  - @opengeni/vaults-keeper@6.1.0
  - @opengeni/vaults-onepassword@6.1.0
  - @opengeni/vaults-protonpass@6.1.0
  - @opengeni/agent-proto@6.1.0
  - @opengeni/decisions@6.1.0
  - @opengeni/jev@6.1.0
  - @opengeni/network@6.1.0
  - @opengeni/subscriptions@6.1.0
  - @opengeni/xai-subscription@6.1.0

## 6.0.2

### Minor Changes

- 449bcae: An MCP server can now ask the person a question in the middle of a tool call (MCP form elicitation, revision 2026-07-28, multi round-trip): a confirmation or a form to fill in. Model calls to third-party MCP servers declare that they can answer forms (form mode only; URL mode is not offered, and a server that asks for a page anyway ends the call with an error result). When the server answers `input_required`, the call pauses as an approval of the same call, the person answers in the approval card (possibly hours later, including in unattended runs), and the call is retried with the answer and the server's byte-exact `requestState`. Declining is sent to the server too (`action: "decline"`), so it can release what it was holding and finish the call its own way; the model then sees the server's result followed by a short note that the person declined. The model never sees the question or the answers. `session.requiresAction` approvals carry a new `elicitation` field (`{ server, round, requests }`); `user.approvalDecision` takes `content` and `elicitationRound`. Approving an approval with `elicitation` requires `elicitationRound` to be the current question's round, and the API checks `content` against the server's form (422 with the reason otherwise), so a stale card or a surface that never showed the question cannot answer a newer one. The question shows on every approval surface: the session card (web and native), the inbox (the question as the title; Allow for a short confirmation, Answer for a form), phone push ("<server> asks: …", opening the app, with no lock-screen actions) and private Slack cards (Allow for a confirmation, a link to answer a form in Opengeni). Connector action records gain `input_round`, so a tool with an Ask policy or saved rule can be asked more than once and answered in a later worker attempt. New exports: the `McpElicitation*` schemas, `MCP_ELICITATION_MAX_ROUNDS` and helpers in `@opengeni/contracts` (also at `@opengeni/contracts/mcp-elicitation`), and their types including `McpElicitationAnswer` in `@opengeni/sdk`; `InboxItem.serverQuestion` (`{ server, kind, round }`); `sendApprovalDecision` accepts `content` and `elicitationRound`; React `ApprovalSurface` renders the question and passes `{ content, elicitationRound }` to `onApprove` as its second argument, and `McpElicitationRequest` is exported from `@opengeni/react/session-ui`; React Native `ApprovalStrip`'s `onDecide` receives the same answer as its third argument; `@opengeni/testing/mcp-elicitation-server` is a fake server for client tests. See `docs/mcp-elicitation.md`.

### Patch Changes

- 073127d: A session parked in `wait_for_input` now resumes as soon as its background command's result is settled, instead of on the wake dispatcher's next 10-second sweep. Terminal background-command settlement returns the wake it commits. Its callers signal the session workflow after commit, concurrently and for at most 5 seconds: a Connected Machine's pushed completion, in-turn, API and reaper retained-process settlement, the selfhosted reaper, and lost or contained sandbox boxes. The dispatcher still delivers any wake a caller could not signal. Local Temporal (`docker compose` and the native dev stack) now serves each task queue from one partition, so queued turns start in the order they were queued. Start an existing local stack with no queued work, or reset its Temporal state, so no backlog is left in the removed partitions.
- 765e264: Compress the managed Codemode client transfer to reduce cold sandbox setup traffic while preserving the exact release digest, installed files, warm verification, and plain staging fallback.
- 36fd213: A dictation's text no longer waits for the worker to store its prepared audio. That copy was only ever used for meeting playback and re-runs, and a dictation is deleted soon after, so writing it put a slow or busy object store between the person and their text. The worker now builds the dictation's audio from its uploaded chunks and transcribes it straight away. Meetings still store their prepared audio as before.
- f249828: Allow operators to configure a registry model's hosted-search context size. Omitted settings preserve the existing SDK default and execution identity. Explicit changes are bound to the model definition so accepted turns cannot silently switch search settings.
- cebc433: Question cards offer "Let the agent decide". On every ordinary question (never a secret, a Skill review or a secret approval; tool approvals stay human-only) one secondary action replaces Skip and settles the request as `{ outcome: "skipped", agentDecides: true }`, accepted even when the request does not allow an ordinary skip. The agent's tool result carries a note to make its own best choice and say in one sentence what it chose, and the settled card reads "You let the agent decide". On a sub-session's question shown in a parent chat, the action instead sends the parent's own agent a message naming the exact request; the card says "Your agent is deciding" and stays answerable, and the message shows what the agent decided once the sub-session's request settles. `HumanInputForm` takes `onLetAgentDecide` and `agentDeciding`, `HumanInputSurface` forwards them, and `humanInputAgentMayDecide` tells which requests qualify.

  A sub-session's blocking question now also wakes a parent whose goal is completed (the goal is not reopened), so the parent agent can answer it before the person has to. Before, such a parent kept the notice unread and the person was the only one asked. Agents are told to answer a child's question from their task context before the person has to, and to do the agent work it asks for (such as starting a reviewer) and then answer. The `request_human_input` description tells a sub-session to message its parent agent, rather than ask the person, when what it needs is agent work.

- 0854386: Deliver file attachments to local sandboxes through verified downloads so adding files to an existing conversation does not fail with a live mount error.
- 37538aa: Meetings get their notes written automatically. When a meeting's transcript is ready, Opengeni starts one chat for the meeting's owner (Only me for an Only me meeting, a workspace chat for a shared one) that writes the notes: an overview, topics, decisions and action items, with speakers and people linked as `speaker:` and `person:` mentions. The chat can only read that one meeting and save its notes, and nobody can widen it later. It runs on the workspace's shared Codex or Claude subscription accounts like other background work, and doesn't start when no subscription account can serve it, so it never spends credits or an API key. It never writes over saved notes and steps aside when the owner has their own automation for ready transcripts. Admins can turn it off with "Write notes after each meeting" in the meeting settings (`settings.recordings.autoSummary: false`). `meeting_read` now gives each speaker's label, and the "Meeting notes" template asks for the same format.
- 6e33a98: A meeting recorded with computer or tab audio now tells apart the people in the room with the person recording. Before, its microphone was never diarized and every word on it was named after the owner, so someone sitting next to them disappeared into the owner's speaker. Now every track is diarized. One voice on the microphone is still the owner. With several, the owner's voice is the one matching their remembered voice when the workspace recognizes voices, else the one that spoke the most, and the others become `Speaker 1`, `Speaker 2`…. Echo removal runs first, so the call's echo never counts as the owner. The owner's voice vector is now kept under `track-N` too. Diarized labels are numbered across the whole recording (`speaker_0`, `speaker_1`, …) instead of per track with a `t1_` prefix, so two tracks no longer both show a "Speaker 1". `RecordingTrackPlan` now has `recorderLabel` instead of `fixedLabel` and `diarize`, `RecordingTrackWords` has `recorder` instead of `fixedLabel`, and `withRecorderVoice` (core) plus `memberVoiceprints`, `voiceMatchingVoiceprints` and the `KnownVoice` type (db) are new exports. Re-run a transcript to apply this to an earlier meeting.
- d9df3db: The built-in meeting notes no longer step aside when the meeting's owner has an automation on `recording.transcript.ready`. That check was a guess: it ignored the automation's filters and could not tell whether the automation writes notes at all, so an automation that only posted somewhere else still stopped the notes. The notes now start whenever the workspace's switch is on and the meeting has none. Nothing is overwritten: the built-in notes and the "Meeting notes" template both save only the first notes. `meetingSummaryCandidate` no longer takes `eventTriggersEnabled`, and its `own_automation` reason is gone.
- 8b727bf: An image whose declared type does not match its bytes, such as a JPEG screenshot that a chat app or MCP tool labels `image/png`, no longer fails the turn on Claude models. The model image sizer used to require the declared type to match the bytes and threw otherwise, and because the image stays in the chat's history, every later turn failed the same way until someone edited the stored label. The sizer now identifies PNG, JPEG, WebP and GIF from the bytes and labels the image with its real format; anything else (SVG, HEIC, damaged data) is still refused before any decoder runs. On the Claude transport, a mislabeled image that needs no resizing is sent with its real type and no resize note. Stored attachments under the wrong type keep exactly the projection they always had, so earlier requests stay byte-identical.
- f74d748: Work the owner starts in their own Personal workspace (their chats and scheduled tasks) can now remove that workspace's Skills, as it can already save and edit them. Removal follows the chat's Skills mode: Automatic removes, Review first leaves a deletion proposal for the owner, Off refuses. In shared workspaces a private chat still removes only the person's own Skills, another person's personal Skill stays out of reach, and an agent removal that names a scope is refused. When a removal is refused, the agent now points to the Skills page for workspace Skills and the person's own Skills.
- 0e2b0af: A recording whose container header is split across its first chunks is now transcribed instead of failing as unreadable audio. Chromium sometimes hands out the first byte of a WebM recording on its own, before any audio has arrived, and the rest of the header in the next chunk; the worker required the whole header in the first chunk, so such a dictation or meeting failed with `invalid_audio`. A chunk too short to tell whether a header starts there is now held and judged together with the chunks after it, both at the start of a track and at a later capture session.
- 21856c5: An agent can now ask a person to act on a browser tab or computer target it has just observed without passing the target's internal generation values. `interaction_request_human` with `operation: "request"` no longer requires `expectedControllerGeneration`, `expectedTargetGeneration` or `expectedDocumentGeneration`.

  When the turn pauses, every request without an `authRunId` reads its target as it is then. Generations left out are taken from that reading; generations given must equal it, or the request is refused. If the target cannot be read, a request that gives all three is recorded as given, and one that leaves any out is refused. A request with an `authRunId` takes and checks its generations against that auth run instead. In every case the controller generation is checked against the live browser or computer session.

  A call that cannot be recorded (the session or tab is gone or has changed, a given generation does not match, the target is unreadable, the auth run does not match, another open request already asks a person to act on the same target, including one opened at the same moment, or an `operation: "wait"` for an intervention that is not open or not this turn's) no longer fails the turn. Nothing is written for it, and the call's result says in plain words why and what to do next: observe again and ask again, leave the expected generation fields out, or wait for the request `browser_auth` returned. Each refused call gets its own result. A pause resumes on one answer at a time, so when several calls of one step are refused, the turn resumes on the first refusal and the next is refused when the turn pauses again. Refused requests are not counted as opened in the intervention metric.

- 3c0113c: Models a deployment lists under the same name now say what differs, so a person
  never sees two choices they can't tell apart. When two routes of a model share a
  name in the same picker group, a route whose residency record names its
  processing geography gets it in brackets ("GPT-6.1 Sol" and "GPT-6.1 Sol (EU)");
  twins in the same place get their connection's name instead ("Sonnet 4.6 (Your
  OpenRouter)"). Models with a unique name, and organization and workspace copies
  of one model, keep their plain name. The picker search, the trigger and the
  Models settings view use the same names, and `list_models` shows the agent the
  same name for such twins. The SDK's `ClientModel` type now includes the
  `residency` record the server already sends; `@opengeni/sdk/model-picker-order`
  exports `modelLabelDistinctions` and `@opengeni/react/model-policy` exports
  `withDistinctLabels` for hosts that build their own picker rows. EU
  status still comes only from residency records, never a name.
- fb41dfd: Known secret values are masked before they are stored or shown to the model. Each agent attempt remembers the values its secret references resolve to, the credentials Opengeni injects (Codemode bearer, git and broker tokens, host run credentials, MCP header values) and, best effort, the hosted vault values the session tree used before. Tool results, tool-call arguments, model input, context compaction, model-context snapshots and stored conversation text (events, history, messages, goals, notes, run state) replace a known value, and its JSON-escaped, percent-encoded and base64 forms, with the reference that resolved it. Values shorter than 8 characters are left alone, and masking never fails a tool call or a turn. The pure matchers (`SecretValueMemory`, `compileSecretValueMasks`, `maskSecretValues`, `maskSecretValuesInText`) are exported from `@opengeni/contracts`.
- 31e07a6: Secret-shaped strings in tool output are masked. High-precision detectors find URL passwords (any scheme), connection-string passwords, Azure account keys, shared access keys and SAS signatures, PEM private keys and well-known token formats (GitHub, OpenAI, Anthropic, Slack, Stripe, npm, GitLab, Google, 1Password, Opengeni bearers, JWTs), and replace only the secret part. Each value is captured into the root session's Task vault under a stable keyed-HMAC item name and replaced by its reference, so the agent can keep using it without seeing it; when capture is not possible a `[masked <kind>]` marker is written and the tool call still succeeds. The detectors (`detectSecretShapes`, `maskSecretShapes`, `maskSecretShapesInText`, `collectSecretShapes`) are exported from `@opengeni/contracts`.
- 35387c2: Turning video on from a chat asks the person once. Where each change waits for a confirmation card, the video tools tell the agent to run the turn-on action instead of asking first, and the card reads "Let every chat in this workspace make videos? A 5-second 480p clip costs … in Opengeni credits." with "Paid with: Opengeni credits" underneath, instead of "Update video generation policy in this workspace?" and the raw funding code. Full-access chats still ask in the chat first, since nothing else would.

  A video whose start the provider refuses now says which side refused and that nothing was charged: the service's own video account ("Video isn't working on this service right now … Trying again won't help until the service is fixed."), the workspace's own gateway or SuperGrok account (a workspace admin can fix it in Settings), or the description itself ("Rewording it may help."). Other failures of credit-paid videos add "Nothing was charged.", since their credits are always refunded.

- Updated dependencies [907e806]
- Updated dependencies [f252d90]
- Updated dependencies [205b05a]
- Updated dependencies [e1ebd25]
- Updated dependencies [b1cffc3]
- Updated dependencies [83ed5c0]
- Updated dependencies [073127d]
- Updated dependencies [44ba53b]
- Updated dependencies [9a450e3]
- Updated dependencies [202e3fd]
- Updated dependencies [c7e16f0]
- Updated dependencies [d4fd76d]
- Updated dependencies [f385091]
- Updated dependencies [7a5395e]
- Updated dependencies [d8a1b83]
- Updated dependencies [4d88263]
- Updated dependencies [aa6b340]
- Updated dependencies [765e264]
- Updated dependencies [f2e1953]
- Updated dependencies [df7dd0d]
- Updated dependencies [3ef97dc]
- Updated dependencies [12b773f]
- Updated dependencies [050ca2f]
- Updated dependencies [86c3295]
- Updated dependencies [7f627c9]
- Updated dependencies [1271da5]
- Updated dependencies [3742a21]
- Updated dependencies [e8bc121]
- Updated dependencies [ecc876a]
- Updated dependencies [f6c6c0f]
- Updated dependencies [dfc7190]
- Updated dependencies [7bb4ea9]
- Updated dependencies [d25f0d4]
- Updated dependencies [9abe3cc]
- Updated dependencies [ad1dc82]
- Updated dependencies [089abc5]
- Updated dependencies [09972b5]
- Updated dependencies [8b06d0a]
- Updated dependencies [54f07b1]
- Updated dependencies [f249828]
- Updated dependencies [a6004c8]
- Updated dependencies [7b98d86]
- Updated dependencies [cebc433]
- Updated dependencies [ac9aeba]
- Updated dependencies [0ba40f0]
- Updated dependencies [28a87b9]
- Updated dependencies [449bcae]
- Updated dependencies [37538aa]
- Updated dependencies [6e33a98]
- Updated dependencies [bd7200d]
- Updated dependencies [d9df3db]
- Updated dependencies [0230e1a]
- Updated dependencies [c6ba725]
- Updated dependencies [5a3ed41]
- Updated dependencies [755adaf]
- Updated dependencies [a02dca4]
- Updated dependencies [8b727bf]
- Updated dependencies [a1a060b]
- Updated dependencies [7c481a8]
- Updated dependencies [b5e61c5]
- Updated dependencies [60c6c56]
- Updated dependencies [177de8d]
- Updated dependencies [8e0b7e2]
- Updated dependencies [a2d28b5]
- Updated dependencies [3b411ff]
- Updated dependencies [840d3fc]
- Updated dependencies [d166d88]
- Updated dependencies [047bf8c]
- Updated dependencies [f74d748]
- Updated dependencies [66d1e08]
- Updated dependencies [6833d1b]
- Updated dependencies [6c5a6b5]
- Updated dependencies [bdac9fc]
- Updated dependencies [a133a9d]
- Updated dependencies [accee33]
- Updated dependencies [399757b]
- Updated dependencies [676426c]
- Updated dependencies [21856c5]
- Updated dependencies [4b0dd0b]
- Updated dependencies [ce001ee]
- Updated dependencies [3c0113c]
- Updated dependencies [71bcf11]
- Updated dependencies [46f1de4]
- Updated dependencies [942fcc1]
- Updated dependencies [fb41dfd]
- Updated dependencies [31e07a6]
- Updated dependencies [fd80817]
- Updated dependencies [a744c56]
- Updated dependencies [a895f0b]
- Updated dependencies [ad1dc82]
- Updated dependencies [4246602]
- Updated dependencies [c47b489]
- Updated dependencies [b0f7062]
- Updated dependencies [670913f]
- Updated dependencies [3aaf6ed]
- Updated dependencies [0f77b2d]
- Updated dependencies [77f483f]
- Updated dependencies [e4f699c]
- Updated dependencies [a1e75dc]
- Updated dependencies [5c4f5b0]
- Updated dependencies [ac2e841]
- Updated dependencies [7148073]
- Updated dependencies [7148073]
- Updated dependencies [7148073]
- Updated dependencies [7148073]
- Updated dependencies [7148073]
- Updated dependencies [c21b3f6]
- Updated dependencies [05a3728]
- Updated dependencies [067d06b]
- Updated dependencies [5cab358]
- Updated dependencies [35387c2]
- Updated dependencies [af0437b]
- Updated dependencies [149a15c]
  - @opengeni/runtime@6.0.0
  - @opengeni/contracts@6.0.0
  - @opengeni/db@6.0.0
  - @opengeni/core@6.0.0
  - @opengeni/sdk@6.0.0
  - @opengeni/subscriptions@6.0.0
  - @opengeni/codemode@6.0.0
  - @opengeni/config@6.0.0
  - @opengeni/decisions@6.0.0
  - @opengeni/observability@6.0.0
  - @opengeni/documents@6.0.0
  - @opengeni/capabilities@6.0.0
  - @opengeni/tool-gateway@6.0.0
  - @opengeni/storage@6.0.0
  - @opengeni/vaults@6.0.0
  - @opengeni/vaults-bitwarden@6.0.0
  - @opengeni/vaults-protonpass@6.0.0
  - @opengeni/codex@6.0.0
  - @opengeni/events@6.0.0
  - @opengeni/github@6.0.0
  - @opengeni/interaction@6.0.0
  - @opengeni/vaults-keeper@6.0.0
  - @opengeni/vaults-onepassword@6.0.0
  - @opengeni/jev@6.0.0
  - @opengeni/agent-proto@6.0.0
  - @opengeni/network@6.0.0
  - @opengeni/xai-subscription@6.0.0

## 5.5.1

### Minor Changes

- 1908715: Dictation listens for a vocabulary, and dictation from anywhere keeps each dictation's speech to play and transcribe again.

  - A dictation recording's `transcription` takes `keyterms` as well as `language`. The worker passes them to the voice input model when it takes keyterms: ElevenLabs Scribe and Azure Speech as keyterms, OpenAI and Azure OpenAI as the prompt (their text models now report `keyterms: true`, so meetings on them listen for keyterms too).
  - `useVoiceInput` takes `keyterms` and `onAudio`, which hands over each dictation's microphone audio with its text, and returns `transcribe(blob)` to transcribe audio kept earlier as a new dictation.
  - `@opengeni/sdk/recordings`: `uploadRecordingAudio()` uploads finished audio as a one-track recording.
  - `@opengeni/desktop/dictation`: settings gain `vocabulary`, `retryShortcut` (transcribes the last dictation again and types it) and `cancelShortcut`; the status reports `actionShortcutErrors`. The history keeps each dictation's speech on the computer (private to the person, deleted with the history), and `historyAudio(id)` and `transcribeAgain(id)` play and re-transcribe it. While dictation is on, the app opens at login.
  - `DesktopDictationSettings` offers the vocabulary, the retry and cancel shortcuts, and Play and Transcribe again on each recent dictation.

### Patch Changes

- Updated dependencies [a6b3a97]
- Updated dependencies [fa7516a]
- Updated dependencies [23fb6ef]
- Updated dependencies [f23588a]
- Updated dependencies [1600e2d]
- Updated dependencies [e555018]
- Updated dependencies [22b129b]
- Updated dependencies [093b9e2]
- Updated dependencies [9180cf8]
- Updated dependencies [1908715]
- Updated dependencies [a4b57e6]
- Updated dependencies [b2e3119]
- Updated dependencies [c09ae08]
- Updated dependencies [729329e]
- Updated dependencies [5729b13]
- Updated dependencies [cc59c02]
- Updated dependencies [e473f84]
- Updated dependencies [4a86d4d]
- Updated dependencies [220c431]
- Updated dependencies [d569481]
- Updated dependencies [8382bdb]
- Updated dependencies [9e8fb2f]
- Updated dependencies [83bd1e4]
- Updated dependencies [45eec8d]
- Updated dependencies [fbcc3cd]
- Updated dependencies [18c7cfa]
- Updated dependencies [b1673ab]
- Updated dependencies [b56bf3f]
- Updated dependencies [031e173]
- Updated dependencies [81502bb]
- Updated dependencies [d450fe5]
- Updated dependencies [5eb6eb8]
- Updated dependencies [f980186]
- Updated dependencies [22fa944]
- Updated dependencies [9c8a5d5]
  - @opengeni/runtime@5.5.0
  - @opengeni/sdk@5.5.0
  - @opengeni/codemode@5.5.0
  - @opengeni/contracts@5.5.0
  - @opengeni/db@5.5.0
  - @opengeni/observability@5.5.0
  - @opengeni/interaction@5.5.0
  - @opengeni/core@5.5.0
  - @opengeni/config@5.5.0
  - @opengeni/agent-proto@5.5.0
  - @opengeni/tool-gateway@5.5.0
  - @opengeni/capabilities@5.5.0
  - @opengeni/codex@5.5.0
  - @opengeni/documents@5.5.0
  - @opengeni/events@5.5.0
  - @opengeni/github@5.5.0
  - @opengeni/storage@5.5.0
  - @opengeni/vaults@5.5.0
  - @opengeni/vaults-bitwarden@5.5.0
  - @opengeni/vaults-keeper@5.5.0
  - @opengeni/vaults-onepassword@5.5.0
  - @opengeni/vaults-protonpass@5.5.0
  - @opengeni/decisions@5.5.0
  - @opengeni/jev@5.5.0
  - @opengeni/network@5.5.0
  - @opengeni/subscriptions@5.5.0
  - @opengeni/xai-subscription@5.5.0

## 5.4.2

### Minor Changes

- 5aa883b: Automations have a new overlap choice, `overlapPolicy: "steer"`, and it is the default for new automations. When an automation that continues a chat gets its next run while its own earlier run is still working there, the run reaches that turn at its next model step, the way a person's Steer does: the step's tool calls finish, and the agent then reads the new run together with the work so far instead of waiting for the whole turn. A turn anyone else started (a person, a goal continuation, another automation) still finishes first, and the run follows it; a run waiting on a person's approval keeps waiting. Runs that each start a new chat never overlap, so the choice changes nothing for them.

  Creating an automation without `overlapPolicy` now gives `steer` (previously `allow_concurrent`, or `buffer_one` for a message scheduled into a chat). Existing automations keep their stored choice. Pass `buffer_one` to keep waiting for the whole turn. The automation form offers Steer, Queue and Skip, starting on Steer; the reusable automation panel creates chat automations with the default; and the agent tools now explain every overlap choice, including that `allow_concurrent` and `buffer_one` both wait in a chat.

  A turn whose steer watch had noticed a waiting Steer that was then withdrawn (or whose automation was paused) no longer has every later model request cut short; it listens again and keeps working.

- fd43805: The control worker now reports why durable queued turns are not running. `opengeni_turns_queued_by_hold{hold}` splits the existing `opengeni_turns_queued` total into `ready` (waiting for dispatch), `behind_active_turn`, `paused` (own, ancestor or workspace Pause), `failed` (resumes on the next message), `requires_action`, `waiting_capacity` and `cancelled`, and `opengeni_turns_queued_oldest_age_seconds{hold}` gives the oldest queued age in each class. Only `ready` prompts wait for a worker, so an old `ready` prompt is a stranded queue. Migration 0988 adds the content-free `opengeni_private.summarize_queued_turns_by_hold()` function and `@opengeni/db` exports `summarizeQueuedTurnsByHold` and `QUEUED_TURN_HOLDS`. The runtime grant is deferred for one release, so these series appear only after a later migration grants it; until then the worker publishes only the total. Prompts from a non-owner on a personal-machine chat that wait for the machine owner are not yet a separate class and count as `ready`.

### Patch Changes

- 3383bdb: A Code Mode call that fails after it started still settles as an unknown outcome, but it now keeps the error the Opengeni API (or the SDK's transport check) reported, with its reference, instead of only the generic text. A browser action or tab change that the API answers with an error therefore says what went wrong from Code Mode too, as a direct call does. Other thrown errors keep the generic text. `ogtool call --save-image` (and the native `codemode call`) print an error result as the call's answer instead of reporting a completed call whose image could not be saved.
- 38f5eb2: A turn that fails while a command is still waiting for its sandbox, for example because the sandbox could not be created, now records that command as not started instead of outcome unknown, so Retry stays available. Such a call is closed when it is recorded: if the sandbox comes up later, the command is not sent.
- 4024f23: After history is compacted, a request the agent already answered keeps a short copy of that answer, so the agent no longer mistakes it for a pending request and answers it again. Answers are matched by the turn that wrote them, so a request in the turn still running stays open, and repeated compactions keep each request with its own answer.
- bed99c5: Computer and browser calls of one model response that use the same ComputerSession, or the same BrowserSession tab, now run in model order, so a `computer_observe` written after a `computer_act` shows the window after it, and a parallel read can no longer replace the reading an unfenced action was fenced on. Calls on other sessions or tabs, and other tools, still run concurrently. CUA keyboard input fenced on an earlier reading of the same window is sent when that window's focused element is unchanged.
- 7ba1be6: A Browser, Computer, Terminal or Files request that arrives while a chat's sandbox is still starting now waits for that start, as a turn does, instead of failing with "sandbox lease is not attachable". A fresh chat's first Browser or Computer open no longer needs a retry. The API and the worker share one wait for a starting sandbox.
- 53e1fe5: Agents now find and open any of the person's computers in one call.

  - interaction_discover lists the person's Connected Machines this chat can use (`machines`: name, OS, online state, whether it has a screen, the placement to open it with, and which one the chat is on). The model's view leaves out browser and computer sessions on machines listed as offline, and says how many it left out; Code Mode still receives every record.
  - computer_open and browser_open with a Connected Machine placement the chat is not on move the chat there first, exactly as sandbox_swap would, instead of failing and asking for a separate swap, and the result says the chat moved. A personal machine whose owner has not allowed the chat yet shows the card to allow that machine in the same call. An open that names a Connected Machine placement runs in model order with the other calls of a response, like sandbox_swap; other opens still run in parallel.
  - tool_search loads a tool by its exact name without the server prefix (`sandboxes_list` loads `opengeni__sandboxes_list`). When several servers share that name, Opengeni's own tool (else the first) loads and the others are listed as suggestions.
  - An agent's swap and machine list through the API act for the person who started its turn when it moves or lists its own chat, as sandbox_swap and sandboxes_list do, so that person's Only me machines are in reach. Repointing another chat it may control works as before. An agent attempt may list its own chat's machines with the session read permission sandboxes_list needs.
  - Moving a chat to a machine that has not reported its workspace root (or with an invalid working directory) is a typed refusal from the swap API, not a 500.
  - A computer or browser request while the chat's current machine is offline or no longer usable is a 409 that says so, not a 500. Asking for another machine in that state gets the wrong-placement answer.

- 5b9feb9: A meeting recorded with computer or tab audio now names its microphone after the person recording. Each new transcript version gives the microphone speaker the owner's person in the speaker directory, added for them if they have none, as "It's me" does, with `source: "track"` and no confidence, so it doesn't read as a voice suggestion. A name someone gave that speaker carries over through every later version instead (before, one that had already carried over once could be replaced), and a microphone alone stays diarized as Speaker 1, 2…. The naming enrolls nobody's voice: it gives no agreement, and an unconfirmed `track` speaker never teaches a voiceprint. Starting such a recording adds the owner to the directory, so the live preview shows the microphone under the owner's name to everyone watching (the person recording sees their own) and the computer or tab audio as "Others". New exports: `recordingMicrophoneIsOwner` (contracts), `ownerLiveLaneName` (react), `workspaceMemberDisplayName` and the `TrackSpeaker` type (db); `MeetingsListPage` and `RecorderPanel` take an optional `viewerName`, and `createRecording` an optional `ownerName`.
- 454ca0a: Meeting transcripts and speaker names now stay in time with the recording when a capture
  leaves small holes in its timestamps, as a desktop's computer-audio track can (33 seconds of
  holes in an 8-minute meeting). Decoding closed those holes up, so words came out timed up to
  half a minute early, and a model that decoded the audio itself could disagree with our speaker
  turns. The worker now fills the holes with silence when it prepares a track, re-encoding it
  instead of copying it, and in every decode it does itself, so every model, word alignment,
  speaker detection and playback share the recording's own timeline. A track prepared before
  this change is prepared again the next time it is transcribed.
- d3d8ccf: A computer_open or browser_open that moved the chat to another machine and then failed now says the chat moved, so the agent does not assume it is still on its old machine. Moving a chat in the UI to a machine that has not reported its workspace folder, or whose workspace does not contain the chat's working folder, shows what to do instead of "Try again."
- f84a6f5: A turn hit by a provider overload or server error in the middle of a streamed response now recovers on its own again, instead of sometimes stopping with "couldn't be retried automatically" or "an earlier request has an unresolved outcome". The stream reader cancels the response without waiting when it sees the error event, so failure handling could read the request's record a few milliseconds before its outcome was saved and treat it as unsettled. Failure handling now waits (briefly, at most ten seconds) for the outcomes this attempt has already started recording before it decides whether the turn can be retried.
- 5f332c1: Fewer prompt-cache misses. Claude portable checkpoints and Codex remote compaction now send the exact ordinary request withheld at the compaction boundary, so they extend the cached request instead of re-projecting history that diverged at the first tool disclosure. Workspace governance moves from the system prompt to a durable history item written before the turn that first sees a new value, and Codex cache affinity is keyed by the session scope subject, so recovery attempts, steers and turns by other people no longer rewrite the start of every request. Each model call fact now records a request fingerprint, Claude's dropped-thinking counts and a warm-miss class in `prompt_cache_diagnostics`, with matching worker metrics.
- e096a40: A turn whose model provider cannot be reached at all, as when the machine running it loses its internet connection, now waits for the connection to return instead of failing after five quick retries. It retries at a calm pace (up to every five minutes) for up to six hours from the first failure and continues by itself when the provider answers again; a new message still ends the wait at once. Name-resolution failures, refused connections, missing routes and the OpenAI SDK's bare "Connection error." qualify. Provider errors with an HTTP status, dropped or slow connections, unknown host names and TLS failures keep the existing five-retry budget. "No route to host" and "network is unreachable" failures are now retried instead of failing the turn at once.
- e4eaded: The runtime database password can now be rotated without restarting pods or failing requests and turns. New optional settings `OPENGENI_DATABASE_PASSWORD_FILE` and `OPENGENI_DATABASE_PREVIOUS_PASSWORD_FILE` name files with the runtime login's current and previous password. Every pool that logs in as the runtime role (the API and worker pools, the session-list LISTEN connection, the managed-auth pool and the runtime CLIs) re-reads them on each new connection, starts on the previous password and switches to the current one after a single refused login (SQLSTATE `28P01`). A pool query or transaction start refused with `28P01` is retried on the newly selected password, only while another distinct password exists and at most once per password. With a single password a refused login still fails fast, and unset or missing files keep today's behavior: the password in `OPENGENI_DATABASE_URL`. `createDb` accepts the same files as `passwordFiles` (with `databasePasswordFileOptions(settings)`) and reports content-free `onCredentialEvent` events; embedders that do not pass them are unaffected. The Helm chart's new `runtimeDatabasePasswordFiles.enabled` mounts the optional runtime Secret keys `OPENGENI_DATABASE_PASSWORD` and `OPENGENI_DATABASE_PREVIOUS_PASSWORD` as files into the api, worker-control and worker-turns pods. See docs/deployment.md, "Rotating the runtime database password".
- 7d48157: Speaker detection for meeting recordings runs on 4 threads by default
  instead of every core. A half-hour meeting takes 128 CPU-seconds instead of
  304 on a 32-thread machine and still finishes alongside its transcription.
  Word alignment keeps using every core.
- f5b8289: An image provider that is out of credit, rate limited, refusing or down no longer fails the turn as if the chat model were out of credits. `generate_image` returns its own short error and the turn continues, so the agent can tell the person and offer something else. Nothing is charged and held credits are released at once. Operators get the `opengeni_image_generation_provider_failures_total` metric and an `image generation provider failed` warning with the provider's detail; the agent and the person never see provider account text or billing links. Any other tool error that carries a provider 402 or 429 now stops the turn as `tool_provider_refused` instead of `provider_quota_exhausted` or a chat-model rate limit.
- 7a02989: Hand off retained commands with unavailable foreground observations before exposing their background command IDs, so finished turns can clean up without waiting for an unavailable observer. Preserve physical writer and capture fences, classify forgotten Modal exec state as uncertainty, and retain bounded probe diagnostics. Identify outstanding writer kinds during finalization and label deliberate worker containment even when Temporal masks its force-stop exception.
- Updated dependencies [931325b]
- Updated dependencies [23e7e1e]
- Updated dependencies [d649005]
- Updated dependencies [5aa883b]
- Updated dependencies [f884a9b]
- Updated dependencies [a57cfa8]
- Updated dependencies [484a6ff]
- Updated dependencies [8a13aa9]
- Updated dependencies [9db3491]
- Updated dependencies [4488c59]
- Updated dependencies [5a48fe7]
- Updated dependencies [3ee89da]
- Updated dependencies [2408444]
- Updated dependencies [2a181e7]
- Updated dependencies [f6298be]
- Updated dependencies [58d272f]
- Updated dependencies [3708369]
- Updated dependencies [38f5eb2]
- Updated dependencies [4024f23]
- Updated dependencies [57e4bee]
- Updated dependencies [bed99c5]
- Updated dependencies [bd8e4b4]
- Updated dependencies [a345601]
- Updated dependencies [0b76a0a]
- Updated dependencies [801743c]
- Updated dependencies [b85edfc]
- Updated dependencies [d562814]
- Updated dependencies [01188c9]
- Updated dependencies [415c32b]
- Updated dependencies [7ba1be6]
- Updated dependencies [995c16f]
- Updated dependencies [53e1fe5]
- Updated dependencies [db28f4f]
- Updated dependencies [f0e8083]
- Updated dependencies [f721495]
- Updated dependencies [3532517]
- Updated dependencies [d30a243]
- Updated dependencies [659f5a4]
- Updated dependencies [5b9feb9]
- Updated dependencies [de7087a]
- Updated dependencies [a2ae2ce]
- Updated dependencies [cb15454]
- Updated dependencies [1e015c1]
- Updated dependencies [a8b429e]
- Updated dependencies [5769285]
- Updated dependencies [57cfc37]
- Updated dependencies [f20b8fb]
- Updated dependencies [96502c5]
- Updated dependencies [e74e3db]
- Updated dependencies [1ed80fb]
- Updated dependencies [51915c3]
- Updated dependencies [d3d8ccf]
- Updated dependencies [cf22870]
- Updated dependencies [1d2b021]
- Updated dependencies [82a9da9]
- Updated dependencies [5f332c1]
- Updated dependencies [3cd4985]
- Updated dependencies [fd43805]
- Updated dependencies [47a0e5b]
- Updated dependencies [bd71666]
- Updated dependencies [ba4c9dc]
- Updated dependencies [e4eaded]
- Updated dependencies [24b71c6]
- Updated dependencies [50989e2]
- Updated dependencies [47a0e5b]
- Updated dependencies [7f9c06b]
- Updated dependencies [1320698]
- Updated dependencies [54c2f9e]
- Updated dependencies [936d9e0]
- Updated dependencies [4651b0d]
- Updated dependencies [616950d]
- Updated dependencies [f5b8289]
- Updated dependencies [7a02989]
- Updated dependencies [b833bfc]
- Updated dependencies [30b9cd2]
  - @opengeni/contracts@5.4.0
  - @opengeni/config@5.4.0
  - @opengeni/db@5.4.0
  - @opengeni/sdk@5.4.0
  - @opengeni/core@5.4.0
  - @opengeni/runtime@5.4.0
  - @opengeni/network@5.4.0
  - @opengeni/codemode@5.4.0
  - @opengeni/interaction@5.4.0
  - @opengeni/capabilities@5.4.0
  - @opengeni/github@5.4.0
  - @opengeni/observability@5.4.0
  - @opengeni/vaults@5.4.0
  - @opengeni/vaults-bitwarden@5.4.0
  - @opengeni/vaults-keeper@5.4.0
  - @opengeni/vaults-protonpass@5.4.0
  - @opengeni/storage@5.4.0
  - @opengeni/codex@5.4.0
  - @opengeni/documents@5.4.0
  - @opengeni/events@5.4.0
  - @opengeni/tool-gateway@5.4.0
  - @opengeni/vaults-onepassword@5.4.0
  - @opengeni/xai-subscription@5.4.0
  - @opengeni/agent-proto@5.4.0
  - @opengeni/decisions@5.4.0
  - @opengeni/jev@5.4.0
  - @opengeni/subscriptions@5.4.0

## 5.3.1

### Minor Changes

- f3d19a2: Bitwarden and Vaultwarden connect directly, like the other password managers. A new package, `@opengeni/vaults-bitwarden`, talks to the server's client API with the account's personal API key and decrypts items itself, so connecting needs only the server address, the API key and the master password, entered once. No bridge program or Bitwarden CLI runs anywhere, and nothing has to be unlocked by hand. Opengeni stores the API key, the server's addresses and the account's user key; the master password is used during setup and never stored. Works with Bitwarden Cloud (US and EU), self-hosted Bitwarden and Vaultwarden.

  The account sees My vault and every organization collection it belongs to, each as its own vault, read-only where the collection is. A hide-passwords collection allows plain fields but refuses passwords, one-time passwords and files. Values are read live on every use and never cached. Writes create logins and notes, patch fields and move items to Bitwarden's trash, and a write that raced another client is a conflict instead of an overwrite.

  Breaking for Bitwarden connections only: the Bitwarden credential is now `{ provider: "bitwarden", serverUrl, clientId, clientSecret, masterPassword }`, Bitwarden is no longer a remote provider on the signed `opengeni.vault.v1` protocol (`VaultProviderWireProvider` is `"external"` only), and a connection saved with the old bridge settings reports that it must be removed and connected again. The bridge package is gone. The shared provider operation helpers Keeper and Proton Pass used now live in `@opengeni/vaults`.

### Patch Changes

- 4b3f4b7: Closing the last tab of an attached Chrome profile no longer disconnects the profile. Chrome closes a profile with its last window, which stopped the extension and ended the profile's connection while Chrome kept running; the extension now opens a new tab page in that window before closing the profile's only tab. A new tab in a Chrome that is running with no window open (common on macOS) opens in a new unfocused window instead of failing. A tab close whose profile connection ends before the extension answers is reported as `outcome_unknown` (HTTP 409) telling the agent to list the tabs again, instead of an unexpected internal error, and a tab Chrome says is already gone is `target_not_found`. `interaction_discover` now shows the model a compact inventory: each BrowserSession and ComputerSession keeps what is needed to reuse it (id, name, lifecycle, placement, engine or platform, identity, last use, whether it belongs to this chat and the capabilities it lacks), and at most 50 sessions and identities of each kind, this chat's own first and then usable ones by most recent use, with a note naming how many were left out; the whole result stays within a fixed byte budget (768 KiB) and each session keeps only its association with this chat, so it never needs a spill. A large workspace used to produce a result of megabytes that the model could not read. Closing a tab that is already gone no longer makes the agent forget its current browser, and a close whose connection ends before the remaining tabs are listed is `outcome_unknown` too. Code Mode programs still receive every full record.

  A tool result too large for the model (over 1 MiB) is now always readable where the agent runs. Its receipt names the copy's absolute path on the machine it was written to (a Connected Machine's own folder or the sandbox's root), so it opens from any working directory; before the turn's sandbox has started it names the path the copy gets when it starts, instead of none; and a text line after the receipt says to read parts with the shell and, when there is no copy, to fetch the file by its id with `files_get_download_url`.

- e7f5d38: A new chat that starts with a file attached now reuses the cached prompt of a chat without one. Before, a turn with a file added an "Attached files" section to the system instructions and the sandbox's mount policy and filesystem layout listed the file, so the whole request missed the provider's prompt cache. The instructions no longer depend on the turn's files; that guidance now ends the turn's attachment notice, after history. Uploads completed without a client sha256 now get one computed from the stored bytes (files up to 20 MiB), so an image uploaded through the plain REST flow reaches the model inline like an SDK upload instead of only as a mounted file.
- f6f112a: Saving a browser recording now works when the browser runs on a machine with a slow link to storage. Previously a save waited for the whole recording to upload inside one request; anything that took longer than a minute failed, and every retry started the upload from scratch.

  The browser host now uploads the recording in the background. A save waits up to 45 seconds and then answers `202` with `retryAfterMs`. Repeating the save with the same `operationId` joins the upload that is already running. The SDK's `saveBrowserRecording` repeats the request until the save completes, or until its signal aborts.

  Staged recording objects are scheduled for deletion on a durable deadline, so a save that is never repeated leaves nothing behind. Controllers that predate background uploads are still waited on in a single request.

- 2dc5e41: An agent's browser recording is now a recording, so it is stored, owned, shared and deleted like any other. Saving one makes a recording whose purpose is `browser`, with one video track from the browser tab whose chunk is the frame bundle the browser host uploads. The worker encodes the MP4 and its action log in the background instead of the API encoding it inside the save request, then the save copies both into the chat's files and publishes the video as before. While the video is being made, the save answers 202 with `state: "encoding"`, and the SDK keeps repeating it as it does while uploading. The recording follows the chat: a private chat's recording is its owner's and private; a shared chat's belongs to the person the agent acts for. Meeting lists show meetings only, and browser recordings have no transcripts. A recording's tracks now say their `kind` (`audio` or `video`) and, for a video, its size and frame count; a recording says its `purpose` and, if its video failed, an `errorCode`. Migration 0945 adds the columns.
- bbc8f6d: Turns funded by Opengeni credits can now generate and edit images. When no turn-native, subscription or workspace Gateway route applies, the agent gets `generate_image` through the deployment's Vercel AI Gateway key and `imageGenerationModel`, priced per image (`OPENGENI_IMAGE_GENERATION_CREDIT_MICROS_PER_IMAGE`, or the built-in price for `openai/gpt-image-2`). It is on by default once the key and a price exist; `OPENGENI_IMAGE_GENERATION_OPENGENI_CREDITS_ENABLED=false` turns it off, and workspaces with Opengeni credits turned off are not offered it.

  Before any provider request, each image must fit the workspace and member allowance and the spendable balance, which includes plan and trial grants covering the turn's chat model, minus images of the workspace still in flight. A refusal is returned to the agent as a plain rejected result instead of failing the turn. The image is debited once, in the same transaction that makes it ready. Migrations 0968 to 0970 (rolling) add the price, credit state and usage model to `image_generation_operations`, plus an index for in-flight images. The workspace Gateway image route now finds the workspace key by provider id.

- 5c4cf54: Gmail search, thread and draft-list results now reach the model as compact mail cards (sender, recipients, date, subject, labels, attachment names and the start of the body, with `contentTruncated` when cut), sized to the current model's tool-output budget, so a 50-message full-content search is about 47 KB of model-visible text instead of a 3.5 MB result that had to spill to a file. `get_message` stays complete but drops the HTML body when a plain-text body exists, and replaces an HTML-only body that does not fit the budget with its readable text. Codemode and the spill file still receive the exact results. Local MCP bridges can supply such a model-only copy through the new optional `projectModelToolResult` hook. Cards keep a Reply-To that names another address than the sender. A spilled tool result that arrives before the turn's lazy sandbox has started now starts it and copies the file, so its receipt gives the shell path instead of `null`; the path is given only once the copy is really there.
- 1cac78f: Record meetings on phones. `@opengeni/react-native` adds native microphone capture for iOS and Android that keeps recording in the background and writes AAC chunks to the device before they are uploaded, an on-device chunk store, and an Expo config plugin for the microphone permission and background audio. `useRecorder` from `@opengeni/react/recordings` takes a `platform`, so the same hook drives the browser and the phone recorder; the meeting list and transcript view models are shared from `@opengeni/react/recordings`.

  The SDK's `RecordingUploader` no longer leaves a recording that captured no audio stuck uploading: it removes it, on the server and on the device, and reports `discarded`. Stopping a recording while a chunk is still being uploaded can no longer be lost. The worker accepts AAC tracks and remuxes them before transcription.

  Speakers nobody named now read the same on the server and in every client: `defaultRecordingSpeakerName` from `@opengeni/contracts` gives "Speaker 2" for a diarized `speaker_1` and "Microphone" or "Shared audio" for a whole-track label, and the API's speaker `name` uses it. A speaker counts as named only when it has an assignment (`source` is set). Transcript versions report BCP 47 language tags, so ElevenLabs' `eng` is now `en`.

  An upload refused with 401, 408, 425 or 429 is retried with backoff instead of failing, since a sign-in that loads late or is refreshed, a timeout or rate limiting doesn't make the recording bad. `useRecorder` sends its uploads through the latest client it was given, so a recorder created before the app's sign-in token loaded no longer uploads without it, and only the current recording updates what the hook shows.

  `RecordingUploadStatus.created` says when the server has a new recording, so a list can refresh then and show it while it is still being recorded. `languageName` names ISO 639-2 codes such as `eng` on engines that don't canonicalize them, like Hermes.

- e0f94c2: Record credential preparation, client publication and sandbox client readiness in startup timings. Overlap independent lazy post-provision prerequisites while awaiting all started work before failure or cleanup. Batch timing receipts without changing model input or credential authority.
- 3b1d8c1: A workspace can now say how long it keeps meetings. `settings.recordings.retention` takes `transcriptDays`, after which a meeting is deleted with its audio and transcript, and `audioDays`, after which only its audio is deleted (0 deletes it as soon as the transcript is ready). Both count from when the meeting was recorded and apply to meetings recorded earlier too; audio can't be kept longer than the meeting. The worker applies them every few minutes. A meeting whose audio was deleted says when in `audioDeletedAt`, keeps its transcript and speakers, and can't be played or transcribed again (409 `audio_deleted`). The web settings have Keep meetings and Keep audio, with a confirmation before a change deletes anything sooner. Migration 0946 adds the column and the sweep's inventory, whose runtime EXECUTE grant follows in a later release.
- e5446f1: Recordings can tell speakers apart without the transcription model's help: the worker runs its own CPU diarizer (pyannote segmentation and CAM++ voice vectors on ONNX Runtime), chosen with `diarizer: "ours"` per request or in workspace recording settings, and used automatically when the model has no diarization.
- 83682c3: Meetings can recognize people by voice. It is off by default. When a workspace turns on `settings.recordings.voiceprints`, each diarized speaker's voice vector is kept with the transcript. People who agreed to be remembered get a voiceprint learned from the speakers named as them, and new transcripts suggest them by name with a confidence. The new routes are `PUT` and `DELETE /v1/workspaces/:workspaceId/recording-people/:personId/voice`. A member agrees with `self` consent, and someone from outside the workspace with `attested` consent. Turning the setting off forgets every voice. `PATCH …/speakers` takes `rejectSuggestions` to turn a suggestion down. The SDK adds `rememberRecordingPersonVoice` and `forgetRecordingPersonVoice`, `useRecordingPeople` adds `rememberVoice` and `forgetVoice`, and `useTranscript` adds `rejectSuggestion`.
- 67f9ca6: Keep deltas arriving during a durable append inside their existing batching window. Flush only the requested queue prefix while preserving immediate first text, structural checkpoint durability, serialized writes and final draining.

  Preserve ambiguous single-star reasoning boundaries in both write and read coalescing so batching does not change the rendered heading separators. Unflushed partial deltas can remain in memory until the existing window expires; their crash-time persistence cutoff is not identical to eager draining.

- 32726e9: Speaker diarization holds a fraction of the memory it did on long meetings:
  each thread embeds one piece of speech at a time, segmentation runs in small
  batches, and ONNX Runtime no longer keeps a memory plan for every input
  length. A two-hour meeting on four threads peaks at about 0.9 GB instead of
  3.6 GB, with identical speakers and turns.
- 1a7c434: An answer the agent gives before waiting is now shown exactly as written. `wait_for_input` takes a `reply` argument that becomes the agent's message, and agents are told to use it whenever the turn answers someone. Before, Claude Opus 5.5 and Sonnet 5.5 returned an answer written just before the wait as a progress update, so people saw only a one-paragraph summary of it, without its images or tables.
- Updated dependencies [c8ddf55]
- Updated dependencies [de7e142]
- Updated dependencies [e0b3ccf]
- Updated dependencies [1988e97]
- Updated dependencies [0676499]
- Updated dependencies [4b3f4b7]
- Updated dependencies [e7f5d38]
- Updated dependencies [c5974ea]
- Updated dependencies [15b4701]
- Updated dependencies [e3782bb]
- Updated dependencies [e1838ff]
- Updated dependencies [eb30cb4]
- Updated dependencies [ce72530]
- Updated dependencies [4c6bf32]
- Updated dependencies [f3d19a2]
- Updated dependencies [f6f112a]
- Updated dependencies [2dc5e41]
- Updated dependencies [2ae88c7]
- Updated dependencies [9f6cab2]
- Updated dependencies [6f6c356]
- Updated dependencies [d502ba3]
- Updated dependencies [6e50f56]
- Updated dependencies [8b08c70]
- Updated dependencies [7023400]
- Updated dependencies [cccd692]
- Updated dependencies [3e52c3c]
- Updated dependencies [7ccc761]
- Updated dependencies [f8ed9e5]
- Updated dependencies [22cfb09]
- Updated dependencies [a59ecc1]
- Updated dependencies [226bb1d]
- Updated dependencies [3fa5c6e]
- Updated dependencies [d6c7c4a]
- Updated dependencies [bbc8f6d]
- Updated dependencies [dca33ef]
- Updated dependencies [392db50]
- Updated dependencies [f6f3ed1]
- Updated dependencies [3b9f0e5]
- Updated dependencies [dcbe25d]
- Updated dependencies [31bca3c]
- Updated dependencies [1d5bc4e]
- Updated dependencies [41bff65]
- Updated dependencies [6acfbd3]
- Updated dependencies [21e7ecf]
- Updated dependencies [fb90446]
- Updated dependencies [5c4cf54]
- Updated dependencies [0826dfd]
- Updated dependencies [627b2f1]
- Updated dependencies [0854838]
- Updated dependencies [2c34440]
- Updated dependencies [bd57ea7]
- Updated dependencies [ae5963e]
- Updated dependencies [c307566]
- Updated dependencies [a97c71b]
- Updated dependencies [8bd2c99]
- Updated dependencies [406d1b9]
- Updated dependencies [e9dae07]
- Updated dependencies [2c34440]
- Updated dependencies [c992791]
- Updated dependencies [87d1b8a]
- Updated dependencies [1cac78f]
- Updated dependencies [826b002]
- Updated dependencies [4998a79]
- Updated dependencies [baf128f]
- Updated dependencies [4695d41]
- Updated dependencies [1ac6e9d]
- Updated dependencies [d6c7c4a]
- Updated dependencies [fa00bb2]
- Updated dependencies [68b195d]
- Updated dependencies [e0f94c2]
- Updated dependencies [f9f0607]
- Updated dependencies [a42a3b5]
- Updated dependencies [75348a5]
- Updated dependencies [cc319f3]
- Updated dependencies [986d7e0]
- Updated dependencies [314522c]
- Updated dependencies [3b1d8c1]
- Updated dependencies [ee4df07]
- Updated dependencies [3c486ea]
- Updated dependencies [7d419e2]
- Updated dependencies [e5446f1]
- Updated dependencies [83682c3]
- Updated dependencies [efd5e62]
- Updated dependencies [67f9ca6]
- Updated dependencies [2b72f7c]
- Updated dependencies [48cb71a]
- Updated dependencies [a5e68e4]
- Updated dependencies [a6f6c56]
- Updated dependencies [a9809ee]
- Updated dependencies [acac580]
- Updated dependencies [eafdd84]
- Updated dependencies [f3d19a2]
- Updated dependencies [31c3308]
- Updated dependencies [e509f04]
- Updated dependencies [34f54fe]
- Updated dependencies [4e44f04]
- Updated dependencies [b7a14bd]
- Updated dependencies [7c9904b]
- Updated dependencies [119f33d]
- Updated dependencies [c194abb]
- Updated dependencies [19d9791]
- Updated dependencies [c665cd4]
- Updated dependencies [0383280]
- Updated dependencies [1a7c434]
- Updated dependencies [1e30d5c]
- Updated dependencies [1534f12]
- Updated dependencies [286058a]
- Updated dependencies [7c02dbd]
  - @opengeni/contracts@5.3.0
  - @opengeni/runtime@5.3.0
  - @opengeni/observability@5.3.0
  - @opengeni/db@5.3.0
  - @opengeni/config@5.3.0
  - @opengeni/sdk@5.3.0
  - @opengeni/core@5.3.0
  - @opengeni/network@5.3.0
  - @opengeni/vaults-bitwarden@5.3.0
  - @opengeni/vaults@5.3.0
  - @opengeni/vaults-keeper@5.3.0
  - @opengeni/vaults-protonpass@5.3.0
  - @opengeni/vaults-onepassword@5.3.0
  - @opengeni/capabilities@5.3.0
  - @opengeni/events@5.3.0
  - @opengeni/codemode@5.3.0
  - @opengeni/codex@5.3.0
  - @opengeni/documents@5.3.0
  - @opengeni/github@5.3.0
  - @opengeni/interaction@5.3.0
  - @opengeni/storage@5.3.0
  - @opengeni/tool-gateway@5.3.0
  - @opengeni/xai-subscription@5.3.0
  - @opengeni/agent-proto@5.3.0
  - @opengeni/decisions@5.3.0
  - @opengeni/jev@5.3.0
  - @opengeni/subscriptions@5.3.0

## 5.2.1

### Patch Changes

- Updated dependencies [e1126c2]
- Updated dependencies [fb72b9d]
- Updated dependencies [9413acc]
- Updated dependencies [2d6484c]
  - @opengeni/codex@5.2.0
  - @opengeni/db@5.2.0
  - @opengeni/contracts@5.2.0
  - @opengeni/core@5.2.0
  - @opengeni/sdk@5.2.0
  - @opengeni/config@5.2.0
  - @opengeni/runtime@5.2.0
  - @opengeni/documents@5.2.0
  - @opengeni/events@5.2.0
  - @opengeni/capabilities@5.2.0
  - @opengeni/codemode@5.2.0
  - @opengeni/github@5.2.0
  - @opengeni/interaction@5.2.0
  - @opengeni/observability@5.2.0
  - @opengeni/storage@5.2.0
  - @opengeni/tool-gateway@5.2.0
  - @opengeni/vaults@5.2.0
  - @opengeni/vaults-keeper@5.2.0
  - @opengeni/vaults-onepassword@5.2.0
  - @opengeni/vaults-protonpass@5.2.0
  - @opengeni/agent-proto@5.2.0
  - @opengeni/decisions@5.2.0
  - @opengeni/jev@5.2.0
  - @opengeni/network@5.2.0
  - @opengeni/subscriptions@5.2.0
  - @opengeni/xai-subscription@5.2.0

## 5.1.2

### Patch Changes

- Updated dependencies [4e1a73f]
- Updated dependencies [442354f]
- Updated dependencies [5d377a7]
  - @opengeni/db@5.1.0
  - @opengeni/runtime@5.1.0
  - @opengeni/sdk@5.1.0
  - @opengeni/core@5.1.0
  - @opengeni/documents@5.1.0
  - @opengeni/events@5.1.0
  - @opengeni/codemode@5.1.0
  - @opengeni/agent-proto@5.1.0
  - @opengeni/capabilities@5.1.0
  - @opengeni/codex@5.1.0
  - @opengeni/config@5.1.0
  - @opengeni/contracts@5.1.0
  - @opengeni/decisions@5.1.0
  - @opengeni/github@5.1.0
  - @opengeni/interaction@5.1.0
  - @opengeni/jev@5.1.0
  - @opengeni/network@5.1.0
  - @opengeni/observability@5.1.0
  - @opengeni/storage@5.1.0
  - @opengeni/subscriptions@5.1.0
  - @opengeni/tool-gateway@5.1.0
  - @opengeni/vaults@5.1.0
  - @opengeni/vaults-keeper@5.1.0
  - @opengeni/vaults-onepassword@5.1.0
  - @opengeni/vaults-protonpass@5.1.0
  - @opengeni/xai-subscription@5.1.0

## 5.0.2

### Patch Changes

- Updated dependencies [93bd89d]
- Updated dependencies [b331283]
- Updated dependencies [ca3f931]
- Updated dependencies [960ae8d]
- Updated dependencies [487bd43]
- Updated dependencies [3f6fd05]
- Updated dependencies [a9d20b3]
- Updated dependencies [171cdb7]
- Updated dependencies [2ffad67]
- Updated dependencies [3083c1e]
- Updated dependencies [6d29c01]
- Updated dependencies [f975174]
- Updated dependencies [4afe92f]
- Updated dependencies [217ed52]
  - @opengeni/db@5.0.0
  - @opengeni/runtime@5.0.0
  - @opengeni/events@5.0.0
  - @opengeni/sdk@5.0.0
  - @opengeni/contracts@5.0.0
  - @opengeni/core@5.0.0
  - @opengeni/documents@5.0.0
  - @opengeni/codemode@5.0.0
  - @opengeni/capabilities@5.0.0
  - @opengeni/codex@5.0.0
  - @opengeni/config@5.0.0
  - @opengeni/github@5.0.0
  - @opengeni/interaction@5.0.0
  - @opengeni/observability@5.0.0
  - @opengeni/storage@5.0.0
  - @opengeni/tool-gateway@5.0.0
  - @opengeni/vaults@5.0.0
  - @opengeni/vaults-keeper@5.0.0
  - @opengeni/vaults-onepassword@5.0.0
  - @opengeni/vaults-protonpass@5.0.0
  - @opengeni/agent-proto@5.0.0
  - @opengeni/decisions@5.0.0
  - @opengeni/jev@5.0.0
  - @opengeni/network@5.0.0
  - @opengeni/subscriptions@5.0.0
  - @opengeni/xai-subscription@5.0.0

## 4.8.0

### Patch Changes

- Updated dependencies [b0d752d]
- Updated dependencies [3089aaf]
- Updated dependencies [e2a641c]
- Updated dependencies [85fb89e]
- Updated dependencies [e4712be]
- Updated dependencies [238c599]
  - @opengeni/db@4.8.0
  - @opengeni/core@4.8.0
  - @opengeni/sdk@4.8.0
  - @opengeni/contracts@4.8.0
  - @opengeni/runtime@4.8.0
  - @opengeni/documents@4.8.0
  - @opengeni/events@4.8.0
  - @opengeni/codemode@4.8.0
  - @opengeni/capabilities@4.8.0
  - @opengeni/codex@4.8.0
  - @opengeni/config@4.8.0
  - @opengeni/github@4.8.0
  - @opengeni/interaction@4.8.0
  - @opengeni/observability@4.8.0
  - @opengeni/storage@4.8.0
  - @opengeni/tool-gateway@4.8.0
  - @opengeni/vaults@4.8.0
  - @opengeni/vaults-keeper@4.8.0
  - @opengeni/vaults-onepassword@4.8.0
  - @opengeni/vaults-protonpass@4.8.0
  - @opengeni/agent-proto@4.8.0
  - @opengeni/decisions@4.8.0
  - @opengeni/jev@4.8.0
  - @opengeni/network@4.8.0
  - @opengeni/subscriptions@4.8.0
  - @opengeni/xai-subscription@4.8.0

## 4.7.2

### Patch Changes

- 9efd9b3: On Claude Opus 5.5 and Sonnet 5.5, a progress update is no longer shown or recorded as the agent's message or reply. Claude returns only a summary of it, which could claim things the agent never wrote. It now shows as a thought, and when a person's turn has no real reply before `wait_for_input`, the agent is asked to write one instead of the summary being used.
- 8301382: A sub-session's question can now be answered by the person or by the parent agent, and the first answer wins. The parent's `child_requires_action` notice now carries each question's id, kind, prompt and option ids and labels (never secret specs), so the parent can answer with `session_human_input_respond` without reading the sub-session's history. The notice now also wakes an idle parent that has no goal. An agent whose answer arrives after someone else's gets `outcome: "unchanged"` with `alreadyAnswered: true`, who answered, and a warning not to answer again; before, it got a success-looking `replayed` result. The `user.humanInputResponse` event records whether a person, API key, agent or the system answered. The agent instructions and the `request_human_input` and `session_human_input_respond` descriptions now say that a parent answers when it can from its task context, leaves questions only a person can answer (decisions, preferences, credentials, approvals) to the person, and never answers on the person's behalf. The conversation now says "Agent answered" instead of "You answered" when an agent gave the answer.
- Updated dependencies [c6499fc]
- Updated dependencies [9efd9b3]
- Updated dependencies [a6a1dac]
- Updated dependencies [106b430]
- Updated dependencies [7892bb5]
- Updated dependencies [8301382]
- Updated dependencies [61ec823]
- Updated dependencies [b3fc68b]
  - @opengeni/runtime@4.7.2
  - @opengeni/contracts@4.7.2
  - @opengeni/db@4.7.2
  - @opengeni/sdk@4.7.2
  - @opengeni/codemode@4.7.2
  - @opengeni/vaults-onepassword@4.7.2
  - @opengeni/core@4.7.2
  - @opengeni/capabilities@4.7.2
  - @opengeni/codex@4.7.2
  - @opengeni/config@4.7.2
  - @opengeni/documents@4.7.2
  - @opengeni/events@4.7.2
  - @opengeni/github@4.7.2
  - @opengeni/interaction@4.7.2
  - @opengeni/observability@4.7.2
  - @opengeni/storage@4.7.2
  - @opengeni/tool-gateway@4.7.2
  - @opengeni/vaults@4.7.2
  - @opengeni/vaults-keeper@4.7.2
  - @opengeni/vaults-protonpass@4.7.2
  - @opengeni/agent-proto@4.7.2
  - @opengeni/decisions@4.7.2
  - @opengeni/jev@4.7.2
  - @opengeni/network@4.7.2
  - @opengeni/subscriptions@4.7.2
  - @opengeni/xai-subscription@4.7.2

## 4.7.1

### Patch Changes

- Updated dependencies [2138bba]
  - @opengeni/db@4.7.1
  - @opengeni/core@4.7.1
  - @opengeni/documents@4.7.1
  - @opengeni/events@4.7.1
  - @opengeni/agent-proto@4.7.1
  - @opengeni/capabilities@4.7.1
  - @opengeni/codemode@4.7.1
  - @opengeni/codex@4.7.1
  - @opengeni/config@4.7.1
  - @opengeni/contracts@4.7.1
  - @opengeni/decisions@4.7.1
  - @opengeni/github@4.7.1
  - @opengeni/interaction@4.7.1
  - @opengeni/jev@4.7.1
  - @opengeni/network@4.7.1
  - @opengeni/observability@4.7.1
  - @opengeni/runtime@4.7.1
  - @opengeni/sdk@4.7.1
  - @opengeni/storage@4.7.1
  - @opengeni/subscriptions@4.7.1
  - @opengeni/tool-gateway@4.7.1
  - @opengeni/vaults@4.7.1
  - @opengeni/vaults-keeper@4.7.1
  - @opengeni/vaults-onepassword@4.7.1
  - @opengeni/vaults-protonpass@4.7.1
  - @opengeni/xai-subscription@4.7.1

## 4.7.0

### Patch Changes

- 7308de5: Rolling deploys no longer restart running agent turns. A turn worker that is shutting down stops taking new work at once and lets its in-flight turns finish normally for up to 90 seconds (`OPENGENI_TURN_WORKER_SHUTDOWN_GRACE_MS`) before checkpointing any remaining turn for recovery on another worker; the Temporal force stop follows at 105 seconds (`OPENGENI_TURN_WORKER_SHUTDOWN_FORCE_MS`). Control workers keep their 5-second natural window. The worker process now exits as soon as its drain and resource cleanup finish instead of waiting for leftover open handles, so old pods no longer stay `Terminating` until Kubernetes kills them. The Helm chart surges a replacement turn pod before removing an old one and renders both settings from `worker.turns.shutdown`, derived from the turn pod's termination grace (120 seconds by default) when unset.
- Updated dependencies [bf88717]
- Updated dependencies [31ef5b7]
- Updated dependencies [31095f1]
- Updated dependencies [5e3fb3c]
- Updated dependencies [0e9e59e]
- Updated dependencies [afb32f5]
- Updated dependencies [1ea2039]
- Updated dependencies [7308de5]
- Updated dependencies [b8452ee]
  - @opengeni/runtime@4.7.0
  - @opengeni/db@4.7.0
  - @opengeni/config@4.7.0
  - @opengeni/core@4.7.0
  - @opengeni/contracts@4.7.0
  - @opengeni/documents@4.7.0
  - @opengeni/events@4.7.0
  - @opengeni/github@4.7.0
  - @opengeni/storage@4.7.0
  - @opengeni/capabilities@4.7.0
  - @opengeni/codemode@4.7.0
  - @opengeni/codex@4.7.0
  - @opengeni/interaction@4.7.0
  - @opengeni/observability@4.7.0
  - @opengeni/sdk@4.7.0
  - @opengeni/tool-gateway@4.7.0
  - @opengeni/vaults@4.7.0
  - @opengeni/vaults-keeper@4.7.0
  - @opengeni/vaults-onepassword@4.7.0
  - @opengeni/vaults-protonpass@4.7.0
  - @opengeni/agent-proto@4.7.0
  - @opengeni/decisions@4.7.0
  - @opengeni/jev@4.7.0
  - @opengeni/network@4.7.0
  - @opengeni/subscriptions@4.7.0
  - @opengeni/xai-subscription@4.7.0

## 4.6.1

### Patch Changes

- Updated dependencies [e7ca55f]
- Updated dependencies [d0eb91c]
  - @opengeni/sdk@4.6.0
  - @opengeni/db@4.6.0
  - @opengeni/codemode@4.6.0
  - @opengeni/runtime@4.6.0
  - @opengeni/core@4.6.0
  - @opengeni/documents@4.6.0
  - @opengeni/events@4.6.0
  - @opengeni/agent-proto@4.6.0
  - @opengeni/capabilities@4.6.0
  - @opengeni/codex@4.6.0
  - @opengeni/config@4.6.0
  - @opengeni/contracts@4.6.0
  - @opengeni/decisions@4.6.0
  - @opengeni/github@4.6.0
  - @opengeni/interaction@4.6.0
  - @opengeni/jev@4.6.0
  - @opengeni/network@4.6.0
  - @opengeni/observability@4.6.0
  - @opengeni/storage@4.6.0
  - @opengeni/subscriptions@4.6.0
  - @opengeni/tool-gateway@4.6.0
  - @opengeni/vaults@4.6.0
  - @opengeni/vaults-keeper@4.6.0
  - @opengeni/vaults-onepassword@4.6.0
  - @opengeni/vaults-protonpass@4.6.0
  - @opengeni/xai-subscription@4.6.0

## 4.5.0

### Patch Changes

- f818ef2: Turns on an owned sandbox start the model sooner. Repository clones, rig setup and credential hooks now run alongside file delivery and model-input preparation instead of after them, and the first model request waits only for whichever finishes last. What the model sees, and its order, is unchanged.
- Updated dependencies [6c7b552]
- Updated dependencies [cfefee3]
- Updated dependencies [f838cb7]
- Updated dependencies [65fc9ab]
- Updated dependencies [e142b9e]
- Updated dependencies [1b8ca50]
- Updated dependencies [debd64e]
- Updated dependencies [acbf24e]
- Updated dependencies [3e4426e]
- Updated dependencies [68c3907]
- Updated dependencies [e38f20d]
- Updated dependencies [e22eeca]
- Updated dependencies [bce44cc]
- Updated dependencies [4e8a749]
- Updated dependencies [d0bc2d6]
- Updated dependencies [60e9756]
- Updated dependencies [51d84b7]
  - @opengeni/runtime@4.5.0
  - @opengeni/codemode@4.5.0
  - @opengeni/db@4.5.0
  - @opengeni/config@4.5.0
  - @opengeni/core@4.5.0
  - @opengeni/contracts@4.5.0
  - @opengeni/sdk@4.5.0
  - @opengeni/interaction@4.5.0
  - @opengeni/subscriptions@4.5.0
  - @opengeni/documents@4.5.0
  - @opengeni/events@4.5.0
  - @opengeni/github@4.5.0
  - @opengeni/storage@4.5.0
  - @opengeni/capabilities@4.5.0
  - @opengeni/codex@4.5.0
  - @opengeni/observability@4.5.0
  - @opengeni/tool-gateway@4.5.0
  - @opengeni/vaults@4.5.0
  - @opengeni/vaults-keeper@4.5.0
  - @opengeni/vaults-onepassword@4.5.0
  - @opengeni/vaults-protonpass@4.5.0
  - @opengeni/agent-proto@4.5.0
  - @opengeni/decisions@4.5.0
  - @opengeni/jev@4.5.0
  - @opengeni/network@4.5.0
  - @opengeni/xai-subscription@4.5.0

## 4.4.1

### Minor Changes

- e697879: Make Knowledge search eager for new configured sessions where search is already
  available, without changing existing sessions' saved tool selections. Reduce
  search schema overhead and default MCP searches to five results instead of 20.
  Model callers receive discovery cards with short snippets; use knowledge_get
  for full text, citation revision IDs and update versions. Codemode retains the
  complete result shape, HTTP list defaults are unchanged, and previously stored
  model results are never re-rendered. Existing explicitly eager search tools can
  incur a one-time schema-prefix cache miss after upgrade.

### Patch Changes

- 4a48ec3: A retried context checkpoint request keeps its cause. Each retry, and the failure after the retries run out, now records the checkpoint diagnostics (transport code, status and request), and for a timeout its timeout class, request and whether a response arrived, so the session reports an unresponsive provider instead of a generic outage.
- a891c5a: A chat no longer fails when the context checkpoint (compaction) request is cut off: a stream that ends without a final event or times out now retries the same turn through the usual bounded provider recovery. These failures stay terminal on ordinary model requests, where a replay could repeat model or tool effects; a checkpoint request only summarizes, so it is safe to send again.
- 7c8a57d: Avoid unused Skill preparation for turns with Skills disabled or no bundled Skills selected, reuse caller-scoped metadata within full-detail session MCP reads, and repair stranded reasoning runs in one pass. Existing tool selection, live authority checks, model inputs and recoverable tool-call pairing remain unchanged.
- 9ba6486: When a turn fails because one of Opengeni's own database checks refused it, the failure now records which check refused it: the database function names and line numbers on the call chain, for example `admit_turn_resources:31`. Before, the record kept only the error code. The refusal message and SQL text are still never copied. A one-off permission refusal can now be traced after the fact without server logs.
- 9979e45: When an optional integration (a connected MCP server) can't connect or list its tools during a turn, tool search and tool list results now name it with a short reason, such as "connected but could not list its tools (HTTP 401); its connection may need to be signed in again". Before, its tools simply vanished: a search found nothing, and the agent told the person it had no access instead of saying the integration was failing.
- a75f55e: A lost sandbox now recovers by itself on every managed backend, not only Modal. Docker, compute and the other hosted providers restore their latest verified checkpoint automatically, with the same "files may be older" warning Modal already gives. A session continues on an empty workspace only with proof that the lost sandbox is really gone: the compute control plane's own answer, a Docker workspace directory that the same daemon shows deleted, or a provider lifetime that has run out. A single transient or false "not found" (for example during host memory pressure) can therefore at most restore a checkpoint and never empties a workspace by itself. A failed rebuild after a loss keeps that loss on record instead of silently starting the session on an empty workspace, so the person who controls the chat can still choose Retry or an empty workspace without any database repair. `SandboxRecoverySelection.artifactId` is now nullable, because a portable checkpoint has no native artifact.
- 4ef0433: A turn that a worker restart interrupts while it is running sandbox commands, for example downloading attached files at startup, now resumes on another worker. Before, it failed with the bare message "WORKER_SHUTDOWN", because the cancellation arrived wrapped in the sandbox command's own error and didn't take the shutdown recovery path.
- Updated dependencies [6930cf0]
- Updated dependencies [2677b14]
- Updated dependencies [032d671]
- Updated dependencies [d705817]
- Updated dependencies [d948555]
- Updated dependencies [e697879]
- Updated dependencies [11e56da]
- Updated dependencies [7c8a57d]
- Updated dependencies [9ba6486]
- Updated dependencies [524ddde]
- Updated dependencies [b58a428]
- Updated dependencies [005c442]
- Updated dependencies [9c25110]
- Updated dependencies [926e0b8]
- Updated dependencies [eec0cab]
- Updated dependencies [25d1500]
- Updated dependencies [9a3df31]
- Updated dependencies [73a4ad9]
- Updated dependencies [dbc847f]
- Updated dependencies [ec6a821]
- Updated dependencies [a9a54f4]
- Updated dependencies [f1a619f]
- Updated dependencies [9979e45]
- Updated dependencies [d295544]
- Updated dependencies [614c744]
- Updated dependencies [81a516c]
- Updated dependencies [60e031c]
- Updated dependencies [9c0c6d1]
- Updated dependencies [81e817c]
- Updated dependencies [2581842]
- Updated dependencies [ea21aa0]
- Updated dependencies [6282659]
- Updated dependencies [a75f55e]
- Updated dependencies [f4508d6]
- Updated dependencies [f0c2065]
- Updated dependencies [84c8b32]
- Updated dependencies [9850b5b]
- Updated dependencies [84b1a18]
- Updated dependencies [47dbfdf]
- Updated dependencies [aa280c9]
  - @opengeni/core@4.4.0
  - @opengeni/db@4.4.0
  - @opengeni/runtime@4.4.0
  - @opengeni/contracts@4.4.0
  - @opengeni/sdk@4.4.0
  - @opengeni/config@4.4.0
  - @opengeni/subscriptions@4.4.0
  - @opengeni/tool-gateway@4.4.0
  - @opengeni/documents@4.4.0
  - @opengeni/events@4.4.0
  - @opengeni/capabilities@4.4.0
  - @opengeni/codemode@4.4.0
  - @opengeni/codex@4.4.0
  - @opengeni/github@4.4.0
  - @opengeni/interaction@4.4.0
  - @opengeni/observability@4.4.0
  - @opengeni/storage@4.4.0
  - @opengeni/vaults@4.4.0
  - @opengeni/vaults-keeper@4.4.0
  - @opengeni/vaults-onepassword@4.4.0
  - @opengeni/vaults-protonpass@4.4.0
  - @opengeni/agent-proto@4.4.0
  - @opengeni/decisions@4.4.0
  - @opengeni/jev@4.4.0
  - @opengeni/network@4.4.0
  - @opengeni/xai-subscription@4.4.0

## 4.3.1

### Minor Changes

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

### Patch Changes

- 75101c9: Agents answer requested briefs, letters, plans and reports in chat, and create a document only when the person asks for a document or file (for example a DOCX or PDF), asks to edit an existing document, or the result is too long to read comfortably in chat. Before, "clearly meant to be kept or shared" let an agent turn a request like "write a one-page project brief" into a document: about 80 seconds and several document tool calls instead of a 15-second chat answer, with only a link left in the conversation.
- 2d1350b: Commit tool receipts with their timeline events and retire completed receipts with stable conversation history, removing duplicate attempt fences without changing model-visible history or parallel-result durability.
- b1a5fad: Make model-call-fact reconciliation resumable and bounded by input pages instead
  of a full-history join. Preserve existing facts and billing ledgers, persist
  progress atomically, and join database work to the maintenance caller's existing
  deadline and cancellation. Preserve shorter configured statement timeouts.
  After the initial historical sweep, process commit-coupled arrivals instead of
  repeatedly rescanning the lookback window. Delayed events reopen unresolved keys.

  Apply rolling migrations 0890–0894 before starting the new worker. Direct callers
  of `reconcileModelCallFacts` must continue while `truncated` is true: counts are
  per-page resolved gaps, and a page can have more work with zero gaps. Maintenance
  cancellation requires the `createDb` postgres.js adapter; unsupported injected
  drivers fail explicitly rather than leaving detached database work running.

- f1fd83b: Attached files now arrive on sandbox backends that cannot mount object storage, such as the compute backend. Capability descriptors replace `nativeBucketMount: boolean` with `bucketMount: "native" | "in-container" | "none"`; a `"none"` backend always receives files as pre-signed downloads before the first model request, as Connected Machines already did.
- c2cbeae: An idle sandbox now drains even when an API request (Files, Terminal, Browser and similar) died mid-operation and left its request open. Before, the holder reaper removed the dead request's holder but kept its request, and that request refused every capture of the box: Modal boxes ran until the provider deadline, and Docker boxes stayed draining forever. Docker drains also capture requests left by a crashed turn worker now: the drain removes the exact container before it reads the host workspace, so the capture is a point-in-time image, as Modal snapshots already are.
- d1de8b4: Honor explicit provider-dispatch catalog preparation even when all MCP servers
  are already connected. Keep eager schemas available before the first request,
  and join the same catalog completion fence before tool execution and cleanup.
  Use the shared transport's dispatch notification after admission and transport
  setup on both native subscription and generic model routes.
  Compile a tool's input and output validators together on its first call, before
  authorization or execution, instead of compiling every unused tool at startup.
  Malformed schemas now fail that tool's call rather than catalog preparation.
- 559eaa8: Remove unused Drizzle relational-schema registration from `createDb`, avoiding hundreds of query-builder allocations on every transaction. SQL, row-level security, and commit boundaries are unchanged.

  Breaking: the exported `Database` port and its transaction callbacks no longer expose `db.query.<table>`. Use explicit-table queries instead, for example `db.select().from(schema.sessions).where(eq(schema.sessions.id, id))`. Hosts may still inject their own schema-configured Drizzle handles and use relational queries through their original handle; Opengeni's structural port only needs explicit-table builders.

- d8289f0: Avoid transferring unused frozen session, turn and attempt data for tool receipt and operation checkpoints. Mutation callers can explicitly request the existing narrow event-fence projection; plain callbacks still receive full rows. Lock order, authority decisions, atomic receipt/event persistence and replayed model history are unchanged.
- 7517fbc: Organization owners and admins can now connect OpenAI and Azure OpenAI once for the whole organization in Organization settings → Models, next to the other organization providers. OpenAI stores an encrypted API key; Azure OpenAI stores an encrypted key plus the Azure resource endpoint. Admins add the organization's OpenAI model IDs or Azure deployments as its models, and each is checked with the organization's key (and Azure endpoint) before it is saved. The models (`organization-openai/<model>` and `organization-azure-openai/<deployment>`) inherit into the organization's current and future shared workspaces (Personal workspaces stay local), work for sessions created through the web app and the public API, and are billed to the organization's own provider account with no Opengeni credits. `OrganizationModelProviderKind` and `ModelConnectionAccessKind` gain `openai` and `azure_openai`; organization provider connection requests and responses gain an optional `endpoint` (Azure only). A missing or revoked connection fails closed and never falls back to deployment credentials. Host `OPENGENI_MODEL_PROVIDERS_JSON` can no longer use the reserved `organization-openai` or `organization-azure-openai` provider ids. Rolling migration `0898_organization_direct_openai_model_providers.sql` widens the provider-kind, lifecycle-fact and analytics allow-lists and adds the nullable endpoint columns.

  An organization ElevenLabs key no longer counts as an OpenRouter access policy when a workspace's model restrictions are read.

- b1a2e5b: Agents now edit a Word, Excel, PDF or PowerPoint file the user sends to be changed directly in the sandbox with ordinary tools (python-docx, openpyxl, pandoc, LibreOffice), check it and publish it, and make a newly requested file in such a format the same way unless the artifact export tool lists that format. Before, an agent asked for a Word or Excel file built a native artifact and then reported that export was unavailable, and a sent file the document importer could not read was returned unchanged.
- 4199cd5: A move to another machine that the running turn attempt cannot serve (another workspace root, or a home it cannot reach) now ends the attempt cleanly between tool batches, before the model is asked for its next step. Previously the next batch's first sandbox call failed the attempt, discarding that whole model response, including sibling calls that had already run. A sandbox call in the same batch as the move that is refused before it reaches any machine now returns a result saying it did not start, so every call in the batch has a certain outcome.
- Updated dependencies [75101c9]
- Updated dependencies [e907c46]
- Updated dependencies [2d1350b]
- Updated dependencies [cca885b]
- Updated dependencies [29a1d94]
- Updated dependencies [31c6406]
- Updated dependencies [1b1805f]
- Updated dependencies [b1a5fad]
- Updated dependencies [a363a8c]
- Updated dependencies [49f2177]
- Updated dependencies [bb438b0]
- Updated dependencies [29a1d94]
- Updated dependencies [3d83bfd]
- Updated dependencies [3fbbe43]
- Updated dependencies [d142e5b]
- Updated dependencies [0e135b2]
- Updated dependencies [03947ed]
- Updated dependencies [5e32e0f]
- Updated dependencies [cd3fdb2]
- Updated dependencies [74f6ab1]
- Updated dependencies [f1fd83b]
- Updated dependencies [ed3a64c]
- Updated dependencies [659c01a]
- Updated dependencies [c8c2ca9]
- Updated dependencies [d776a1f]
- Updated dependencies [bf39d5e]
- Updated dependencies [b7ee3dc]
- Updated dependencies [fda625e]
- Updated dependencies [f47e3b2]
- Updated dependencies [b8aaefa]
- Updated dependencies [c2cbeae]
- Updated dependencies [d1de8b4]
- Updated dependencies [2acb52c]
- Updated dependencies [2963eca]
- Updated dependencies [374dd81]
- Updated dependencies [91329fc]
- Updated dependencies [ec0855c]
- Updated dependencies [1ce8ea5]
- Updated dependencies [46a2ef3]
- Updated dependencies [579239a]
- Updated dependencies [ffe09c2]
- Updated dependencies [1b57d74]
- Updated dependencies [277c99c]
- Updated dependencies [b20c9b2]
- Updated dependencies [70f0522]
- Updated dependencies [dc9a23b]
- Updated dependencies [c236847]
- Updated dependencies [a252bf9]
- Updated dependencies [18030c8]
- Updated dependencies [23fed2a]
- Updated dependencies [29a1d94]
- Updated dependencies [95c5219]
- Updated dependencies [8c58607]
- Updated dependencies [eeab39f]
- Updated dependencies [8f66667]
- Updated dependencies [ebdd6dc]
- Updated dependencies [f83cd2a]
- Updated dependencies [4a2e10f]
- Updated dependencies [559eaa8]
- Updated dependencies [00a0865]
- Updated dependencies [e4915c1]
- Updated dependencies [1d62cf3]
- Updated dependencies [5934780]
- Updated dependencies [6794bf2]
- Updated dependencies [1e63001]
- Updated dependencies [9eae8df]
- Updated dependencies [d3996f9]
- Updated dependencies [fa5347a]
- Updated dependencies [d8289f0]
- Updated dependencies [dc1dd93]
- Updated dependencies [a00e4bb]
- Updated dependencies [d8761a7]
- Updated dependencies [16781e5]
- Updated dependencies [0432630]
- Updated dependencies [27a5a89]
- Updated dependencies [7517fbc]
- Updated dependencies [6f150d1]
- Updated dependencies [29a1d94]
- Updated dependencies [9ff7e74]
- Updated dependencies [18030c8]
- Updated dependencies [59a90e2]
- Updated dependencies [9976132]
- Updated dependencies [427f2a5]
- Updated dependencies [b45d380]
- Updated dependencies [0cc6b93]
- Updated dependencies [724b529]
- Updated dependencies [bc64dbb]
- Updated dependencies [2058cd3]
- Updated dependencies [3915617]
- Updated dependencies [908c0d3]
- Updated dependencies [4fadd37]
- Updated dependencies [9508318]
- Updated dependencies [29a1d94]
- Updated dependencies [726c332]
- Updated dependencies [b1a2e5b]
- Updated dependencies [390562e]
- Updated dependencies [a1265ca]
- Updated dependencies [7b1da5b]
- Updated dependencies [734ad21]
- Updated dependencies [4199cd5]
- Updated dependencies [017121f]
- Updated dependencies [7851b64]
- Updated dependencies [cc0d008]
- Updated dependencies [d21ada4]
- Updated dependencies [72e00f6]
- Updated dependencies [a78e908]
- Updated dependencies [6e61993]
- Updated dependencies [1bc6fe5]
- Updated dependencies [72e032c]
- Updated dependencies [d0c8261]
- Updated dependencies [a82b6a4]
- Updated dependencies [a5d6f8a]
- Updated dependencies [06b8b74]
- Updated dependencies [b95784c]
- Updated dependencies [d6a83bc]
- Updated dependencies [83a467d]
- Updated dependencies [22e3585]
- Updated dependencies [b603f10]
- Updated dependencies [67262de]
- Updated dependencies [db09421]
- Updated dependencies [e6b2285]
- Updated dependencies [1b76e0d]
  - @opengeni/runtime@4.3.0
  - @opengeni/observability@4.3.0
  - @opengeni/db@4.3.0
  - @opengeni/events@4.3.0
  - @opengeni/core@4.3.0
  - @opengeni/sdk@4.3.0
  - @opengeni/config@4.3.0
  - @opengeni/decisions@4.3.0
  - @opengeni/jev@4.3.0
  - @opengeni/contracts@4.3.0
  - @opengeni/agent-proto@4.3.0
  - @opengeni/vaults-protonpass@4.3.0
  - @opengeni/network@4.3.0
  - @opengeni/tool-gateway@4.3.0
  - @opengeni/codex@4.3.0
  - @opengeni/subscriptions@4.3.0
  - @opengeni/documents@4.3.0
  - @opengeni/codemode@4.3.0
  - @opengeni/github@4.3.0
  - @opengeni/storage@4.3.0
  - @opengeni/capabilities@4.3.0
  - @opengeni/interaction@4.3.0
  - @opengeni/vaults@4.3.0
  - @opengeni/vaults-keeper@4.3.0
  - @opengeni/vaults-onepassword@4.3.0
  - @opengeni/xai-subscription@4.3.0

## 4.2.0

### Patch Changes

- 7dcb1d5: Making room on a full browser controller is now safer. A browser is saved to make room only if it is still idle, active on the same controller and free of other operations at the moment it is claimed, and a browser another request already saved no longer counts as room made. A failure while preparing the save returns the browser to active instead of leaving it stuck suspending. Downloads kept when any browser is saved stay private to the owner of a private chat instead of becoming workspace files, even when another person's request made the room, and are read back as that owner once the request is authorized for the chat. Keeping downloads no longer risks the save expiring before capture. The memory-based browser limit now honours memory limits on the controller's own nested cgroup and its ancestors, wherever the cgroup hierarchy is mounted.
- a336e51: Keep session title generation independent of conversation handover. Steer and cancellation no longer wait for a title or cancel it; a durable metadata operation retains the accepted provider account, request custody, usage accounting and human-title precedence across recovery.
- a961825: Start pre-dispatch timing only at SDK model entry. Native-provider transport admission rechecks after dispatch no longer count the previous response and tool work as preparation for the next call. Authorization checks, provider requests, and existing persisted measurements are unchanged.
- 6c603cb: A forked chat runs on the same Connected Machine and working directory as the chat it was forked from, when the person forking may use that machine, so its first message no longer fails with an internal sandbox error. Someone else's personal machine is never carried over, and a personal machine still asks its owner for approval in the fork just as it does in any other chat. A chat that runs on Connected Machines but has no machine selected, on a deployment without a managed sandbox, now says so and asks for a machine instead of failing with "no agentId bound".
- Updated dependencies [641e179]
- Updated dependencies [641e179]
- Updated dependencies [7dcb1d5]
- Updated dependencies [e189078]
- Updated dependencies [49b121d]
- Updated dependencies [b02f045]
- Updated dependencies [aebb860]
- Updated dependencies [c27cffc]
- Updated dependencies [93e20fe]
- Updated dependencies [641e179]
- Updated dependencies [1830cf0]
- Updated dependencies [507caf7]
- Updated dependencies [8c38fe4]
- Updated dependencies [e018445]
- Updated dependencies [b8d5b64]
- Updated dependencies [a336e51]
- Updated dependencies [5715a3e]
- Updated dependencies [4c90154]
- Updated dependencies [523bac6]
- Updated dependencies [47eeb80]
- Updated dependencies [78bd3fd]
- Updated dependencies [641e179]
- Updated dependencies [da09a6e]
- Updated dependencies [32c356f]
- Updated dependencies [dfd0ce5]
- Updated dependencies [641e179]
- Updated dependencies [184167c]
- Updated dependencies [6c603cb]
- Updated dependencies [fd7e63f]
- Updated dependencies [ac63730]
- Updated dependencies [daec93b]
- Updated dependencies [25c316a]
  - @opengeni/runtime@4.2.0
  - @opengeni/db@4.2.0
  - @opengeni/core@4.2.0
  - @opengeni/codemode@4.2.0
  - @opengeni/subscriptions@4.2.0
  - @opengeni/contracts@4.2.0
  - @opengeni/config@4.2.0
  - @opengeni/sdk@4.2.0
  - @opengeni/agent-proto@4.2.0
  - @opengeni/events@4.2.0
  - @opengeni/observability@4.2.0
  - @opengeni/documents@4.2.0
  - @opengeni/capabilities@4.2.0
  - @opengeni/codex@4.2.0
  - @opengeni/github@4.2.0
  - @opengeni/interaction@4.2.0
  - @opengeni/storage@4.2.0
  - @opengeni/tool-gateway@4.2.0
  - @opengeni/vaults@4.2.0
  - @opengeni/vaults-keeper@4.2.0
  - @opengeni/vaults-onepassword@4.2.0
  - @opengeni/vaults-protonpass@4.2.0
  - @opengeni/jev@4.2.0
  - @opengeni/network@4.2.0
  - @opengeni/xai-subscription@4.2.0

## 4.1.3

### Patch Changes

- 18c8700: Re-read scheduled-task execution and authority after a concurrent task-head change rejects fresh producer admission, so simultaneous cold reusable runs converge without waiting for an activity retry. Preserve the exact database authority fence and accepted-producer replay.
- Updated dependencies [1e77fbc]
- Updated dependencies [3beb7bc]
- Updated dependencies [175f595]
- Updated dependencies [404e017]
  - @opengeni/runtime@4.1.2
  - @opengeni/db@4.1.2
  - @opengeni/sdk@4.1.2
  - @opengeni/core@4.1.2
  - @opengeni/documents@4.1.2
  - @opengeni/events@4.1.2
  - @opengeni/codemode@4.1.2
  - @opengeni/agent-proto@4.1.2
  - @opengeni/capabilities@4.1.2
  - @opengeni/codex@4.1.2
  - @opengeni/config@4.1.2
  - @opengeni/contracts@4.1.2
  - @opengeni/github@4.1.2
  - @opengeni/interaction@4.1.2
  - @opengeni/jev@4.1.2
  - @opengeni/network@4.1.2
  - @opengeni/observability@4.1.2
  - @opengeni/storage@4.1.2
  - @opengeni/subscriptions@4.1.2
  - @opengeni/tool-gateway@4.1.2
  - @opengeni/vaults@4.1.2
  - @opengeni/vaults-keeper@4.1.2
  - @opengeni/vaults-onepassword@4.1.2
  - @opengeni/vaults-protonpass@4.1.2
  - @opengeni/xai-subscription@4.1.2

## 4.1.1

### Patch Changes

- e3fcf29: Prepare reusable Codex model entitlements alongside accepted-turn settings reads without renewing credentials before admission. Keep the normal live placement check, and distinguish claim database admission and nested account-resolution costs in startup diagnostics.
- 84688e2: Reuse familiar Codex prompt prefixes across sessions for the same person in a workspace by separating Responses cache affinity from session identity. Keep request bodies, per-session cache keys, conversation sockets, and continuation chains unchanged.
- f20f60c: Retry transient database connection admission with bounded jittered backoff and
  recover running turns after PostgreSQL refuses connections with SQLSTATE 53300.
  Never replay entered callbacks or uncertain commits, and keep permanent data and
  authentication errors non-retryable. Existing error messages remain unchanged.
- 9be9a82: Steer reaches the agent within seconds and no longer kills work in progress. A model request still generating when a Steer arrives is cut short: assistant messages the provider had completed stay in history, unfinished text and unstarted tool calls are dropped, and the next request carries the Steer on the unchanged history. Short tool calls finish; long `exec_command`/`write_stdin`, `command_wait`/`command_read` and `session_wait` waits return early with their handle while the work keeps running (`session_wait` reports kind `steer`). The turn then hands over (`turn.superseded` with reason `steer`, `atModelStep: true` and, for a cut-off answer, `cutOffText`) and the Steer runs next. Several Steers are read together, in the order they were sent. Agent Steer (`session_steer`) behaves the same way. Queue (an ordinary Send) is unchanged and still runs after the whole turn. Custom model transports can honour preemption with the exported `isModelPreempted` and `preemptedResponseDone`.

  The web and React Native session screens show a Steer only as the person's message: no status row, chip or "Send now". API callers can still stop the running attempt with `interrupt: true` on `steerQueueItem` on the turn that `steerMessage` returned. A new workspace setting `busySend` (`queue` by default, or `steer`) and a matching `busySend` option on `useComposer`, `SessionConversation` composer options and `useOpenGeniNativeSession` let a product make a normal Send act as Steer while the agent is busy; Cmd/Ctrl+Enter then does the other one.

- Updated dependencies [a254a76]
- Updated dependencies [373f408]
- Updated dependencies [afff3f9]
- Updated dependencies [6156fab]
- Updated dependencies [e6f56a1]
- Updated dependencies [84688e2]
- Updated dependencies [04019de]
- Updated dependencies [cf899f4]
- Updated dependencies [cf899f4]
- Updated dependencies [c602300]
- Updated dependencies [e4e30b8]
- Updated dependencies [7837e4f]
- Updated dependencies [57e3a3e]
- Updated dependencies [89ac8a8]
- Updated dependencies [781a3c1]
- Updated dependencies [f20f60c]
- Updated dependencies [91dc10d]
- Updated dependencies [9be9a82]
- Updated dependencies [3b980e6]
- Updated dependencies [523d8f9]
  - @opengeni/core@4.1.0
  - @opengeni/db@4.1.0
  - @opengeni/runtime@4.1.0
  - @opengeni/contracts@4.1.0
  - @opengeni/sdk@4.1.0
  - @opengeni/codex@4.1.0
  - @opengeni/config@4.1.0
  - @opengeni/agent-proto@4.1.0
  - @opengeni/codemode@4.1.0
  - @opengeni/vaults-protonpass@4.1.0
  - @opengeni/documents@4.1.0
  - @opengeni/events@4.1.0
  - @opengeni/capabilities@4.1.0
  - @opengeni/github@4.1.0
  - @opengeni/interaction@4.1.0
  - @opengeni/observability@4.1.0
  - @opengeni/storage@4.1.0
  - @opengeni/tool-gateway@4.1.0
  - @opengeni/vaults@4.1.0
  - @opengeni/vaults-keeper@4.1.0
  - @opengeni/vaults-onepassword@4.1.0
  - @opengeni/jev@4.1.0
  - @opengeni/network@4.1.0
  - @opengeni/subscriptions@4.1.0
  - @opengeni/xai-subscription@4.1.0

## 4.0.4

### Patch Changes

- e428801: Completed browser downloads stay saveable after the browser is suspended. Suspension removes the browser's working directory, so before an explicit suspend or an automatic idle or deadline save, each completed download is now kept as a workspace file. Listing, reading and saving a download then work while the browser is suspended, after it resumes on a new controller, and after the task moves to another machine, which imports the file from storage. A download that cannot be kept is logged and never blocks the suspension.
- 2e4cf2a: Codex model requests no longer wait for a usage-limits read before each dispatch. The extra-credit guard now refuses a request only when usage observed this turn, from the headers every Codex response carries, shows an included window fully used and not yet reset, unless credit spending is allowed. Unknown usage admits the request, and connections already known to be exhausted are still not placed.
- 88459ff: A Codex turn now opens its conversation's Responses WebSocket while the rest of the turn prepares, so the first model request no longer waits for the handshake (about half a second on a new connection). A request that arrives while that handshake is still in progress waits for it instead of opening a second connection, and the model SDK's own telemetry headers no longer split a conversation's connection.
- d5b0003: Close session workflows after a verified worker-scoped deletion instead of polling forever. Preserve unavailable/RLS-hidden observations and legacy Temporal replay, and let idle/failure settlement, late dispatch recovery and input-wait settlement finish harmlessly when their session was deleted.
- eeab688: Preserve an accepted turn's Personal Knowledge scope when its chat is shared, including subscription failover and Retry. Keep its existing snapshot and owner authority, apply current settings to new turns, and explain genuinely incompatible scope changes without reopening the same failed turn.
- 47584d8: Each streamed model call now records how long it took: Opengeni's own work before dispatch, time to first token, time to first answer text and total duration, in milliseconds. The worker stores them on the call's usage event and its Insights fact (four nullable integer columns added without a table rewrite), so model speed and output tokens per second can be analysed per call later. Older calls and calls the worker did not stream stay unknown.
- 1d24639: Reserve persistent Responses sockets for explicitly scoped conversation requests so title side requests cannot displace a warmed main connection or continuation chain. Add immutable request-receipt snapshots of local dispatch/socket timing and allowlisted response-scoped server timing, without changing model request content, prewarming, retries, or custody.
- a34aebb: Responses WebSocket requests continue the previous response on the same connection: when a request extends the last completed response exactly, it sends `previous_response_id` and only the new input items, and falls back to the full request otherwise or when the provider no longer holds that response. The transport now serves the OpenAI API (`/v1/responses`) and Azure OpenAI's v1 API (`/openai/v1/responses`) as well as the Codex subscription, with one connection per conversation (`OPENGENI_OPENAI_RESPONSES_WEBSOCKET_ENABLED`, default on). Other OpenAI-compatible hosts stay on HTTP. Each request's transport label and the model-request phase metrics say whether the input was full or incremental.

  Share lifecycle and failure policy in the network package. Use the JavaScript WebSocket implementation to release sent buffers, retain only continuation fingerprints, coalesce concurrent handshakes, and retire idle connections when credentials change. The existing durable model-step retry budget owns dropped responses; its final retry uses HTTP, with no additional retry budget or timer-based cooldown. HTTP remains selected through turn recovery and subsequent successful steps, but a new turn tries the socket again. Definitive continuation refusal settles and re-admits request custody before a full-input resend. Transport diagnostics distinguish first-request cache behavior and final-prefix startup overlap; no speculative model prewarm is sent.

- 5927aae: The retained-image limit per workspace is now configurable. `OPENGENI_RETAINED_IMAGE_WORKSPACE_QUOTA_BYTES` sets the deployment default (5 GiB, unchanged), and `OPENGENI_RETAINED_IMAGE_WORKSPACE_QUOTA_OVERRIDES` gives individual workspaces their own limit as a JSON object of workspace id to bytes. The hard-coded `COMPUTER_SCREENSHOT_WORKSPACE_QUOTA_BYTES` contract constant is removed.
- 5632ffc: Expired screenshots from private chats are reaped again, releasing workspace screenshot quota, and a screenshot that is no longer retained no longer fails every later turn of its session: it reaches the model as the same neutral image receipt used for withheld images.
- 3e061d6: Preserve default-following tool selection in schedules while retaining explicit choices and permission limits. Route ordinary notifications to the human whose authority the calling turn uses, including scheduled turns in an existing chat.
- 6bfdc6f: Sending SIGUSR2 to a worker for a CPU profile no longer drains it. The Temporal SDK also treats SIGUSR2 as a shutdown signal by default, so a profiling request stopped the worker from taking new work and restarted it. The worker now registers only SIGINT, SIGTERM and SIGQUIT with the SDK.
- Updated dependencies [e7113e3]
- Updated dependencies [35dcfa0]
- Updated dependencies [fb0a25f]
- Updated dependencies [9c0c567]
- Updated dependencies [26b4c24]
- Updated dependencies [a0c07e5]
- Updated dependencies [a819a58]
- Updated dependencies [b5fe653]
- Updated dependencies [1e2ebb6]
- Updated dependencies [e428801]
- Updated dependencies [327d53a]
- Updated dependencies [a8c5057]
- Updated dependencies [6e8ab51]
- Updated dependencies [958d157]
- Updated dependencies [b4a3b7f]
- Updated dependencies [88459ff]
- Updated dependencies [3f21c12]
- Updated dependencies [575b127]
- Updated dependencies [2f6b8bd]
- Updated dependencies [01b790e]
- Updated dependencies [9482fe0]
- Updated dependencies [2708a32]
- Updated dependencies [09758fd]
- Updated dependencies [08a7a88]
- Updated dependencies [2a81601]
- Updated dependencies [f2d5d8b]
- Updated dependencies [903a3f5]
- Updated dependencies [aeea237]
- Updated dependencies [605af85]
- Updated dependencies [d5b0003]
- Updated dependencies [9cc3e18]
- Updated dependencies [4098e67]
- Updated dependencies [62a3815]
- Updated dependencies [85889a5]
- Updated dependencies [eeab688]
- Updated dependencies [bf7a8f7]
- Updated dependencies [b1b51e2]
- Updated dependencies [0f1ea90]
- Updated dependencies [71dfe30]
- Updated dependencies [f010292]
- Updated dependencies [9fb9db3]
- Updated dependencies [6f005fa]
- Updated dependencies [c378f15]
- Updated dependencies [47584d8]
- Updated dependencies [bd35473]
- Updated dependencies [b1c5753]
- Updated dependencies [42f4213]
- Updated dependencies [e278e4d]
- Updated dependencies [0eab0c8]
- Updated dependencies [c6be5c7]
- Updated dependencies [7931f9c]
- Updated dependencies [79ec9fd]
- Updated dependencies [40b175f]
- Updated dependencies [6384b14]
- Updated dependencies [ddaebe9]
- Updated dependencies [1d24639]
- Updated dependencies [7bac0d9]
- Updated dependencies [a34aebb]
- Updated dependencies [5927aae]
- Updated dependencies [ff38f1d]
- Updated dependencies [5632ffc]
- Updated dependencies [790ac6e]
- Updated dependencies [6ab7b55]
- Updated dependencies [3e061d6]
- Updated dependencies [9c61ebd]
- Updated dependencies [a22ed79]
- Updated dependencies [0ce7609]
- Updated dependencies [cc182c7]
- Updated dependencies [a312aaf]
- Updated dependencies [6e15cfe]
- Updated dependencies [2072131]
- Updated dependencies [5b10fc9]
- Updated dependencies [a2a47b3]
- Updated dependencies [0c82106]
- Updated dependencies [e47c979]
- Updated dependencies [ba9ff31]
- Updated dependencies [eaf6de4]
- Updated dependencies [e2e75c0]
- Updated dependencies [24b346d]
- Updated dependencies [7b7b2b5]
- Updated dependencies [23fc624]
- Updated dependencies [9ddadf6]
  - @opengeni/contracts@4.0.0
  - @opengeni/network@4.0.0
  - @opengeni/runtime@4.0.0
  - @opengeni/db@4.0.0
  - @opengeni/interaction@4.0.0
  - @opengeni/codemode@4.0.0
  - @opengeni/agent-proto@4.0.0
  - @opengeni/core@4.0.0
  - @opengeni/codex@4.0.0
  - @opengeni/sdk@4.0.0
  - @opengeni/observability@4.0.0
  - @opengeni/config@4.0.0
  - @opengeni/capabilities@4.0.0
  - @opengeni/documents@4.0.0
  - @opengeni/events@4.0.0
  - @opengeni/github@4.0.0
  - @opengeni/storage@4.0.0
  - @opengeni/tool-gateway@4.0.0
  - @opengeni/vaults@4.0.0
  - @opengeni/vaults-keeper@4.0.0
  - @opengeni/vaults-onepassword@4.0.0
  - @opengeni/vaults-protonpass@4.0.0
  - @opengeni/xai-subscription@4.0.0
  - @opengeni/jev@4.0.0
  - @opengeni/subscriptions@4.0.0

## 3.4.0

### Patch Changes

- 42caae1: Each Codex model request now reports how it was carried: over a new or reused Responses WebSocket, or over HTTP with the reason the socket did not carry it (not a streaming request, connection busy, handshake failed or backing off, or no socket transport in the path). The request audit event carries it as `transport`, and the model-request phase metrics gain a bounded `transport` label, so per-step latency can be compared by transport.
- Updated dependencies [28844d8]
- Updated dependencies [e5a48d2]
- Updated dependencies [a544972]
- Updated dependencies [0ed367a]
- Updated dependencies [ceaf911]
- Updated dependencies [42caae1]
- Updated dependencies [fbb2765]
- Updated dependencies [acc2718]
- Updated dependencies [462fa87]
- Updated dependencies [2f370c3]
- Updated dependencies [960fea8]
- Updated dependencies [3418893]
- Updated dependencies [ad17c9e]
- Updated dependencies [cac0334]
- Updated dependencies [33bf04d]
- Updated dependencies [ab48465]
- Updated dependencies [60191f6]
- Updated dependencies [8d93488]
- Updated dependencies [c594c1d]
- Updated dependencies [7998676]
- Updated dependencies [7998676]
- Updated dependencies [7998676]
- Updated dependencies [8053c9b]
  - @opengeni/contracts@3.4.0
  - @opengeni/sdk@3.4.0
  - @opengeni/runtime@3.4.0
  - @opengeni/db@3.4.0
  - @opengeni/codex@3.4.0
  - @opengeni/core@3.4.0
  - @opengeni/config@3.4.0
  - @opengeni/capabilities@3.4.0
  - @opengeni/codemode@3.4.0
  - @opengeni/documents@3.4.0
  - @opengeni/events@3.4.0
  - @opengeni/github@3.4.0
  - @opengeni/interaction@3.4.0
  - @opengeni/observability@3.4.0
  - @opengeni/storage@3.4.0
  - @opengeni/tool-gateway@3.4.0
  - @opengeni/vaults@3.4.0
  - @opengeni/vaults-keeper@3.4.0
  - @opengeni/vaults-onepassword@3.4.0
  - @opengeni/vaults-protonpass@3.4.0
  - @opengeni/agent-proto@3.4.0
  - @opengeni/jev@3.4.0
  - @opengeni/network@3.4.0
  - @opengeni/subscriptions@3.4.0
  - @opengeni/xai-subscription@3.4.0

## 3.3.0

### Patch Changes

- Updated dependencies [190a322]
- Updated dependencies [38ac98e]
  - @opengeni/agent-proto@3.3.0
  - @opengeni/runtime@3.3.0
  - @opengeni/sdk@3.3.0
  - @opengeni/contracts@3.3.0
  - @opengeni/core@3.3.0
  - @opengeni/db@3.3.0
  - @opengeni/codemode@3.3.0
  - @opengeni/capabilities@3.3.0
  - @opengeni/codex@3.3.0
  - @opengeni/config@3.3.0
  - @opengeni/documents@3.3.0
  - @opengeni/events@3.3.0
  - @opengeni/github@3.3.0
  - @opengeni/interaction@3.3.0
  - @opengeni/observability@3.3.0
  - @opengeni/storage@3.3.0
  - @opengeni/tool-gateway@3.3.0
  - @opengeni/vaults@3.3.0
  - @opengeni/vaults-keeper@3.3.0
  - @opengeni/vaults-onepassword@3.3.0
  - @opengeni/vaults-protonpass@3.3.0
  - @opengeni/jev@3.3.0
  - @opengeni/network@3.3.0
  - @opengeni/subscriptions@3.3.0
  - @opengeni/xai-subscription@3.3.0

## 3.2.2

### Minor Changes

- a0c35a1: Add `@opengeni/vaults-protonpass`, a Proton Pass provider that runs an operator-installed `pass-cli` 2.4.2 under a scoped personal access token (live reads, file reads, creating logins, notes and custom items, and moving items to trash), and `@opengeni/vaults-keeper`, a Keeper Secrets Manager provider on the pinned official SDK 17.6.0 (one-time token bootstrap, persisted key rotation, live reads, file reads, creating logins and notes, and field updates with revision checks).

  The API and worker load both through `createNativeExternalVaultFactories(settings)`: Keeper always, with every request and file download DNS-pinned, and Proton Pass only when `OPENGENI_PROTON_PASS_CLI_PATH` names an operator-installed CLI, with one pooled CLI session per token. Both images ship the Keeper SDK as an installed package.

### Patch Changes

- 5af5889: Sandbox: on Modal, a chat whose sandbox setup was cut off mid-start no longer keeps an unused sandbox running for up to a day. After the idle grace the workspace is saved, the sandbox is stopped, and the chat resumes on the saved workspace. A sandbox that was already shutting down is now also saved before its provider deadline instead of being stopped without a save, which previously made the resumed chat fail.
- Updated dependencies [5af5889]
- Updated dependencies [a0c35a1]
- Updated dependencies [7e50b4a]
- Updated dependencies [a0c35a1]
- Updated dependencies [a0c35a1]
- Updated dependencies [a0c35a1]
- Updated dependencies [a0c35a1]
- Updated dependencies [a0c35a1]
- Updated dependencies [d5858bb]
- Updated dependencies [a0c35a1]
- Updated dependencies [a0c35a1]
  - @opengeni/db@3.2.0
  - @opengeni/core@3.2.0
  - @opengeni/config@3.2.0
  - @opengeni/vaults-protonpass@3.2.0
  - @opengeni/vaults-keeper@3.2.0
  - @opengeni/vaults-onepassword@3.2.0
  - @opengeni/vaults@3.2.0
  - @opengeni/runtime@3.2.0
  - @opengeni/contracts@3.2.0
  - @opengeni/sdk@3.2.0
  - @opengeni/documents@3.2.0
  - @opengeni/events@3.2.0
  - @opengeni/github@3.2.0
  - @opengeni/storage@3.2.0
  - @opengeni/capabilities@3.2.0
  - @opengeni/codemode@3.2.0
  - @opengeni/codex@3.2.0
  - @opengeni/interaction@3.2.0
  - @opengeni/observability@3.2.0
  - @opengeni/tool-gateway@3.2.0
  - @opengeni/agent-proto@3.2.0
  - @opengeni/jev@3.2.0
  - @opengeni/network@3.2.0
  - @opengeni/subscriptions@3.2.0
  - @opengeni/xai-subscription@3.2.0

## 3.1.2

### Patch Changes

- 0bdb953: Photo-heavy chats no longer compact over and over. After compaction only the newest user message that has attachments keeps its images inline; photos of older retained messages move to the dated attachment catalog, where the agent can reopen them, and those messages are charged only for their text. Newly sent photos are shown to every model at most 2000 px on the longest side (the file itself stays full resolution, and the receipt says so); photos sent before this change keep their original projection, so requests already sent are unchanged. The local image token estimate now prices images by the patches they cover at the sent resolution, so a full-resolution phone photo counts as about 15k tokens instead of 765.
- e332bc1: A turn no longer fails for good when an image sent earlier in the conversation is briefly unreadable from object storage, for example while a storage replica catches up after an outage. The same turn now retries with the usual short backoff, shows "An image from earlier in this conversation can't be read from storage" while it waits, and sends the same pixels once the image is readable. Bytes that no longer match the stored checksum still fail the turn, because retrying cannot fix them.
- Updated dependencies [17d61c6]
- Updated dependencies [74a259d]
- Updated dependencies [0b164a9]
- Updated dependencies [3f3b476]
- Updated dependencies [2bdc71f]
- Updated dependencies [99d545d]
- Updated dependencies [1e67711]
- Updated dependencies [0bdb953]
- Updated dependencies [79af429]
- Updated dependencies [877c70d]
- Updated dependencies [86df483]
  - @opengeni/db@3.1.0
  - @opengeni/contracts@3.1.0
  - @opengeni/sdk@3.1.0
  - @opengeni/observability@3.1.0
  - @opengeni/core@3.1.0
  - @opengeni/codemode@3.1.0
  - @opengeni/runtime@3.1.0
  - @opengeni/events@3.1.0
  - @opengeni/documents@3.1.0
  - @opengeni/capabilities@3.1.0
  - @opengeni/codex@3.1.0
  - @opengeni/config@3.1.0
  - @opengeni/github@3.1.0
  - @opengeni/interaction@3.1.0
  - @opengeni/storage@3.1.0
  - @opengeni/tool-gateway@3.1.0
  - @opengeni/vaults@3.1.0
  - @opengeni/vaults-onepassword@3.1.0
  - @opengeni/agent-proto@3.1.0
  - @opengeni/jev@3.1.0
  - @opengeni/network@3.1.0
  - @opengeni/subscriptions@3.1.0
  - @opengeni/xai-subscription@3.1.0

## 3.0.0

### Minor Changes

- 6339cec: Published Site limits now follow the viewer. Workspace members have no Site caps, only the flood brakes, and keep the embedded agent even when it is off for everyone else. Invited and signed-in people share one Site spend limit ($10 a month by default, or a daily limit) with an optional per-person limit; guests also meet the bot guards (20 conversations per visitor per day, 500 per Site per day, 50 turns and $1 per conversation). Workspace tools reach only members who may use connections, and outsiders never get a subscription-billed model: they use the workspace's credit-billed default or are refused. Sites also meter platform usage (gateway requests, Site SQL rows read and written, stored bytes) against a monthly workspace allowance with overage prices, in `usage_only`, `shadow` or `credits` billing mode, and a deployment-wide monthly spend brake an operator can lift with `scripts/operator/site-platform-brake.ts`. Managers see what each audience can use, readiness warnings with one-click fixes and a View as visitor preview; Site code reads `site.capabilities`. The SDK adds `applySitePublicationFix` and `getSitePlatformUsage`, and agents get `site_publication_apply_fix`.

  Breaking: `agent.guestTools` is accepted but ignored. On published hosts, `not_available_for_viewer` (with the feature name) replaces `site_agents_unavailable`, `site_tools_unavailable` and audience-only Site Data and Site SQL forbidden errors. `details.legacyCode` retains the earlier code for migration; clients must explicitly adopt the new code or read that alias. Ownership refusals keep their own code. `effectiveLimits` now describes non-member limits, never a member's budget. The `free` profile is now `standard` (`free` remains an accepted alias). Limits follow the viewer. These immediate user-directed semantic changes are recorded in the API compatibility exception log, not claimed as a 90-day transition or security exception.

  Migration 0790 adds platform metering, spend windows and verified conversation viewer emails. Migration 0791 is a no-write compatibility checkpoint: legacy stored kinds and overrides stay readable by old releases, with no locked backfill. New writers store standard as free. Request-time normalization ignores old-free defaults in unmarked custom overrides and preserves other owner values; new explicit overrides carry an internal version marker so intentional old-default values are preserved. Existing Sites and old-pod writes pick up the new defaults without republishing. See `docs/published-sites.md` for the exact values and compatibility mapping.

  Members receive no Site budget or session usage-limit stamp. Every published-host conversation gets its own Site Data tools, viewer-bound Site SQL named queries when enabled, and member-only read-only SQL, never management tools. Site agents have no sandbox; publication settings expose no sandbox opt-in. Console-frame tools are narrowed per tool name. Non-member models are explicit and existing subscription conversations are refused. A configurable $0.25 per-turn reservation avoids consuming entire conversation caps; reservation contention returns retryable 429 `site_budget_busy`. React renders audience, budget and platform-brake refusals inline.

  Migration 0790 also adds nullable pending-admission tokens. Funding stays reserved across dispatch, and enqueue transactions verify the token. Crash/unknown-outcome recovery revokes delayed requests and reconciles the locked canonical queue before refunding; neither an idle label nor a timeout can double-allocate funds.

  Keyed Site Start retries also repair sessions whose shell committed but whose first turn did not. Repair reuses the original prompt/model, acquires fresh funding without duplicating conversation or turn counts, and invokes the existing core initialization path.

  Platform usage excludes model spend and defaults to metering only. Site SQL has no monthly row quotas by default and 5 GiB storage per Site. Publishing can return 402 `site_platform_quota_exhausted` only in credits mode and 503 `site_platform_brake_engaged` while the global brake is engaged. The `OPENGENI_SITES_FREE_*` agent settings are deprecated fallbacks for `OPENGENI_SITES_AGENT_*` and `OPENGENI_SITES_GUEST_*` settings.

### Patch Changes

- 99ab991: Distinguish scheduled runs skipped because their chat is paused from busy-chat overlap, and show the reason and recovery action on the schedule. Explain explicit model-account pins that are turned off for allocation instead of presenting them as temporary quota waits. Reclassification of an existing capacity waiter appends a new, deduplicated status event without changing earlier context, resuming paused work, or replacing an account pin.
- b5a790a: A turn waiting for Claude subscription capacity resumes when Anthropic resets a limit early: the waiter re-reads the account's usage on a bounded schedule (at most every 30 minutes per connection) instead of sleeping until the stored reset. It resumes only when the reading reports every limit the refusal's own headers named below the limit; a refusal with an unrecognized or missing limit, or without usage headers, still waits for its stored reset.
- 1c1aa30: Show a turn that must compact its context before its first model request as a calm "Compacting conversation first" step instead of a red "Runtime/model preparation failed" row. The worker records that step as an expected transition, then reopens model preparation for the retried request so its real dispatch is recorded and timed on its own. Compaction raised at stream entry no longer leaves a duplicate running preparation row. Earlier session events are unchanged.
- c347faa: A context checkpoint request that the included-usage policy refuses before dispatch (usage exhausted or temporarily unverifiable) now recovers the same turn like the same refusal on an ordinary request, instead of failing the turn and leaving the chat idle.
- 501bb83: Stop presenting old attachments as if they came with the latest message after context compaction. Compaction used to add the files of summarized messages as an undated user message right after the latest request, so an agent could read a days-old image as something the person had just sent. New catalogs are a platform record placed before the retained messages, state that they are not user input, and list each file's upload time, frozen when the catalog is created. Catalogs created before this change replay exactly as before, so text already sent to a model is unchanged.
- d7da8e4: An idle sandbox drain no longer piles up workspace captures. When a capture outlives the drain snapshot budget, a retry in the same worker now waits for it instead of starting another full read and temporary spool of the same box. The slow capture still publishes late and the box then drains. Host-backed captures also stop promptly when aborted during the archive re-read and verification passes.
- 03ff7a1: Forking a chat at a message from before a later compaction or context clear now works. The fork gets the history the model had when that message was written, instead of being refused. Every context reset deactivates all rows and appends its new segment after them, so the live history at a message is the latest segment starting at or before it, through the message. Superseded rows stay retained and are copied back as live rows. Rolling migration 0778 rewrites `fork_session_content` to find that segment:

  - for a clear, from its marker position;
  - for a compaction, from its new `replacementFromPosition` receipt field, which compaction now records;
  - for older compaction receipts, from the replacement rows written in the summary's own transaction.

  A user message's boundary is its turn's first user row, never a later user row or summary from the same turn. The fork fails closed whenever the retained rows can't prove that history.

- fdd3ac7: The wait_for_input refusal that asks the agent to answer a person first now says that a reply drafted inside thinking does not count and that the visible reply may share the response with the wait call, so agents stop concluding that a wait cannot be armed.
- 740c01b: Validate the local artifact materializer's internal storage endpoint so a separate browser-facing HTTPS endpoint does not prevent startup.
- 7e77107: Every `agent.model.usage` event now records why the worker made the call: `purpose` is `main` for the turn's own inference (including the aggregate fallback), `compaction` for the context summarizer and `session-title` for the title call. Source keys, billing, credits and metrics are unchanged. Events written before this release have no `purpose`.
- f7abc0b: Images returned by any tool, such as an integration's capture tool, are now kept the same way as viewed images and screenshots: stored once in object storage with a compact reference in session history, instead of base64 inside each history row. The timeline shows them as images, and the model receives the same image bytes, in the same form, as before. Each image in a result is stored separately, and an image that cannot be stored stays inline exactly as today. Only new tool results change; existing history is untouched. Stored tool images follow the existing screenshot retention period and workspace quota.
- d1d72ae: Scheduled tasks that start a new agent on an organization Claude subscription model run again. Their fresh-run admission did not pass the task's accepted Claude authority, so the model was always refused and the run was rolled back, leaving no run, no session and no visible failure. The scheduler now admits the model against the task's accepted authority as the person accountable for the task. A refused model is recorded as a visible run with its reason instead of vanishing. Every custom-model admission now states its Claude authority explicitly, so an omitted authority can no longer refuse a model silently.
- Updated dependencies [99ab991]
- Updated dependencies [ec2bb80]
- Updated dependencies [a1d31ec]
- Updated dependencies [2fef158]
- Updated dependencies [9a15dda]
- Updated dependencies [b5a790a]
- Updated dependencies [1e4bed2]
- Updated dependencies [b0f5351]
- Updated dependencies [501bb83]
- Updated dependencies [dfb3ef7]
- Updated dependencies [d7da8e4]
- Updated dependencies [aa5b7d8]
- Updated dependencies [5087e5d]
- Updated dependencies [03ff7a1]
- Updated dependencies [0031661]
- Updated dependencies [664368a]
- Updated dependencies [e9a4fee]
- Updated dependencies [2077293]
- Updated dependencies [db3efc5]
- Updated dependencies [6fd7005]
- Updated dependencies [f7abc0b]
- Updated dependencies [d1d72ae]
- Updated dependencies [6339cec]
- Updated dependencies [957f6ee]
- Updated dependencies [6339cec]
- Updated dependencies [6339cec]
- Updated dependencies [37169cd]
- Updated dependencies [ae3a892]
- Updated dependencies [d367818]
- Updated dependencies [76c6a73]
- Updated dependencies [d3595a7]
  - @opengeni/db@3.0.0
  - @opengeni/subscriptions@3.0.0
  - @opengeni/core@3.0.0
  - @opengeni/runtime@3.0.0
  - @opengeni/sdk@3.0.0
  - @opengeni/contracts@3.0.0
  - @opengeni/vaults-onepassword@3.0.0
  - @opengeni/config@3.0.0
  - @opengeni/codemode@3.0.0
  - @opengeni/documents@3.0.0
  - @opengeni/events@3.0.0
  - @opengeni/capabilities@3.0.0
  - @opengeni/codex@3.0.0
  - @opengeni/github@3.0.0
  - @opengeni/interaction@3.0.0
  - @opengeni/observability@3.0.0
  - @opengeni/storage@3.0.0
  - @opengeni/tool-gateway@3.0.0
  - @opengeni/vaults@3.0.0
  - @opengeni/agent-proto@3.0.0
  - @opengeni/jev@3.0.0
  - @opengeni/network@3.0.0
  - @opengeni/xai-subscription@3.0.0

## 2.0.1

### Patch Changes

- a9052e9: Connected 1Password vaults work again and stay current on their own.

  - The API and worker images ship the 1Password SDK as a real package. Bundling it left its WASM core behind, so every 1Password connect, sync and read failed with a generic error.
  - An Only-me vault's personal 1Password token now loads in every workspace the vault reaches, not only the one it was added in. Before, using or syncing it elsewhere marked the vault "expired, reconnect 1Password" for everyone. Organization vaults likewise load their organization connection in every workspace they are available in.
  - Linked vault mirrors refresh themselves: agent secret search refreshes mirrors older than 10 minutes, and a reference that finds nothing refreshes mirrors older than 2 minutes and looks again. Each refresh is one provider call (plus an item listing only when the vault changed), honours provider rate limits, and retries a failing vault at most once per period.

- Updated dependencies [dfc66e9]
- Updated dependencies [a9052e9]
- Updated dependencies [2ea5f7b]
- Updated dependencies [e8d18da]
- Updated dependencies [f2ffb76]
  - @opengeni/db@2.0.1
  - @opengeni/core@2.0.1
  - @opengeni/contracts@2.0.1
  - @opengeni/sdk@2.0.1
  - @opengeni/documents@2.0.1
  - @opengeni/events@2.0.1
  - @opengeni/capabilities@2.0.1
  - @opengeni/codemode@2.0.1
  - @opengeni/codex@2.0.1
  - @opengeni/config@2.0.1
  - @opengeni/github@2.0.1
  - @opengeni/interaction@2.0.1
  - @opengeni/observability@2.0.1
  - @opengeni/runtime@2.0.1
  - @opengeni/storage@2.0.1
  - @opengeni/tool-gateway@2.0.1
  - @opengeni/vaults@2.0.1
  - @opengeni/vaults-onepassword@2.0.1
  - @opengeni/agent-proto@2.0.1
  - @opengeni/jev@2.0.1
  - @opengeni/network@2.0.1
  - @opengeni/subscriptions@2.0.1
  - @opengeni/xai-subscription@2.0.1

## 2.0.0

### Minor Changes

- 6861501: Goal continuations, wait wake-ups, command and child results now use the person's current connector accounts instead of copying the accounts of the turn they continue. Each accepted turn records its account intent (whose personal accounts it may use and which accounts were explicitly picked), and work that continues it resolves that intent again, exactly as the person's next message would. A reconnected or newly connected account is picked up by long-running work, and a revoked one stops being bound. A picked account that can no longer be used is never swapped for another account: that connector is left out of the continued turn. Child sessions carry their parent turn's intent. Turns accepted before this release keep copying their exact accounts.
- a81a567: Schedules can now be Only me, like chats. An Only me schedule is visible only to its owner through the API, the agent's schedule tools and Slack, and each run creates an Only me chat owned by that person after rechecking that they may still create one. A schedule that posts into an Only me chat or saves to personal knowledge is always Only me; existing ones become Only me. Workspace admins see other people's Only me schedules only as a summary (owner, cadence, status, last run and 30-day cost) and can pause them, but never see their name, message or runs. `ScheduledTask.visibility` reports the audience, create and update requests accept `visibility`, and `GET .../scheduled-tasks/private-summaries` and `POST .../scheduled-tasks/private-summaries/:taskId/pause` serve the admin summary. The schedule form asks who can see it, and the Schedules list marks Only me schedules.
- 6861501: Schedules that start their own session now follow the workspace's default connectors at each run, the way a new chat does. A schedule created without choosing tools stores `agentConfig.toolPolicy` (`{ mode: "workspace_default", excludedMcpServerIds }`) instead of a copy of the defaults, so a connector the workspace adds later reaches its next run. Its `tools` list only connectors added on top, and an edit that does not name a policy keeps the existing one. Creating a schedule with an explicit `tools` list and no policy still gives it exactly that list.

  The schedule editor shows what the next run gets and saves defaults a person turns off as exclusions. Agent schedule tools cannot set `toolPolicy`; their reads report where a run's connectors come from (`configuration.connectors`).

  Migration 0754 moves agent- and service-created schedules that start their own session to follow the defaults, keeping their saved tools as additions. A list a person created directly is kept exactly.

- 6861501: Schedules use the owner's current connector accounts on every run instead of a saved snapshot. Saving a schedule no longer stores which accounts were connected at that moment, so a reconnected, renamed or newly added account is picked up by the next run, and an account that was removed is simply no longer used.

  A person can still pin accounts on a schedule that starts its own session, with `pinnedAccounts` on create and update (`[]` unpins everything). A pin narrows only its own connector; every other connector keeps following the owner's current accounts. Agents, API keys and services cannot pin accounts (403). A schedule that posts into an existing chat has no pins: that chat supplies its connectors and the owner's current accounts.

  When a pinned account can no longer be used, the run goes ahead without that connector and never substitutes another account; the run records it in `degradedAccounts`. Set `pinnedAccountsRequired: true` to skip the run instead.

  Migration: `connectionAccounts` and `connectionAccountsFrozen` are removed from schedule requests and `ScheduledTask.agentConfig`, and `attachableAccounts` is removed from `ScheduledTaskPolicyDrift`. Requests that still send `connectionAccounts` for a schedule are rejected; send `pinnedAccounts` only for an account a person chose, or nothing to follow the owner's current accounts. A database migration turns every saved account snapshot into the default behaviour. Session and message `connectionAccounts` are unchanged.

- b90e5fa: Only me schedules can run on their owner's own connected machine. Saving the schedule is the owner's consent; each run gets a grant for exactly that run's chat, and every attempt rechecks that the owner is still a member, the machine is still theirs and the grant is still active. Workspace schedules and other people's schedules are still refused, and the schedule form locks Who can see it to Only me when a personal machine is picked.

### Patch Changes

- 4ebe9b3: The artifact outbox dispatcher and materializer now say exactly why they are not ready. An unsafe database role posture names the accessible relations, the excess privileges or the wrong role, together with how to fix it. `/readyz` reports each check's own result and reason instead of marking every check failed. A readiness failure is logged once when it starts and again when it recovers. Relations owned by an installed extension, such as the PUBLIC-readable `pg_stat_statements` views, no longer make the dispatcher's posture unsafe.
- 0380bc5: Recover confirmed Claude overload on the same accepted turn for at most 15 retries
  within a 15-minute durable recovery window. Require structured provider evidence,
  honor Retry-After only inside that window, and reject expired retries before
  dispatch. Preserve the selected budget and delay through checkpoint database
  outages without replaying completed tools or changing account/model selection.
  Other failure classes retain their existing recovery behavior.

  Ship runtime and turn/control workers with the workflow bundle from the same
  source release; no database migration or configuration change is required.

- 9eccfe5: Stop a warm (periodic or turn-end) host-backed Local/Docker workspace capture at
  `OPENGENI_SANDBOX_SNAPSHOT_TIMEOUT_MS` and release its exact capture claim once
  the local reads have ended. A slow host no longer holds the workspace write
  fence for the whole capture, which failed writes with
  `SandboxWorkspaceMutationFencedError` and stalled turn finalization until the
  worker was contained. A capture still queued behind provider operations is
  abandoned the same way. Provider-native captures, archive publication and the
  lease drain capture are unchanged.

  The editable artifact materializer now retries an identity probe that timed out
  at startup, with 1x, 3x and 9x the probe budget, instead of failing on one slow
  start. Other probe failures are not retried.

- cd6bf1d: Sandboxes running a supervised background command now get checkpoints. While a supervised command ran, every save of its box was refused, both the turn's periodic checkpoint and the idle checkpoint between turns. The box's only save was the mandatory one just before the provider deadline, so losing the box unexpectedly lost every change since the last turn. A Modal point-in-time checkpoint now runs around the command, the same way it does for unsupervised commands. The box and the command keep running. The checkpoint is a real restore point, saved one generation behind the workspace so it is never presented as complete. The database guard still refuses drains, containment and teardown of a supervised command without its exit receipt.
- e8a3d83: Bound Claude's final serialized request and inline image bytes. Recover a first
  request-size rejection through one durable checkpoint while preserving the
  latest complete input/tool batch, signed thinking, and original history. Keep
  the recovery allowance across attempt restarts and report content-free size
  diagnostics instead of retrying an unchanged oversized request.
- 63140a3: Claude context compaction now reuses the ordinary request's cached prefix (tools, instructions, thinking, effort and tool choice), so a checkpoint reads the prompt cache instead of rewriting the whole conversation. A Claude subscription rate limit during compaction now recovers through account rotation or a capacity wait instead of failing the turn as a used-up quota.
- 35fb6fd: Remove the legacy Claude subscription runtime now that Claude runs on the shared subscription core. Claude turns, refusals, waits and readiness use only the shared core; without the Claude cutover a Claude turn fails closed instead of using the old account pool. Organization Claude custom models are offered and admitted only while the shared core serves the model in that workspace (an enabled cutover and a usable shared Claude connection that allows it); otherwise they are refused. Workspace-scoped Claude custom models are not offered for new selections on the shared core, and their admission check follows the same core rule. A single Claude model call (the API model-calls endpoint) fails closed with capacity unavailable in every case, including after the cutover, until the shared core serves it. Until the shared core serves them, the Claude account, usage, sign-in, setup-token and access-policy endpoints keep their permission checks (the strictest workspace check where the old check depended on the account's scope) and then answer 503 instead of reading or writing the old account pool. The no-legacy runtime check now covers Claude.
- f5ad69f: Claude models get Anthropic's server-side web search when web search is enabled. Searches, results and citations are kept in history and sent back exactly as Anthropic requires, deferred and paused searches continue correctly, other providers and compaction see readable search facts, and the search tool is part of the stable cached prefix. A cited answer is one reply, a paused turn's context size is its last request, failed searches never wait as pending tool calls, and billed searches are counted.
- 01af0fb: Scope subscription model request IDs to the turn attempt and activity execution so concurrent turns on one account no longer collide on the per-account request reservation.
- 1a610e5: Preserve the underlying failure detail in a chat when an uncertain Codex request blocks automatic replay. Keep the request's unknown outcome and nonretryable classification unchanged.
- 43c0b70: Report unresolved Codex request outcomes as nonretryable even when the provider error lacks a native error wrapper. Preserve conversation history before settling the failure and retain the existing replay prohibition.
- c9f2c11: A context compaction cut short by its own attempt's cancellation (for example a turn worker draining during a deploy) is no longer reported as a summarization failure. The worker records `session.context.compaction.skipped` with `reason: "interrupted"`, keeps any explicit `/compact` request pending for the recovered attempt, and lets the cancellation recover the same turn as before. The timeline shows "Compaction interrupted" with retry copy instead of "Couldn't compact conversation history".
- fc6fa14: Finished Connected Machine commands no longer retry their output release forever once the runner that ran them is gone. Output release now settles when nothing answers on the command's runner address and the machine's enrollment retires that runner, using the same rules as running-command reconciliation: the enrollment was revoked, a different runner process now holds the connection, or the runner went offline by stopping, updating or shutting down. Output it had already handed over is marked released, and output it never handed over is recorded as missing. A machine that is merely offline keeps the existing retry, so its output is still collected when it comes back.
- 21d64c1: Align autonomous Knowledge retention across prompt paths and new Slack chats,
  show accepted learning modes and destination scope, and improve selective
  retrieval and feedback correction guidance.
- 225fcfc: Docker sandbox: draining an idle box to cold no longer leaves its whole host workspace directory (`openai-agents-docker-sandbox-*`) behind. After the workspace archive is published and the exact container is removed, the drain re-checks its ownership evidence and deletes the directory, including read-only Go module caches. A retry after a crash finishes without recapturing, and `bun run dev:clean` also removes the workspace directories of the sandbox containers it removes. Object-storage restore downloads now use owner-marked temporary directories as well, so a process killed mid-download leaves nothing behind once the next process starts.
- 7484d48: A turn whose model or upstream connection drops mid-response ("The socket connection was closed unexpectedly") now recovers the same turn automatically, even when the network error reaches the worker wrapped inside another error. Before, only an unwrapped error was recognized, so a wrapped one ended the turn with Bun's raw message and no retry. The worker now looks for the network fault code along the whole error cause chain and recognizes Bun's exact dropped-socket text, while an HTTP status stays authoritative. The user sees the standard "will retry after a short delay" notice instead of the raw fetch text.
- ce7b403: Track built-in tool default inheritance independently of connector selection. New sessions and explicit resets follow current workspace defaults on the next attempt, while explicit lists, exclusions, deployment ceilings, capability restrictions, and frozen catalogs remain authoritative. A rolling migration adopts default intent only for older root sessions whose latest retained policy event proves a full reset and still matches their stored selection; ambiguous legacy selections remain pinned.
- 2becf01: Workspace archive spools no longer pile up in TMPDIR when a worker stops while a capture, upload or restore is in flight. Each spool directory now records its owner process, a normal exit removes the live ones, and the next worker start (or its first capture) removes spools whose owner process is gone. Spools of live workers sharing the same TMPDIR are never touched.
- 5baab79: Stop Modal boxes that only an unused browser or desktop keeps warm. After the general sandbox idle grace without use (agent tool calls, a person's input, or a visible live view's heartbeat), a saveable browser is checkpointed and suspended, other browsers and desktops are released as `idle_released`, and the box saves `/workspace` and stops. Saved browsers resume on demand, also when the desktop they were shown in has stopped.
- 3e00c37: A sandbox that stays running between turns is now checkpointed at the snapshot interval when it has unsaved changes. Before, a box kept running by an open desktop or terminal tab, a browser or computer session, or a background command (a server, a build, or a command the agent was waiting on) was saved only while a turn was open, so changes could sit unsaved until the provider's 24-hour deadline. The reaper now takes the same warm Modal snapshot a turn would, around those holders, at most once per snapshot interval. Turn checkpoints also no longer skip while a desktop or terminal tab is open, and a tab that was opened and closed again since the last save still counts as an unsaved change. A clean box, or one held by a turn, an open request or a supervised command, is left alone.
- b061e43: An idle deployment no longer starts a Temporal workflow on every tick of the session wake dispatcher (every 10 seconds), Knowledge indexing (every 15 seconds) and site-auth maintenance (every minute). The control worker now runs these cadences itself: each tick is one cheap read-only check of whether the job's claim could find work, and the workflow starts only when it could. Periods and claims are unchanged, and a failed check still starts the workflow. The old per-tick Temporal Schedules are deleted at startup; an older release recreates them, so rollback keeps working. Immediate wake requests now signal-with-start one fixed dispatcher execution, and a request that arrives during a sweep runs exactly one more sweep. New migration 0730 adds the read-only checks with the same owner and grants as the claims they preview. New metrics: `opengeni_maintenance_cadence_ticks_total{job,outcome}` and `opengeni_maintenance_cadence_last_success_timestamp_seconds{job}`. `registerKnowledgeIndexingSchedule`, `registerSiteAuthMaintenanceSchedule` and `registerSessionWorkflowWakeDispatcherSchedule` are replaced by `startInternalMaintenanceCadences`.
- 17374c1: An idle deployment no longer starts five Temporal workflows on every sandbox reaper tick (every 30 seconds by default): the reaper router, the drain inventory, its maintenance pass, the idle checkpoint sweep and the browser checkpoint sweep. The control worker now drives three work-checked cadences on the same reaper period:

  - The lease reaper starts the unchanged drain inventory, which starts its maintenance pass, only when a lease is warming, warm, draining or held, when any reconciliation the pass runs has a due row, or when Modal is configured and its app still runs a sandbox.
  - The idle checkpoint sweep starts only when a warm box may be due at the snapshot interval.
  - The browser checkpoint sweep starts only when a checkpoint-capable browser on a warm box is suspending or facing its provider deadline.

  An idle reaper tick still refreshes the reaper's read-only gauges in the control worker, so inventory freshness alerts keep working. The reaper period and its boot invariants are unchanged, and a failed check still starts the workflow.

  The old `opengeni-sandbox-lease-reaper` Temporal Schedule is deleted at startup, and `registerSandboxReaperSchedule` is removed. The router workflow and activity stay registered so in-flight histories and a rollback still replay. New migration 0732 adds the read-only checks, each with the same owner and grants as the claim it previews.

- b55185c: Knowledge indexing stays idle when no document embedding credential is configured. Before, every queued Knowledge revision was claimed, failed before reaching the provider and retried on backoff forever, so the 15-second maintenance check always reported work and started a workflow each tick. Now the check reports no work and logs one warning, the indexing activity claims nothing, and queued revisions keep their place and index as soon as a credential is configured.
- 8e7cb8d: Allow release bundlers to remove unused contract validators, including their nested schema construction. Used schemas remain eager, retain their exact validation and JSON-schema behavior, and add no first-request initialization work.
- 945490f: A connected machine can switch between This workspace and Only me in place, keeping its enrollment, sandbox id, credentials and live connection, so chats, schedules and the installed agent are not registered again. The Machines page gains **Who can use it?**, a dialog that summarizes what one confirmation does, backed by `POST .../machines/:enrollmentId/audience/preview` and `PUT .../machines/:enrollmentId/audience` (`previewMachineAudience` and `changeMachineAudience` in the SDK). Narrowing applies everything in one transaction: the owner's chats stay (shared ones stay shared, usable only by the owner) and their running attempts are re-authorized; other people's chats move off; turns that may no longer use the machine end as cancelled through the terminal `authority_change` interruption; the owner's Workspace schedules on it become Only me (or pause) and other schedules pause; and each affected person gets one inbox notice. Only a second live connection of the same computer blocks the switch. The worker reads the machine's current audience on every operation, so running sessions follow the change without a rebuild and the agent needs no restart or upgrade.
- f718376: When a file cannot be staged on a Connected Machine session whose working directory is the filesystem root (`/`, read-only on macOS), the failure now says the root is likely the cause and how to fix it, followed by the underlying error, instead of only a raw `mkdir: .opengeni: Read-only file system` error. The check uses the effective backend and working directory, not the command's localized output. The original command output and exit code are kept, managed sandboxes keep their raw reason, and files are never redirected to another host folder.
- c502add: The save before a sandbox's provider deadline is now mandatory. Before, the deadline backstop waited until every background command had received and outlived its stop request, every owner turn had written its quiescence receipt and no sibling session had a recent attempt, and the zero-holder drain waited for every open request. When any of those could not finish, the box died at the provider deadline without being saved. Inside a fixed window before the deadline (the command stop grace, the drain capture budget and two reaper periods, at most the rotation lead) the reaper now saves and stops the box anyway. Only a live turn, viewer, direct request or interaction on the box, or a supervised command, still blocks it. Requests still open on the box are recorded by rolling migration 0676, left out of the saved checkpoint and settled only after the box is stopped. A file being written at that moment can be saved half-written. Enrollment through this path is counted as `opengeni_sandbox_command_containment_total{outcome="forced_deadline_enrolled"}`.
- 0152516: Add low-cardinality money and per-model usage metrics: `opengeni_model_responses_total{provider,model,priced}`, `opengeni_model_tokens_total{provider,model,type}` (input, cached input, cache write, output, reasoning), `opengeni_model_provider_cost_micros_total{provider,model,payer,pricing_source}` (estimated upstream cost), `opengeni_model_credits_charged_micros_total{provider,model,funding}` (credits debited, promotional grant vs general credit), and paid credit purchases `opengeni_credit_purchases_total{mode}`, `opengeni_credit_purchased_micros_total{mode}` and `opengeni_credit_purchase_paid_usd_micros_total{mode}`. `model` is the bounded deployment catalog product id; account and user ids are never labels. A raced Stripe checkout delivery no longer double-counts `opengeni_credit_micros_total{kind="topup"}`.
- 6a510ec: A session whose Connected Machine is offline (or whose control requests time out) no longer fails every turn before the model runs when it has repository resources. Repository Skill discovery now degrades to a short "repository skills unavailable" instruction for that run, so the agent can still answer and explain the outage; the next run discovers again. Other discovery failures still fail the turn.
- 6960770: Opper is a first-class model provider with the same three rails as OpenRouter and Vercel AI Gateway. `OPENGENI_OPPER_API_KEY` adds reviewed EU-pinned `opper/vertexai/gemini-3.8-flash-eu` and `opper/aws/claude-sonnet-4-6-eu` routes billed in Opengeni credits at the exact Opper-reported cost +5% (reviewed list price as fallback); workspace admins can connect their own Opper key (`workspace-opper/…`, billed to their Opper account) and add exact custom Opper ids; organization owners can connect Opper once for every shared workspace (`organization-opper/…`). The SDK adds `listWorkspaceOpperCustomModels`, `createWorkspaceOpperCustomModel`, `deleteWorkspaceOpperCustomModel`, `ModelConnectionAccessKind`, and `"opper"` as an organization model provider kind. Opper management keys (`op-mak-…`) are rejected with an explanation. Deployment catalog documents accept a reviewed `opperModels` list. Host `OPENGENI_MODEL_PROVIDERS_JSON` can no longer use the reserved `opper`, `workspace-opper`, or `organization-opper` provider ids; move a hand-written Opper registry entry to `OPENGENI_OPPER_API_KEY`. Rolling migration `0636_opper_model_providers.sql` widens the provider-kind, lifecycle-fact, and analytics allow-lists.
- 78c28ca: When a sandbox is gone, all of its background commands now settle at once. The reaper used to settle each retained command only after its own provider probe, at most 20 per 30-second sweep, so a box with 35 commands that Modal had already ended took 11 more minutes to clear while the session waited. The first probe that finds the exact current box missing now retires the whole box in one transaction: every command, open request, terminal and process holder is settled, the lease goes cold, and a turn waiting on the box is woken. Commands lost with their sandbox now tell the agent "`cmd` is no longer running because its sandbox was shut down or lost; whether it finished is unknown. Check its effects before running it again." instead of "result unavailable", and the session's Incoming panel shows several such results as one row with a single dismiss action.
- d6ea462: When a model provider is overloaded or unavailable, conversations now name the affected model and provider instead of reporting a generic "upstream dependency". While Opengeni retries the same turn, a live status above the composer reads, for example, "Claude Opus 5.5 is overloaded at the provider (Amazon Bedrock) — retrying (attempt 2 of 5)…". It replaces itself on each attempt and adds no timeline rows. If every retry fails, the turn ends with "Claude Opus 5.5 is overloaded at the provider (Amazon Bedrock). Opengeni retried 5 times without success. Try again in a few minutes, or switch to another model." The web app's failure banner keeps its Retry button and suggests the model picker. Recovery events gain the optional public fields `modelLabel`, `providerLabel`, `providerCondition` and `maxProviderRecoveryCount`. `@opengeni/react` exports `ProviderRecoveryNotice` and `currentProviderRecovery`, and `SessionConversation` shows the live status automatically. Retry pacing and the five-retry budget are unchanged.
- d1bfafb: Fix Skill creation when a model sends the literal string "null" as its expected revision. Normalize that creation sentinel and validate save arguments before database access, while preserving scope, Learning policy, stale-write protection and operation replay.
- db51750: Preserve authenticated host credential-provider Git helper chains during managed repository clones. Repository-scoped renewable helpers now work for multiple installations on one host, while ambient helpers stay excluded and explicit native connection selections remain isolated.
- 9ea1ad6: Ship API and worker containers with verified frozen runtime dependency closures instead of the development install and checkout. Preserve native parsing/image bindings, conversion tools, signed installers, Skill assets, workflows, migration commands and the stock catalog-import Job. Defer Temporal's source-workflow compiler until compilation is requested, avoiding its retained idle graph for prebuilt workflow hosts.
- feb1737: Operators can now see how long live sandboxes have gone without saving their workspace. The reaper publishes `opengeni_sandbox_checkpoint_staleness{kind="dirty"|"stale_4h"|"stale_12h"}` and `opengeni_sandbox_checkpoint_age_max_seconds` for live Modal sandboxes holding a write their last checkpoint did not capture, aged from the first such write (rolling migration 0672 adds the content-free inventory function). The new warning alert `OpenGeniSandboxCheckpointStale` fires when a sandbox has held unsaved changes for over 12 hours, half the default provider lifetime, and the sandbox dashboard gains panels for unsaved changes, the oldest unsaved change and skipped warm checkpoints.
- d1796f9: Load only the selected object-storage SDK, preparing it during worker startup rather than on the first activity. Preserve synchronous storage construction and avoid retaining unused cloud-provider SDK modules at idle.
- 9d72dcb: A Skill that a session carries itself now shadows a workspace Skill with the same name. The Skill index and skill_search list only the session copy, and reading the Skill by name returns it instead of failing as ambiguous; the workspace copy stays readable by its exact id.
- 4fb00f5: A turn that fails while its parallel session-title request is still running now recovers or moves to another subscription account as intended, instead of failing for good. The title request is tool-less and its answer never enters the conversation, so its unsettled state no longer blocks same-turn recovery, credential failover or lease-loss recovery for Codex and SuperGrok turns. Main-request replay fences are unchanged.
- 3e37366: In shared sessions, a retained screenshot that another participant kept privately no longer fails the next participant's turn with "unavailable: deleted" before the model runs. The image is replaced in the model's view with the same neutral receipt used for unavailable history attachments ("not available to the current requester", no download instruction), and the turn proceeds. The file-authority boundary is unchanged, and really deleted, expired or corrupt screenshots still fail as before.
- 720ca4b: Ship artifact outbox and materializer images from slim runtime stages without the development checkout, npm dependency install or unused git/SSH tools. Preserve the materializer's exact read-only native runtime, isolated executable and build-time ABI verification. Extend process-memory benchmarks with heap and import-time measurements.
- a9a0395: Add a stateless OpenAI-compatible Chat Completions endpoint for single model calls without tools (`POST /v1/workspaces/:workspaceId/chat/completions`, `GET /v1/workspaces/:workspaceId/models`). Calls route through the workspace model catalog, including Codex, Claude and SuperGrok subscription accounts, admit on a positive credit balance, and settle actual usage once per request. Session titles use the same single-call path and stay on the turn's subscription account (Codex titles with `codex/gpt-6-luna`, Claude with Haiku 5.5).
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
- 35fb6fd: Remove the legacy SuperGrok subscription runtime now that SuperGrok runs only on the shared subscription core. The old SuperGrok account repository, its waiters, leases, pins, legacy quota refresh, organization surface, API authorization helper, legacy video token envelope and shadow comparison are deleted; a SuperGrok request that does not reach the shared core fails closed, as it does during maintenance. The stateless Chat Completions API (`GET /v1/workspaces/:workspaceId/models`, `POST .../chat/completions`) no longer lists or serves SuperGrok subscription models, because the shared core's single-call operation is Codex-only; a request for one answers `model_not_found`. A SuperGrok video operation whose stored credential is not a shared-core connection reference now ends at its recovery deadline instead of retrying. The legacy tables stay read-only. Claude is unchanged. Rolling change; no migration.
- 1727b17: Keep private-session access when Claude and SuperGrok capacity handling runs
  under the shared pool-worker database subject. The capacity-waiter lookup, the
  workflow's work peek, lease acquisition, session pins and last-account metadata
  now re-establish the acting turn's frozen initiating human, so a `user_private`
  session waits and resumes like a shared one; arming and reconciling a shared
  pool's wait already run without a subject. Previously the workflow peek treated
  a waiting private session as runnable and the capacity workflow could not find
  its waiter. The pool worker still cannot see any other member's private session,
  and an ambient actor is never combined with another member's human. An
  immediate wake-up after a member reconnects an account or changes a shared pool
  now reaches every waiter of that exact pool, including other members' private
  waiters, without giving that member access to them; it previously waited up to
  60 seconds for the periodic recheck. A wait that cannot be armed for a
  non-database reason now fails the turn with the explicit, retryable
  `<provider>_capacity_wait_unavailable` state.

  No database migration or configuration change is required.

- 35fb6fd: Preserve per-person fallback consent during the Claude and SuperGrok cutovers.
  Existing warm automatic personal bindings survive a fallback opt-out until
  re-selection, while live revocation still takes effect. Cross-provider recovery
  counts refusals and serving changes together and reports a typed exhausted
  failure at the bound. Unknown account catalogs no longer imply an entitlement
  denial based on another account's plan.

  Take the membership lifecycle fence before organization access reads so explicit
  personal-account sharing cannot deadlock against management revocation. Cover
  sharing, refresh and disconnect races without changing existing credentials,
  pins, leases, quota, accepted authority or history.

- fe01a43: Make newly connected personal accounts usable automatically in their owner's Personal workspace while preserving permission and accepted-authority checks. Include unknown quota in normal rotation. Persist generation-fenced Codex model catalogs so allocation, waiter recovery and extra-credit admission use the same account capabilities, including retained accepted models. Correct credit-refusal retry deadlines and extend independent policy verification.
- 35fb6fd: Connect portable subscription serving, candidate-aware durable recovery, and exact shared-session personal consent to the shared core. Preserve accepted models, authority and canonical history while executing an administrator-configured fallback. Add lease-backed, idempotent subscription selection and switch events. Runtime activation remains deployment-gated; remote-compaction conversion is not enabled.
- 7bf1a02: Add per-workspace, exact-model compaction preferences with atomic independent
  reset, shared effective-limit projection and a discoverable Models settings page.
  Add the verified native Haiku 5.5 profile with a 95k compaction default and tiered
  comparison pricing. Keep request-byte safety independent of token preferences.
- a8c2c2e: Recognize the included-capacity credit requirement in subscription diagnostics.
- 443ac28: Recover a turn when a managed sandbox command fails to start before dispatch
  inside an `exec_command` call. On every subscription-core route, checkpoint the
  answered model request first so the turn recovers with the existing
  connectivity backoff and limits instead of failing. The provable call is
  settled as not started (replay safe) rather than outcome unknown. Recoveries
  that interrupt a running tool now count toward the same budget until the turn
  makes tool progress, so they cannot loop without bound.

  A retryable failure that cannot recover automatically now says so instead of
  promising a retry. When recovery is exhausted, Retry stays available. Retry
  refusals now separate work that is still settling (`RETRY_EXECUTION_UNRESOLVED`)
  from a permanent unknown tool outcome (`RETRY_TOOL_OUTCOME_UNKNOWN`), and the
  web app tells the person what to do in each case. No migration or configuration
  change is required.

- 377213f: In shared sessions, a history attachment that the current requester's file access does not return (another participant's file, or one that is no longer available) now gets a receipt saying it is not available to the current requester, without guessing which, and with no download instruction. Previously the receipt told the model to fetch the file, the fetch failed, and the model reported the file as deleted. The file-authority boundary is unchanged.
- 51c2be9: Add notification-specific regression coverage for default-following sessions and existing or reusable schedule targets. Verify current defaults reach fresh selections without changing stored pins or already accepted occurrences, and document how to inspect hydrated attempt catalogs. Runtime behavior is unchanged.
- d7b947e: A running background command (a dev server, a long benchmark, a command whose output is still draining) no longer stops workspace checkpoints. Warm checkpoints taken during a turn were refused while a background command held the sandbox, potentially leaving later changes without a recovery point if the provider instance was lost. When the checkpoint is a Modal native snapshot (a point-in-time image of the paused box), it now runs around the exact active, unsupervised retained commands on the same box. A file a command was writing at that instant can be saved half-written; that is the accepted trade-off. Tar-style checkpoints still wait for commands. Such a checkpoint is recorded one generation behind the workspace, so it is never reported complete: periodic checkpoints continue, and a restore after provider loss shows the usual discontinuity warning. Rolling migration 0659 records the claim so a drain, a drain takeover or a late adoption can never publish it as the final workspace. Viewers, sibling turns, in-flight requests and supervised commands still block a checkpoint. The worker exports `opengeni_workspace_capture_skipped_total{backend,reason}` for warm checkpoint attempts that could not start.
- b65f3a1: Fix the worker image build failing with a permission error when the build context has no `.release` directory.
- aa0f483: Route Temporal SDK and core logs through the structured logger. Each record is one JSON line, and task tokens, identifiers and raw errors are projected out.
- Updated dependencies [fc57bd2]
- Updated dependencies [04ebc42]
- Updated dependencies [ab03f44]
- Updated dependencies [dbb2cb6]
- Updated dependencies [e03f1ff]
- Updated dependencies [12bcb8e]
- Updated dependencies [14a9340]
- Updated dependencies [608e907]
- Updated dependencies [c2f4153]
- Updated dependencies [d4c17b3]
- Updated dependencies [de2d721]
- Updated dependencies [35fb6fd]
- Updated dependencies [0380bc5]
- Updated dependencies [9eccfe5]
- Updated dependencies [7ae7683]
- Updated dependencies [931ac51]
- Updated dependencies [055015d]
- Updated dependencies [b969da0]
- Updated dependencies [8df9e66]
- Updated dependencies [4b2d2c5]
- Updated dependencies [1ee99c1]
- Updated dependencies [4cccd33]
- Updated dependencies [1756cfe]
- Updated dependencies [262e6b5]
- Updated dependencies [40e2542]
- Updated dependencies [90f297f]
- Updated dependencies [b194e31]
- Updated dependencies [6861501]
- Updated dependencies [cd6bf1d]
- Updated dependencies [91c7c0e]
- Updated dependencies [e8a3d83]
- Updated dependencies [63140a3]
- Updated dependencies [69a3f42]
- Updated dependencies [f86c658]
- Updated dependencies [ab1ea00]
- Updated dependencies [35fb6fd]
- Updated dependencies [f5ad69f]
- Updated dependencies [32528f8]
- Updated dependencies [bfed4f1]
- Updated dependencies [6372501]
- Updated dependencies [4532435]
- Updated dependencies [92b6aef]
- Updated dependencies [851cbdc]
- Updated dependencies [efb4c0c]
- Updated dependencies [590e42a]
- Updated dependencies [d393b9b]
- Updated dependencies [7e59f42]
- Updated dependencies [e112198]
- Updated dependencies [6d5f287]
- Updated dependencies [0eae048]
- Updated dependencies [17b262f]
- Updated dependencies [124bf22]
- Updated dependencies [c9f2c11]
- Updated dependencies [1d3019e]
- Updated dependencies [f96605f]
- Updated dependencies [715e812]
- Updated dependencies [496ce55]
- Updated dependencies [c08dfcd]
- Updated dependencies [21d64c1]
- Updated dependencies [4943abb]
- Updated dependencies [6a237fc]
- Updated dependencies [aab88de]
- Updated dependencies [5b31ec7]
- Updated dependencies [3822e5f]
- Updated dependencies [c47d199]
- Updated dependencies [3962da3]
- Updated dependencies [a90e943]
- Updated dependencies [e656292]
- Updated dependencies [c4dd318]
- Updated dependencies [4192cb9]
- Updated dependencies [225fcfc]
- Updated dependencies [8017d94]
- Updated dependencies [4c42f16]
- Updated dependencies [adf96dc]
- Updated dependencies [bc599cc]
- Updated dependencies [aeabfec]
- Updated dependencies [129ead3]
- Updated dependencies [ce7b403]
- Updated dependencies [f0244af]
- Updated dependencies [445baf4]
- Updated dependencies [7ae7683]
- Updated dependencies [121f6ed]
- Updated dependencies [2becf01]
- Updated dependencies [5b4a738]
- Updated dependencies [9712020]
- Updated dependencies [5baab79]
- Updated dependencies [3e00c37]
- Updated dependencies [b061e43]
- Updated dependencies [17374c1]
- Updated dependencies [334c470]
- Updated dependencies [296e862]
- Updated dependencies [96d7167]
- Updated dependencies [f7d53b2]
- Updated dependencies [0c6f5c4]
- Updated dependencies [9a84080]
- Updated dependencies [e29b641]
- Updated dependencies [c13d080]
- Updated dependencies [0a743b9]
- Updated dependencies [c878320]
- Updated dependencies [061ae01]
- Updated dependencies [b55185c]
- Updated dependencies [810d1d9]
- Updated dependencies [8e7cb8d]
- Updated dependencies [6313dd8]
- Updated dependencies [c7165c2]
- Updated dependencies [945490f]
- Updated dependencies [4d8eb5e]
- Updated dependencies [f718376]
- Updated dependencies [8e878ac]
- Updated dependencies [a876a1d]
- Updated dependencies [757c3d5]
- Updated dependencies [c502add]
- Updated dependencies [0001298]
- Updated dependencies [d842107]
- Updated dependencies [72b0312]
- Updated dependencies [c43f174]
- Updated dependencies [9701372]
- Updated dependencies [bc40348]
- Updated dependencies [4e4507c]
- Updated dependencies [6819496]
- Updated dependencies [d15e8e9]
- Updated dependencies [5eb1c32]
- Updated dependencies [da01634]
- Updated dependencies [ab3306a]
- Updated dependencies [0152516]
- Updated dependencies [4cb80a9]
- Updated dependencies [9ffe528]
- Updated dependencies [c7f468c]
- Updated dependencies [4435af0]
- Updated dependencies [560acdd]
- Updated dependencies [259d77e]
- Updated dependencies [eb68b58]
- Updated dependencies [86797dd]
- Updated dependencies [6b506e5]
- Updated dependencies [6a510ec]
- Updated dependencies [945c247]
- Updated dependencies [906d3c2]
- Updated dependencies [38b1ba1]
- Updated dependencies [42c87e4]
- Updated dependencies [1da17d9]
- Updated dependencies [6960770]
- Updated dependencies [4c73e2e]
- Updated dependencies [9a252af]
- Updated dependencies [7b825ec]
- Updated dependencies [e125c0c]
- Updated dependencies [a4f19c2]
- Updated dependencies [3426850]
- Updated dependencies [412671a]
- Updated dependencies [55eb9b0]
- Updated dependencies [32851ac]
- Updated dependencies [a15f487]
- Updated dependencies [63bf721]
- Updated dependencies [bd61cb7]
- Updated dependencies [d060b10]
- Updated dependencies [3a4a435]
- Updated dependencies [83af41e]
- Updated dependencies [ae01a91]
- Updated dependencies [14343e4]
- Updated dependencies [2b8ee21]
- Updated dependencies [1489689]
- Updated dependencies [78c28ca]
- Updated dependencies [71c42bf]
- Updated dependencies [9a7c8fe]
- Updated dependencies [5d42a57]
- Updated dependencies [6d5b2ba]
- Updated dependencies [a9f5b24]
- Updated dependencies [a390b9e]
- Updated dependencies [7b51a1a]
- Updated dependencies [945c247]
- Updated dependencies [db51750]
- Updated dependencies [10624f7]
- Updated dependencies [2fb5ec6]
- Updated dependencies [7f257db]
- Updated dependencies [70332a4]
- Updated dependencies [feb1737]
- Updated dependencies [6861501]
- Updated dependencies [6861501]
- Updated dependencies [a81a567]
- Updated dependencies [6861501]
- Updated dependencies [6861501]
- Updated dependencies [b90e5fa]
- Updated dependencies [d2abf63]
- Updated dependencies [5441ac9]
- Updated dependencies [fe9bbb4]
- Updated dependencies [322f26c]
- Updated dependencies [945c247]
- Updated dependencies [cb9e426]
- Updated dependencies [d1796f9]
- Updated dependencies [e8c3557]
- Updated dependencies [5cdfbaa]
- Updated dependencies [7926f10]
- Updated dependencies [1041a61]
- Updated dependencies [5cb6d71]
- Updated dependencies [732a788]
- Updated dependencies [8cf9e0a]
- Updated dependencies [7852cda]
- Updated dependencies [132684f]
- Updated dependencies [726bdc1]
- Updated dependencies [11779ba]
- Updated dependencies [09928dc]
- Updated dependencies [dde17a8]
- Updated dependencies [66b3026]
- Updated dependencies [844c089]
- Updated dependencies [6d97d6a]
- Updated dependencies [a51c96e]
- Updated dependencies [bc1f47f]
- Updated dependencies [f4b1061]
- Updated dependencies [3179009]
- Updated dependencies [11946c9]
- Updated dependencies [a9a0395]
- Updated dependencies [7f3f19f]
- Updated dependencies [7ce535f]
- Updated dependencies [d7be9e8]
- Updated dependencies [2be8529]
- Updated dependencies [340472b]
- Updated dependencies [90561db]
- Updated dependencies [35fb6fd]
- Updated dependencies [df83216]
- Updated dependencies [35fb6fd]
- Updated dependencies [ab4378c]
- Updated dependencies [733f01d]
- Updated dependencies [0613dca]
- Updated dependencies [4d5934e]
- Updated dependencies [f7c7eec]
- Updated dependencies [ce61681]
- Updated dependencies [d94b666]
- Updated dependencies [43f9b03]
- Updated dependencies [347b581]
- Updated dependencies [35fb6fd]
- Updated dependencies [35fb6fd]
- Updated dependencies [41e4795]
- Updated dependencies [35fb6fd]
- Updated dependencies [b6ce509]
- Updated dependencies [35fb6fd]
- Updated dependencies [1727b17]
- Updated dependencies [a34d8f5]
- Updated dependencies [35fb6fd]
- Updated dependencies [35fb6fd]
- Updated dependencies [fe01a43]
- Updated dependencies [35fb6fd]
- Updated dependencies [9975001]
- Updated dependencies [35fb6fd]
- Updated dependencies [5a4a742]
- Updated dependencies [e712954]
- Updated dependencies [8906166]
- Updated dependencies [1382728]
- Updated dependencies [2889108]
- Updated dependencies [7bf1a02]
- Updated dependencies [a13bf1a]
- Updated dependencies [fa73fc0]
- Updated dependencies [443ac28]
- Updated dependencies [dd82a5c]
- Updated dependencies [0bc3889]
- Updated dependencies [003cd3d]
- Updated dependencies [0b5bf2c]
- Updated dependencies [945c247]
- Updated dependencies [c676ae8]
- Updated dependencies [4750ce7]
- Updated dependencies [51c2be9]
- Updated dependencies [4e19def]
- Updated dependencies [4b568b4]
- Updated dependencies [d7b947e]
- Updated dependencies [aa0f483]
- Updated dependencies [e8a5b0a]
- Updated dependencies [a91718c]
- Updated dependencies [c245c16]
  - @opengeni/contracts@2.0.0
  - @opengeni/core@2.0.0
  - @opengeni/sdk@2.0.0
  - @opengeni/interaction@2.0.0
  - @opengeni/config@2.0.0
  - @opengeni/runtime@2.0.0
  - @opengeni/agent-proto@2.0.0
  - @opengeni/db@2.0.0
  - @opengeni/subscriptions@2.0.0
  - @opengeni/observability@2.0.0
  - @opengeni/codex@2.0.0
  - @opengeni/events@2.0.0
  - @opengeni/storage@2.0.0
  - @opengeni/documents@2.0.0
  - @opengeni/tool-gateway@2.0.0
  - @opengeni/codemode@2.0.0
  - @opengeni/vaults-onepassword@2.0.0
  - @opengeni/vaults@2.0.0
  - @opengeni/xai-subscription@2.0.0
  - @opengeni/capabilities@2.0.0
  - @opengeni/github@2.0.0
  - @opengeni/jev@2.0.0
  - @opengeni/network@2.0.0

## 1.4.4

### Patch Changes

- Updated dependencies [db21f93]
- Updated dependencies [62e718d]
- Updated dependencies [6384dbd]
- Updated dependencies [2edfa4c]
  - @opengeni/db@1.4.4
  - @opengeni/runtime@1.4.4
  - @opengeni/contracts@1.4.4
  - @opengeni/sdk@1.4.4
  - @opengeni/interaction@1.4.4
  - @opengeni/observability@1.4.4
  - @opengeni/core@1.4.4
  - @opengeni/documents@1.4.4
  - @opengeni/events@1.4.4
  - @opengeni/capabilities@1.4.4
  - @opengeni/codemode@1.4.4
  - @opengeni/codex@1.4.4
  - @opengeni/config@1.4.4
  - @opengeni/github@1.4.4
  - @opengeni/storage@1.4.4
  - @opengeni/tool-gateway@1.4.4
  - @opengeni/agent-proto@1.4.4
  - @opengeni/jev@1.4.4
  - @opengeni/network@1.4.4
  - @opengeni/xai-subscription@1.4.4

## 1.4.3

### Patch Changes

- Updated dependencies [19a16ef]
- Updated dependencies [63c7473]
- Updated dependencies [1a05862]
- Updated dependencies [c0c0f74]
  - @opengeni/runtime@1.4.3
  - @opengeni/config@1.4.3
  - @opengeni/sdk@1.4.3
  - @opengeni/core@1.4.3
  - @opengeni/db@1.4.3
  - @opengeni/documents@1.4.3
  - @opengeni/github@1.4.3
  - @opengeni/storage@1.4.3
  - @opengeni/codemode@1.4.3
  - @opengeni/events@1.4.3
  - @opengeni/agent-proto@1.4.3
  - @opengeni/capabilities@1.4.3
  - @opengeni/codex@1.4.3
  - @opengeni/contracts@1.4.3
  - @opengeni/interaction@1.4.3
  - @opengeni/jev@1.4.3
  - @opengeni/network@1.4.3
  - @opengeni/observability@1.4.3
  - @opengeni/tool-gateway@1.4.3
  - @opengeni/xai-subscription@1.4.3

## 1.4.2

### Patch Changes

- @opengeni/agent-proto@1.4.2
- @opengeni/capabilities@1.4.2
- @opengeni/codemode@1.4.2
- @opengeni/codex@1.4.2
- @opengeni/config@1.4.2
- @opengeni/contracts@1.4.2
- @opengeni/core@1.4.2
- @opengeni/db@1.4.2
- @opengeni/documents@1.4.2
- @opengeni/events@1.4.2
- @opengeni/github@1.4.2
- @opengeni/interaction@1.4.2
- @opengeni/jev@1.4.2
- @opengeni/network@1.4.2
- @opengeni/observability@1.4.2
- @opengeni/runtime@1.4.2
- @opengeni/sdk@1.4.2
- @opengeni/storage@1.4.2
- @opengeni/tool-gateway@1.4.2
- @opengeni/xai-subscription@1.4.2

## 1.4.1

### Patch Changes

- 9ac9a14: Time-to-first-token is now honest and alerted where it is actionable. TTFT buckets run to 300 seconds instead of saturating at 10. New `opengeni_model_request_pre_dispatch_seconds` measures OpenGeni's own per-request work before the provider sees bytes, and `opengeni_model_provider_ttft_seconds{content="any"|"text"}` measures provider latency from literal dispatch. The absolute first-token alert is replaced by tight alerts on OpenGeni-owned dispatch latency and a per-provider regression alert against each provider's own 24-hour baseline.
- a937996: Count provider web search and fetch calls. The worker now exports `opengeni_web_search_calls_total{operation,provider,outcome}` and `opengeni_web_search_call_duration_seconds`, and logs `web search provider call failed` with the provider status, so operators can alert on a failing search provider.
- Updated dependencies [eeb73ee]
- Updated dependencies [fe1f64d]
- Updated dependencies [9145bad]
- Updated dependencies [be95071]
- Updated dependencies [1f112d5]
- Updated dependencies [82cd591]
- Updated dependencies [e6d35b9]
- Updated dependencies [0674635]
- Updated dependencies [0674635]
- Updated dependencies [d14de0c]
- Updated dependencies [55bddfe]
- Updated dependencies [784e862]
- Updated dependencies [c06d45a]
- Updated dependencies [f290348]
- Updated dependencies [e852eb7]
- Updated dependencies [aedc3b9]
  - @opengeni/core@1.4.1
  - @opengeni/db@1.4.1
  - @opengeni/codemode@1.4.1
  - @opengeni/contracts@1.4.1
  - @opengeni/sdk@1.4.1
  - @opengeni/config@1.4.1
  - @opengeni/runtime@1.4.1
  - @opengeni/documents@1.4.1
  - @opengeni/events@1.4.1
  - @opengeni/capabilities@1.4.1
  - @opengeni/codex@1.4.1
  - @opengeni/github@1.4.1
  - @opengeni/interaction@1.4.1
  - @opengeni/observability@1.4.1
  - @opengeni/storage@1.4.1
  - @opengeni/tool-gateway@1.4.1
  - @opengeni/agent-proto@1.4.1
  - @opengeni/jev@1.4.1
  - @opengeni/network@1.4.1
  - @opengeni/xai-subscription@1.4.1

## 1.4.0

### Minor Changes

- 673bb53: Add provider-agnostic web search. When a deployment names a search provider (TinyFish, Exa, Tavily, Firecrawl, Brave, Jina, or self-hosted SearXNG), models without hosted search receive `web_search` and `web_fetch` tools; hosted search stays the default where it exists, and `replace` mode can swap it. Priced calls are credit-billed at provider cost plus 5%. Off until configured.

### Patch Changes

- 3fa351f: Recover pending managed-home resolver transitions through the existing durable same-turn checkpoint.
- 5451b38: Distinguish an exact committed sandbox mutation receipt from rejection of its output after authority changes. Preserve the non-retryable typed failure through SDK tools and stop later dispatches in the same invocation without hiding uncertain batch items. Missing, mismatched, rolled-back, and caller-owned transaction receipts remain unknown; existing history and recovery authority are unchanged.
- d3a8cf2: Reuse fresh subscription lease confirmations between runtime and usage checkpoints to avoid redundant database heartbeats. Preserve the independent timer, expiry checks, exact ownership fences, and immediate retry after failed renewal.
- Updated dependencies [bd9521c]
- Updated dependencies [5a0c6f3]
- Updated dependencies [e0ccba8]
- Updated dependencies [8e11301]
- Updated dependencies [664eabf]
- Updated dependencies [48c5eec]
- Updated dependencies [ef0f1c8]
- Updated dependencies [08ce841]
- Updated dependencies [ee1c07e]
- Updated dependencies [92a5024]
- Updated dependencies [ee1c07e]
- Updated dependencies [673bb53]
- Updated dependencies [e01662a]
- Updated dependencies [5451b38]
- Updated dependencies [36ff885]
- Updated dependencies [2a65d6e]
  - @opengeni/contracts@1.4.0
  - @opengeni/db@1.4.0
  - @opengeni/sdk@1.4.0
  - @opengeni/config@1.4.0
  - @opengeni/core@1.4.0
  - @opengeni/runtime@1.4.0
  - @opengeni/capabilities@1.4.0
  - @opengeni/codemode@1.4.0
  - @opengeni/codex@1.4.0
  - @opengeni/documents@1.4.0
  - @opengeni/events@1.4.0
  - @opengeni/github@1.4.0
  - @opengeni/interaction@1.4.0
  - @opengeni/observability@1.4.0
  - @opengeni/storage@1.4.0
  - @opengeni/tool-gateway@1.4.0
  - @opengeni/agent-proto@1.4.0
  - @opengeni/jev@1.4.0
  - @opengeni/network@1.4.0
  - @opengeni/xai-subscription@1.4.0

## 1.3.0

### Patch Changes

- 9294e9c: Keep opaque model-tool approval IDs out of UUID-only programmatic operation lookups so approved and rejected calls resume correctly.
- Updated dependencies [1670f64]
- Updated dependencies [62006f1]
- Updated dependencies [fd4346c]
- Updated dependencies [178b5ae]
- Updated dependencies [2aed1a1]
- Updated dependencies [757a7e4]
- Updated dependencies [414d416]
  - @opengeni/core@1.3.0
  - @opengeni/db@1.3.0
  - @opengeni/runtime@1.3.0
  - @opengeni/contracts@1.3.0
  - @opengeni/capabilities@1.3.0
  - @opengeni/codemode@1.3.0
  - @opengeni/observability@1.3.0
  - @opengeni/sdk@1.3.0
  - @opengeni/tool-gateway@1.3.0
  - @opengeni/documents@1.3.0
  - @opengeni/events@1.3.0
  - @opengeni/codex@1.3.0
  - @opengeni/config@1.3.0
  - @opengeni/github@1.3.0
  - @opengeni/interaction@1.3.0
  - @opengeni/storage@1.3.0
  - @opengeni/agent-proto@1.3.0
  - @opengeni/jev@1.3.0
  - @opengeni/network@1.3.0
  - @opengeni/xai-subscription@1.3.0

## 1.2.0

### Minor Changes

- d870f32: Support model-scoped signup and coupon credits with a shared operator default and
  per-offer overrides. Update coverage at runtime, spend eligible promotions before
  general credits, and preserve allocation and retry accounting. Keep scoped coupon
  redemption separate from paid top-ups. Show credit funding in model selection and
  current coverage on demand in billing. Legacy unrestricted grants stay unrestricted.

### Patch Changes

- Updated dependencies [7424e7c]
- Updated dependencies [1033595]
- Updated dependencies [11c4d3c]
- Updated dependencies [21c8904]
- Updated dependencies [d870f32]
  - @opengeni/db@1.2.0
  - @opengeni/sdk@1.2.0
  - @opengeni/config@1.2.0
  - @opengeni/contracts@1.2.0
  - @opengeni/runtime@1.2.0
  - @opengeni/core@1.2.0
  - @opengeni/documents@1.2.0
  - @opengeni/events@1.2.0
  - @opengeni/codemode@1.2.0
  - @opengeni/github@1.2.0
  - @opengeni/storage@1.2.0
  - @opengeni/codex@1.2.0
  - @opengeni/interaction@1.2.0
  - @opengeni/observability@1.2.0
  - @opengeni/tool-gateway@1.2.0
  - @opengeni/agent-proto@1.2.0
  - @opengeni/capabilities@1.2.0
  - @opengeni/jev@1.2.0
  - @opengeni/network@1.2.0
  - @opengeni/xai-subscription@1.2.0

## 1.1.0

### Patch Changes

- c600e3a: Use the full scoped model catalog for goal continuation and validate goal Resume before changing state. Preserve specific admission pause reasons and show the actionable rationale in the existing goal controls.
- f895d19: Give durable worker recovery sole ownership of provider retries, add bounded backoff jitter, preserve nested HTTP error classification, and observe recovery outcomes across response and compaction attempts.
- Updated dependencies [5fd6c55]
- Updated dependencies [c600e3a]
- Updated dependencies [f895d19]
- Updated dependencies [411b3b5]
- Updated dependencies [4d5053f]
- Updated dependencies [208dec1]
- Updated dependencies [4cd01cd]
  - @opengeni/contracts@1.1.0
  - @opengeni/core@1.1.0
  - @opengeni/runtime@1.1.0
  - @opengeni/db@1.1.0
  - @opengeni/sdk@1.1.0
  - @opengeni/config@1.1.0
  - @opengeni/codemode@1.1.0
  - @opengeni/codex@1.1.0
  - @opengeni/documents@1.1.0
  - @opengeni/events@1.1.0
  - @opengeni/github@1.1.0
  - @opengeni/interaction@1.1.0
  - @opengeni/observability@1.1.0
  - @opengeni/storage@1.1.0
  - @opengeni/tool-gateway@1.1.0
  - @opengeni/agent-proto@1.1.0
  - @opengeni/capabilities@1.1.0
  - @opengeni/jev@1.1.0
  - @opengeni/network@1.1.0
  - @opengeni/xai-subscription@1.1.0

## 1.0.2

### Patch Changes

- 6fccfa0: Release completed Connected Machine command output once its exact tool result is
  durable, instead of retaining it until a long turn ends. Preserve parallel and
  background output ownership, and allow failed final acknowledgements to retry.
  Persist independent background output custody after verified PostgreSQL capture,
  then reconcile release on its original connection even after worker loss.
- Updated dependencies [43da85e]
- Updated dependencies [ee6b145]
- Updated dependencies [6fccfa0]
- Updated dependencies [4476ca7]
- Updated dependencies [f9e33b5]
- Updated dependencies [e16aa17]
- Updated dependencies [cbe4357]
- Updated dependencies [9925fe2]
  - @opengeni/sdk@1.0.1
  - @opengeni/db@1.0.1
  - @opengeni/runtime@1.0.1
  - @opengeni/contracts@1.0.1
  - @opengeni/core@1.0.1
  - @opengeni/observability@1.0.1
  - @opengeni/codemode@1.0.1
  - @opengeni/documents@1.0.1
  - @opengeni/events@1.0.1
  - @opengeni/codex@1.0.1
  - @opengeni/config@1.0.1
  - @opengeni/github@1.0.1
  - @opengeni/interaction@1.0.1
  - @opengeni/storage@1.0.1
  - @opengeni/tool-gateway@1.0.1
  - @opengeni/agent-proto@1.0.1
  - @opengeni/capabilities@1.0.1
  - @opengeni/jev@1.0.1
  - @opengeni/network@1.0.1
  - @opengeni/xai-subscription@1.0.1

## 1.0.0

### Major Changes

- Reset package versioning: every published `@opengeni/*` package now releases together at one shared version, starting at 1.0.0. Install all `@opengeni` packages at the same version. Earlier versions are retired.

## 2.3.5

### Patch Changes

- Updated dependencies [6fee02a]
  - @opengeni/db@6.7.2
  - @opengeni/core@5.3.2
  - @opengeni/documents@0.8.44
  - @opengeni/events@0.4.42

## 2.3.4

### Patch Changes

- Updated dependencies [627ff68]
  - @opengeni/core@5.3.1
  - @opengeni/sdk@7.8.1
  - @opengeni/codemode@0.7.2
  - @opengeni/runtime@4.8.1
  - @opengeni/db@6.7.1
  - @opengeni/documents@0.8.43
  - @opengeni/events@0.4.41

## 2.3.3

### Patch Changes

- 2f09c54: Add unified workspace/organization usage and visible-call readers over recorded
  facts without changing debit or access semantics.
  Distinguish deleted retained usage from private amounts and expose the prior
  cache denominator and historical telemetry coverage.
  Bound successful responses to a 60-second, authorization/visibility-fenced server
  cache and return an actionable friendly error for statement timeouts.
- c82f66a: Clarify the default result for an explicitly rejected tool approval: that proposed call was not executed. Preserve custom rejection reasons, intervention results and approved-call outcomes.
- 746464c: Add a launch-load safety switch that pauses new managed account sign-ups without affecting existing users. Rolling migration 0585 adds an append-only, operator-only runtime switch (`set_managed_auth_new_signups_enabled`, read by the API on every sign-up decision, so a flip applies to the next request with no restart), and `OPENGENI_MANAGED_AUTH_NEW_SIGNUPS_ENABLED=false` remains the deployment ceiling. While paused, email sign-up returns `403` with code `NEW_SIGNUPS_PAUSED` and Google/GitHub refuse unknown provider accounts with `error=signup_disabled`; sign-in, sessions, password reset, email verification, and invitation-bound account setup keep working. The managed-session client config gains an additive `newSignupsEnabled` field (absent means `true`), `@opengeni/contracts` exports `MANAGED_AUTH_NEW_SIGNUPS_PAUSED_CODE`, `@opengeni/db` exports `readManagedAuthNewSignupsSwitch`, and the control worker publishes `opengeni_managed_auth_new_signups_runtime_enabled`.
- 978981a: Present expected sandbox lifecycle waits during model preparation as waiting rather than failed. Retain technical failure receipts and keep actual model and provider failures visible.
- ac20181: Recognize documented OpenAI and Claude spend limits, ramp/overload and safety failures. Keep payment refusals distinct from exhausted credits and unknown Claude stream errors conservative, preserve authoritative HTTP refusals, and honor Azure millisecond retry hints without changing side-effect recovery boundaries.
- Updated dependencies [a0f5728]
- Updated dependencies [aa41b15]
- Updated dependencies [981ba72]
- Updated dependencies [3be5798]
- Updated dependencies [af57cf9]
- Updated dependencies [6ca71f6]
- Updated dependencies [8ce490f]
- Updated dependencies [692a1f5]
- Updated dependencies [fe2aa8c]
- Updated dependencies [e6036b3]
- Updated dependencies [b710f5e]
- Updated dependencies [395becb]
- Updated dependencies [1b482bf]
- Updated dependencies [a651f55]
- Updated dependencies [e103581]
- Updated dependencies [aa41b15]
- Updated dependencies [e0d4bd4]
- Updated dependencies [c7c09fd]
- Updated dependencies [2f09c54]
- Updated dependencies [303ed6c]
- Updated dependencies [9ca494c]
- Updated dependencies [3cc26b5]
- Updated dependencies [3395acc]
- Updated dependencies [f38dac6]
- Updated dependencies [18216d2]
- Updated dependencies [18216d2]
- Updated dependencies [5b809eb]
- Updated dependencies [81a5d9d]
- Updated dependencies [00000d7]
- Updated dependencies [aa41b15]
- Updated dependencies [7705d65]
- Updated dependencies [746464c]
- Updated dependencies [272c016]
- Updated dependencies [2a47520]
- Updated dependencies [ac20181]
- Updated dependencies [fa0a9ef]
- Updated dependencies [53b2c83]
- Updated dependencies [6fc73e3]
- Updated dependencies [6cdc0aa]
- Updated dependencies [b32b5f6]
- Updated dependencies [0fba21e]
- Updated dependencies [97d4f07]
- Updated dependencies [1826595]
- Updated dependencies [b4d1c5b]
- Updated dependencies [14e95e9]
- Updated dependencies [8323e90]
- Updated dependencies [8f8629d]
- Updated dependencies [f23caa9]
- Updated dependencies [44d5ee5]
  - @opengeni/db@6.7.0
  - @opengeni/contracts@5.8.0
  - @opengeni/core@5.3.0
  - @opengeni/config@3.4.0
  - @opengeni/runtime@4.8.0
  - @opengeni/sdk@7.8.0
  - @opengeni/tool-gateway@0.1.20
  - @opengeni/network@0.3.2
  - @opengeni/observability@0.8.39
  - @opengeni/capabilities@0.3.7
  - @opengeni/documents@0.8.42
  - @opengeni/events@0.4.40
  - @opengeni/codemode@0.7.1
  - @opengeni/codex@0.2.33
  - @opengeni/github@0.8.4
  - @opengeni/interaction@0.4.47
  - @opengeni/storage@0.2.140
  - @opengeni/xai-subscription@0.1.6

## 2.3.2

### Patch Changes

- 4a63d4f: A Modal box kept warm only by legacy background commands (a dev server, a command whose large output is still draining, a stopped command the provider no longer answers for) is no longer held until the provider deadline kills it uncaptured, which left the session unable to restore. Once every session of the sandbox group has been unused for `OPENGENI_SANDBOX_IDLE_COMMAND_CONTAINMENT_MS` (default 30 minutes; above the idle grace, below the rotation lead, and before an explicit Modal idle timeout), the reaper checkpoints the current workspace excluding exactly those commands, stops the box, and settles the commands `lost` with reason `idle_containment`. The next turn restores the saved workspace. "Unused" comes from durable facts only: no open turn or pending approval or human-input request, no pending quiescence, no `wait_for_input` or unclaimed turn-starting input within the window (counted from the wait deadline and the input creation), no other holder or writer, and the newest turn, holder change and write older than the window. A command the agent is waiting on keeps running until the provider-deadline backstop. That backstop now also captures behind a cancelled, failed or superseded owner without a quiescence receipt, instead of letting the box die uncaptured. Rolling migration 0547 stamps holder changes on the lease and adds a health-independent containment inventory, replacing the separate unobservable-command and stopping-with-provider-errors predicates; pre-0547 workers keep their unchanged inventory. Commands settled by containment, by provider-deadline rotation (`provider_deadline_containment`), by provider loss during that drain, by provider loss seen while routing, or by the operator cold-loss reconciliation now get `session.command.finished` and the agent notice in the same transaction, for example "`bun run dev` was stopped because nobody used this session for 30 minutes and nothing was waiting on it; the workspace was saved. Restart it if you still need it." Previously those settlements were silent. Supervised commands keep their own proof gate. The reaper exports `opengeni_sandbox_command_containment_total{outcome}`.
- 7dc8eaf: Park genuine pre-dispatch Modal setup exhaustion without failing or replaying the accepted turn or replenishing its finite recovery budget.
- 82b6358: Continue fixed Modal capability and file-visibility probes through transient transport failures by observing their original invocation. Report uncertain retained stdin acknowledgements without encouraging another input write.
- 404854d: Let turn cleanup consume exact retained-command terminal proof committed by another worker, including when the original control transport hangs. Drain the worker gracefully when finalization stalls so concurrent turns checkpoint and resume without spending their unexpected-worker-death recovery allowance. Keep standalone host exit as a final backstop; bare activity hosts supply the worker drain edge and embedded services own their termination policy.
- 70af8bb: Fence subscription lease renewal against expired ownership under lock contention. Share account selection and worker lease deadlines between subscription providers. Preserve Claude model-specific quota evidence and exact dispatched-token identity through concurrent responses, refreshes and delayed finalization.
- Updated dependencies [12ef019]
- Updated dependencies [7798558]
- Updated dependencies [45e1b4f]
- Updated dependencies [09289aa]
- Updated dependencies [521ae01]
- Updated dependencies [1ac93e3]
- Updated dependencies [351cd79]
- Updated dependencies [da4ba6f]
- Updated dependencies [697263e]
- Updated dependencies [b052ad3]
- Updated dependencies [56584f9]
- Updated dependencies [31e3771]
- Updated dependencies [76ff363]
- Updated dependencies [d2fe11d]
- Updated dependencies [c60d38a]
- Updated dependencies [d1bb05c]
- Updated dependencies [4a63d4f]
- Updated dependencies [946f6c3]
- Updated dependencies [7f70820]
- Updated dependencies [fb55322]
- Updated dependencies [7dc8eaf]
- Updated dependencies [82b6358]
- Updated dependencies [9b70b4a]
- Updated dependencies [f146f78]
- Updated dependencies [1f3e11a]
- Updated dependencies [91cc03e]
- Updated dependencies [3b7496e]
- Updated dependencies [5dacdd7]
- Updated dependencies [c755ff4]
- Updated dependencies [e9b9730]
- Updated dependencies [1133a8e]
- Updated dependencies [351cd79]
- Updated dependencies [131eda2]
- Updated dependencies [cbb3e36]
- Updated dependencies [328eaaa]
- Updated dependencies [479ec20]
- Updated dependencies [351cd79]
- Updated dependencies [351cd79]
- Updated dependencies [fcaf518]
- Updated dependencies [404854d]
- Updated dependencies [70af8bb]
- Updated dependencies [103faae]
- Updated dependencies [3a921bf]
  - @opengeni/contracts@5.7.0
  - @opengeni/db@6.6.0
  - @opengeni/sdk@7.7.0
  - @opengeni/runtime@4.7.0
  - @opengeni/codemode@0.7.0
  - @opengeni/core@5.2.0
  - @opengeni/config@3.3.0
  - @opengeni/capabilities@0.3.6
  - @opengeni/observability@0.8.38
  - @opengeni/codex@0.2.32
  - @opengeni/documents@0.8.41
  - @opengeni/events@0.4.39
  - @opengeni/github@0.8.3
  - @opengeni/interaction@0.4.46
  - @opengeni/storage@0.2.139
  - @opengeni/tool-gateway@0.1.19

## 2.3.1

### Patch Changes

- Updated dependencies [3f7ff5b]
- Updated dependencies [3a688de]
- Updated dependencies [5e1175d]
  - @opengeni/sdk@7.6.1
  - @opengeni/runtime@4.6.0
  - @opengeni/db@6.5.0
  - @opengeni/codemode@0.6.8
  - @opengeni/core@5.1.1
  - @opengeni/documents@0.8.40
  - @opengeni/events@0.4.38

## 2.3.0

### Minor Changes

- e5b0123: Release the developer-setup API-key preset and SDK mirror with its credential ceiling preserved across sessions, delegated tools, automations and scheduled runs. Include the scheduled setup-policy identity migration and the bundled skills-only developer setup guide.

### Patch Changes

- a1a23d2: Recover raw PostgreSQL rollback failures during turn startup using the existing exact-attempt recovery boundary. Present database failures without raw SQL or parameters, including historical failure events.
- 4762e1a: Collect product usage analytics server-side, independent of browser analytics consent.

  Record throttled, batched presence for managed browser sessions and publish `opengeni_active_users{window}` from control workers. Add the `user.active`, `credits.granted` (grant class) and `connection.revoked` (provider class) lifecycle facts, live `opengeni_sessions_created_total{surface,created_by_kind,root}` and `opengeni_user_messages_total{surface}` counters, and database-derived `opengeni_credit_grants_total{grant_class}` / `opengeni_credit_granted_micros_total{grant_class}` that include trigger-written trial grants.

  Add an idempotent operator backfill (`bun run db:backfill-lifecycle-facts`) for lifecycle facts captured before the first lifecycle consumer registered.

  Give the logical workspace capture its own `opengeni_workspace_capture_revision_duration_seconds` histogram so it no longer collides with the physical capture histogram's label set in one worker registry.

- Updated dependencies [e5b0123]
- Updated dependencies [e5b0123]
- Updated dependencies [4762e1a]
  - @opengeni/contracts@5.6.0
  - @opengeni/core@5.1.0
  - @opengeni/db@6.4.0
  - @opengeni/runtime@4.5.0
  - @opengeni/sdk@7.6.0
  - @opengeni/codemode@0.6.7
  - @opengeni/codex@0.2.31
  - @opengeni/config@3.2.1
  - @opengeni/documents@0.8.39
  - @opengeni/events@0.4.37
  - @opengeni/github@0.8.2
  - @opengeni/interaction@0.4.45
  - @opengeni/observability@0.8.37
  - @opengeni/storage@0.2.138
  - @opengeni/tool-gateway@0.1.18

## 2.2.1

### Patch Changes

- 55f1cdd: Checkpoint managed browsers before provider expiry through existing encrypted
  suspension receipts. Exact lease and controller claims fence capture, publication
  and cleanup; retries retain one operation and never recapture a committed artifact.
  Share browser authority derivation through leaf exports used by API and worker.
- f874217: Make browser sign-in the default Claude subscription connection flow, with profile access for current usage/reset times and encrypted automatic token renewal. Reuse native workspace/organization connection ownership and access policy, bind one-use PKCE attempts to the human/browser/current generation, and preserve original model-request bindings across token renewal. Keep inference-only setup tokens as a clearly labelled fallback, and send JSON for browser usage-refresh mutations.
- c7bb6f1: Stop deterministic goal retries for terminal or unavailable-model sessions,
  preserve frozen connector authority through voice delegation and handoff, and
  request advertised OAuth offline access for generic native MCP connections.
  Distinguish MCP teardown warnings from connection failures in safe telemetry.

  Freeze initial-turn connector accounts against executable workspace defaults,
  matching follow-up admission while preserving explicit selections and exclusions.

  Validate scheduled generated sessions against the full accepted agent
  configuration and instruction alias during queued recovery.

- f26c4f5: Recover transient Modal sandbox readiness failures before command dispatch and observe uncertain probe starts without replay.
- 3545ca3: Include exact accepted-turn initiator context in signed credential-provider
  requests, with human/service/agent attribution and bounded causal lineage for
  children, continuations, and coalesced updates. Preserve initiating-human fields
  and authorization; expose the additive context through the SDK verifier.
- 665e849: Share execution's effective turn-tool selection with credential-provider MCP
  targeting and preparation so follow-up turns retain their per-turn headers,
  without widening tool selection or connection authority.
- 45d1301: Preserve bounded exact OpenAI/Azure streamed failure diagnostics separately from safe error messages, and classify provider terminal codes for existing bounded same-turn recovery. Invalid requests, safety refusals, and unknown terminal codes remain non-retryable; Codex and SuperGrok keep their transport-owned behavior.
- 45d1301: Keep streamed safety diagnostics terminal even under server-error codes, recognize bounded diagnostic-only context overflows for compaction, and retain HTTP Retry-After evidence on yielded Responses failures so long quota waits do not enter automatic recovery.
- 0bbe2e7: Every `session.requiresAction` approval entry now carries the same top-level `id`, `name`, and `arguments`, whether it is the first pause of a turn or a later one after a decision. `id` is the `approvalId` that `sendApprovalDecision` accepts (the pending tool call id). Historical fields (`rawItem`, `raw`) remain for compatibility. The SDK exports this as `SessionApprovalRequest`.
- Updated dependencies [e01fc8e]
- Updated dependencies [a6ff780]
- Updated dependencies [6a97313]
- Updated dependencies [0bbe2e7]
- Updated dependencies [55f1cdd]
- Updated dependencies [6a97313]
- Updated dependencies [45d1301]
- Updated dependencies [45d1301]
- Updated dependencies [48f5d39]
- Updated dependencies [c8830e0]
- Updated dependencies [04640d1]
- Updated dependencies [fd5fb34]
- Updated dependencies [0bbe2e7]
- Updated dependencies [b45621d]
- Updated dependencies [b45621d]
- Updated dependencies [45d1301]
- Updated dependencies [f874217]
- Updated dependencies [b45621d]
- Updated dependencies [45d1301]
- Updated dependencies [c7bb6f1]
- Updated dependencies [0bbe2e7]
- Updated dependencies [0bbe2e7]
- Updated dependencies [0bbe2e7]
- Updated dependencies [79f4635]
- Updated dependencies [46e3a8e]
- Updated dependencies [f26c4f5]
- Updated dependencies [3545ca3]
- Updated dependencies [665e849]
- Updated dependencies [665e849]
- Updated dependencies [45d1301]
- Updated dependencies [45d1301]
- Updated dependencies [45d1301]
- Updated dependencies [45d1301]
- Updated dependencies [0bbe2e7]
- Updated dependencies [0bbe2e7]
- Updated dependencies [dd6795c]
- Updated dependencies [0bbe2e7]
- Updated dependencies [45d1301]
- Updated dependencies [b45621d]
- Updated dependencies [5b48f00]
- Updated dependencies [5b48f00]
- Updated dependencies [709eef2]
- Updated dependencies [5b48f00]
- Updated dependencies [0bbe2e7]
- Updated dependencies [6a97313]
  - @opengeni/db@6.3.0
  - @opengeni/sdk@7.5.0
  - @opengeni/contracts@5.5.0
  - @opengeni/agent-proto@0.6.1
  - @opengeni/core@5.0.1
  - @opengeni/interaction@0.4.44
  - @opengeni/capabilities@0.3.5
  - @opengeni/jev@0.2.1
  - @opengeni/runtime@4.4.0
  - @opengeni/codex@0.2.30
  - @opengeni/config@3.2.0
  - @opengeni/xai-subscription@0.1.5
  - @opengeni/documents@0.8.38
  - @opengeni/events@0.4.36
  - @opengeni/codemode@0.6.6
  - @opengeni/github@0.8.1
  - @opengeni/observability@0.8.36
  - @opengeni/storage@0.2.137
  - @opengeni/tool-gateway@0.1.17

## 2.2.0

### Minor Changes

- 8669490: Add per-person product lifecycle facts to the durable host export as a third kind, `lifecycle_fact`. Migration `0532_product_lifecycle_fact_export.sql` (rolling) captures one content-free fact per sign-up, email verification, sign-in, organization setup, model connection, credit top-up, connection, scheduled task, installed catalog Skill, Slack user link, enrolled machine and organization join, in the same transaction as the product change. Nothing is captured until a host registers a `lifecycle_fact` consumer, and a capture failure never fails the product change.

  Every fact is a fixed type with an optional value from a fixed per-type list (`PRODUCT_LIFECYCLE_FACT_ATTRIBUTES`), a subject kind, the opaque `user:`/`api_key:` subject id when there is one, and the organization and workspace UUIDs when the product change has them. Sign-up, verification and sign-in facts carry no organization. `claimHostExportBatch` accepts `kind: "lifecycle_fact"` and returns a `HostLifecycleFactExportBatch`; `createHostExportPump` accepts an optional `lifecycleSink`.

- f986809: Scheduled tasks can post to one Slack channel as the OpenGeni workspace bot. A person chooses the channel in the schedule editor ("Post to Slack" under Advanced), stored as `agentConfig.slackBotChannelId` next to `slackBotConnectionId`. Choosing or changing it needs a signed-in person with `connections:write`, and the bot must be a member of an active channel that is not shared with another organization. Agents, services and API keys cannot set or change it. `listScheduledTaskSlackChannels` in the SDK lists the eligible channels.

  Runs of such a task get two tools, `slack_bot_prepare_message` and `slack_bot_send_prepared_message`, which take no channel. Prepare saves the exact text; send posts it to the task's channel with the saved server-owned id as the Slack post operation id, so a retried send never posts twice. Both re-read the task at every call, so clearing or changing the channel takes effect immediately and never redirects an already prepared message. Rolling migration 0530 adds the private prepared-message table and its two capabilities.

### Patch Changes

- 378327b: Emit one `agent.message.completed` per assistant message with its `phase` and, when the provider sent one, its `messageId`. Runtime normalization read a text field that Agents SDK message items do not have, so no per-message completion or phase ever reached events. Deltas now carry the phase a Responses provider declares, also through compact delta coalescing. An undeclared message gets the SDK's own rule: `commentary` when the same response asks for client tool work (including a client tool search) or ends with a later message, `final_answer` for the message the SDK returns. A Responses message completes as soon as it finishes, before the next message streams, instead of after the whole response. The worker skips the phase-less settlement copy once the stream completed the final text.

  Commentary is activity: it no longer marks a session unread (rolling migration 0527 indexes the new attention predicate), wakes `session_wait` change mode, becomes a Slack post, or enters the SDK chat reply. A turn that settles with only commentary still replies with its latest note. When a human or API message's turn ends waiting for input (`wait_for_input`), settlement records its latest assistant message on `turn.completed` as `reply` (the output stays empty; a child an agent spawned and a scheduled, automation or maintenance session's first turn record none), so a status answer given before waiting again marks the session unread and becomes a Slack post with the requester mention while delivery stays open for the result; stored history keeps the provider's phase. The SDK chat fold completes each segment by `messageId`, so a note completed after its answer streamed never repeats the answer. The MCP conversation view labels commentary, `latest: "terminal"` skips it, and the React timeline knows a streaming note is commentary from its first delta. `phase` stays optional.

  Older SDK clients see the new completions too: their live reply now separates a note from the answer that follows it in the same response with a blank line (it was run together before), and `history()` lists each completed note as its own assistant message. Roll the API before the workers: an older API process next to a newer worker can briefly post notes to Slack, wake `session_wait` change mode on them, and mark sessions unread for them.

- a5e93ba: Background commands that finish quickly but print a lot of output are now recognized as finished on the next background check instead of staying "running" for hours. Their sandbox can then save its workspace and go idle normally, instead of being held until the provider's 24-hour limit ends it. A command's saved output keeps its first 16 MiB and its final part, with a note where output was skipped.
- 056997b: Make `skill_checkout` fast. The worker now writes a Skill's files through one Channel-A `fsWriteFiles` batch, normally a single sandbox command with one workspace mutation admission and one `fs.changed` event, instead of about five sandbox commands per file. On a real Docker sandbox an 11-file, 31 KB Skill went from 61 sandbox commands, 35 mutation admissions, and 13 events (about 4 s) to 1 command, 1 admission, and 1 event (about 0.1 to 0.2 s). Checkout never overwrites: files already holding the same bytes are kept and reported `unchanged`, and any different existing entry fails before anything is written, so repeating a checkout into the same directory is safe. New optional `paths` copies exactly those files, for example one script to run. Only a complete checkout that created its directory returns the `skill_publish` base; other results say `publishable: false`. The default `skill_read` also returns a bounded `scripts` index (path and first usage line) so commands are visible without a checkout. The worker records `opengeni_skill_checkouts_total`, `opengeni_skill_checkout_duration_seconds{phase}`, and `opengeni_skill_checkout_files_total`. `@opengeni/runtime` exports `SandboxChannelAService.fsWriteFiles`, `FsWriteFilesRequest`, `FsWriteFilesResponse`, and `skillScriptIndex`.
- 37c478b: Allow goal continuations to suspend for work already in flight without a mandatory preliminary status check. Preserve tool-availability gating, event-driven resumption, and safety deadlines.
- 6f28afd: A definitively lost managed Modal sandbox no longer dead-ends its sessions. Shared sandbox groups (a parent with its children) now get the automatic checkpoint fallback, and every member receives the durable filesystem-discontinuity warning. When no checkpoint can be restored automatically (no archive, an unverified or legacy archive, an invalid artifact, or a definitive, non-retryable content-integrity failure of the selected checkpoint), the whole quiescent group continues on a new empty workspace after a separate audited decision that warns every member the previous files are not available. Loss must be proven by a loss transition (a failed replacement box never counts), the empty workspace waits until the lost box is past its hard provider lifetime, other restore failures (including a missing archive object, now `archive_object_missing`, or unconfigured archive storage, now `archive_storage_unavailable`) retry the checkpoint with backoff and then wait for an operator, and a complete archive is never bypassed. Ambiguous provider states and live writers in any member still block, unknown command outcomes are never replayed, and the lost archive evidence is kept. Sessions stuck before this release recover on their next turn or Retry. The recovery projection adds `automaticLane` (`checkpoint` or `fresh_workspace`) and, for a timed wait, `availableAt` (when a Retry or a new message can decide again), and the failed-session banner says what Retry will do and when. Rolling migration 0548 requires warning protocol v3 to claim a session with an empty-workspace receipt.
- 32598eb: Expose content-free MCP phase timings and host-owned outbound trace correlation across gateway, credential, transport and persistence boundaries. Preserve W3C sampling flags, credential header semantics, exact execution authority and existing retry behavior.
- a6854a7: Allow completed turn owners to reach bounded Modal deadline capture without an interruption-only quiescence receipt. When the provider is definitively gone, select only a verified singleton CURRENT checkpoint for automatic continuity, persist a cache-stable filesystem warning before the agent runs, and fence old workers from affected sessions. Keep unknown command outcomes and unavailable or invalid archives fail-closed.
- b591ea1: Support native Claude Messages with separate encrypted Anthropic API-key and Claude subscription setup-token connections, workspace access policies, streaming tools and thinking, prompt caching and usage accounting. Add connection UI and payment-source labels. Migration 0544 expands organization connection kinds and lifecycle validation.

  Pin the Claude subscription client identity headers, persist account/device metadata with encrypted credentials, and add request-scoped attribution. Existing token-only connections require replacement with identity metadata. The captured billing checksum remains unverified and is not replayed.

  Preserve Claude session identity across worker turns and recovery while keeping prompt lineage scoped to each run.

  Admit organization Claude models through session creation and lock their correct connection kind. Preserve Claude provider labels in the client catalog. Project initial system/developer instructions into Anthropic’s top-level system field so full agent sessions with skill instructions execute successfully.

  Polish Claude setup with local settings import, full-page token renewal, named model choices, provider marks, accurate subscription payment labels, and workspace discovery of organization-owned connections.

  Support workspace-owned Claude credentials, model generations, access controls and setup/account screens alongside organization connections. Migration 0545 expands workspace custom-model provider kinds. Gate Claude subscriptions behind OPENGENI_CLAUDE_SUBSCRIPTION_ENABLED (default off), leaving Anthropic API keys and other providers unchanged.

- 5ab0b13: Remove the unconditional five-second grace period from normal session idle completion and child-result handoff. Keep the final durable work recheck, transactional idle settlement and parent-result deduplication, and close-race signal guard. Fence runnable machine input accepted before idle settlement as well as queued turns, preventing a stale parent result when input wins that race. Late follow-ups may start another workflow run of the same session through the durable wake path. A Temporal patch preserves legacy timer histories; held input waits, goal backoff, cancellation, quiescence, and capacity timers are unchanged.
- 126a395: Make agent effort proportional to the request. The operational contract now asks for a direct answer with minimal tool use on simple asks, reuse of the earlier approach on repeat asks, one-sentence progress updates without a forced opening update, answer-first final responses, answers from web or published sources that are short but not partial (the best-supported finding, figures in the user's terms, and a source link beside each study or figure), and reading each Skill once without announcing it. A question asked mid-run gets an answer instead of restarting work; while work is still in flight the agent answers in one or two sentences in the user's terms, naming a blocker only when the user must act on it, and registers the wait again with the earlier reason and remaining time, even with an active goal, so its result still resumes the agent without pushing back a timed recheck, and a question alone no longer resumes a paused goal. Answers stay in chat by default; a document Artifact is created only when the user asks for one or the deliverable is large or meant to be kept or shared, and a session no longer creates a goal only to declare a document. The default persona is a general assistant; it works on a branch with a pull request only when the repository has a remote and git provider credentials, and otherwise leaves changes in the working tree without branch or pull request talk unless the user asks, saying only that the changes are not pushed when the repository has a remote, and the Sites and visualize Skill descriptors apply when the user asks or clearly benefits.
- aa29eae: Rate-limited turns now back off with an escalating floor (10 s, 20 s, 40 s, 60 s, 120 s), and a longer provider `Retry-After` still wins. Previously a one-second `Retry-After` on a per-minute token limit used up all five automatic recoveries within seconds and failed the turn.
- 7a08660: Make a finished child's result carry its answer. An idle `child_terminal_result` now includes optional `payload.finalAnswer`: the child's newest result-bearing answer, frozen by the idle settlement, bounded to 8 KiB UTF-8 with a head/tail truncation marker and a `session_events` pointer to the full text (`childTerminalResultFinalAnswer`, `CHILD_TERMINAL_RESULT_FINAL_ANSWER_MAX_BYTES`). No answer is copied when the child's newest turn failed, was cancelled or superseded, or stopped at a segment limit. A turn claimed only to continue the child's goal (for example one that confirms and completes the goal after the answer) no longer replaces the answer: the answer is reported with that turn's output after it as `finalAnswer.goalContinuations`, whole when the parts fit the bound (`childTerminalResultFinalAnswerWithGoalContinuations`). Parts that do not fit are reported as the newest part, marked truncated, with `omittedSequences` and a `nextAction` that reads every part, so a child working across goal continuations still reports its final report. The walk stops at a non-answer outcome and at the child's newest goal activation, and a window holding only continuations reports the newest answer alone. The worker's enrichment upsert now keeps the committed answer and evidence instead of replacing them, and an untruncated answer serves as the parent claim's consumption evidence. When a parent's exact live attempt reads a direct child's complete answer through `session_wait` or `session_events` in its own model call (the worker now marks first-party calls with `_meta.opengeniCaller`, `FIRST_PARTY_MCP_CALLER_META_KEY`; Codemode calls do not count), the answer is recorded on the reading turn (`metadata.consumedChildAnswers`, `recordConsumedChildAnswers`) and `session_wait` stops counting that child's result as own pending input (`listOutstandingSessionSystemUpdatesForAttempt`). The attempt's successful completion settlement supersedes each still-pending idle result whose every part it received (`consumed_by_parent_read`), and a result the child commits after that completion is inserted already consumed, without a wake. A read by an attempt that fails or is interrupted suppresses nothing. The operational contract and the `session_create`, `session_wait`, `session_get`, `session_send_message`, and `wait_for_input` descriptions now price a child, prefer a direct answer or reusing an existing child, and steer multi-minute waits to `wait_for_input` instead of alternating `session_wait` and `session_get`. No tool is capped or removed.
- 3f9c757: A scheduled occurrence the scheduler refuses before running it is now a visible
  run instead of a thrown, retried activity or a silently dropped occurrence.
  `ScheduledTaskRun.admissionRefusal` (`{ version, reason, retryable }`, with
  `error` equal to `reason`) covers unprovable authority, an unavailable
  Connected Machine target, a missing Variable Set, a Sandbox Environment without
  an active version (terminal, status `failed`), and an inactive machine
  enrollment, insufficient credits or monthly limits (transient, status
  `skipped`; later occurrences run normally). Redelivery never adds a second run.
- 3f9c757: Scheduled tasks created by an organization or workspace API key (or the
  configured key) are now ownerless service schedules and run. Previously the
  key subject became the schedule's immutable owner, and every occurrence failed
  invisibly in the scheduler. An occurrence refused because its frozen authority
  cannot be proven is now recorded as a failed run with error
  `scheduled_authority_unavailable` instead of being retried to exhaustion with
  no run.
- 3f9c757: A scheduled run whose turn waits for a tool approval or a structured question
  is now visible: `ScheduledTaskRun.awaitingHuman` (`{ since, expiresAt }`) on run
  listings and `awaitingHuman` on the scheduled-task attention list, instead of the
  run looking merely "dispatched". The new optional
  `agentConfig.approvalTimeoutSeconds` (60 s to 30 days; default none) lets the
  scheduler reject the pending approval (or skip the question) as a labelled
  system decision once nobody answered in time, driven by a durable workflow
  timer.
- 30414a0: Add the first-party `session_set_model` MCP tool for changing an existing session's future model and reasoning defaults without waking it or rewriting accepted work. Preserve ordinary target authorization and exact-attempt fencing, provide stable idempotent receipts across reconnects, and report canonical model, reasoning and latency settings in full session readback. Share effective defaults across prompt admission, goal continuation, compaction and scheduled snapshots so older queued or resumed turns cannot undo an explicit choice. Deploy API and workers from a matched source cohort before using the new operation.
- 740bebd: A repeated default `skill_read` of the same Skill no longer returns the full `SKILL.md` again while that exact text is still in the session's active model history. The model receives a short `alreadyInContext` receipt with the current revision identity instead. Reads that compaction removed from history count as absent, so the next read returns full text. A stored read counts only if the current model receives it untruncated under its own tool-output bound, and a failed history lookup returns full text. Explicit `paths` (including `["SKILL.md"]`), `listFiles`, and Codemode callers always receive content. The tool schema, instructions, and Skill index are unchanged, so the cached prompt prefix is unaffected. `@opengeni/db` exports `getActiveSessionFunctionToolResults` for the active, call-paired results of one function tool.
- 514f8ea: Count Skill reads and record a content-free Skill-use fact on each model `skill_read` event. The worker increments `opengeni_skill_reads_total{source, skill, kind, caller}`, where `skill` is a built-in id or `custom`, so tenant Skill ids, names, and requested identifiers never become labels. A successful model read also carries `_meta["opengeni/skillUse"]` (resolved id and source, ledger revision or whole-artifact digest, result kind, returned bytes, whether the Skill was in this turn's model-visible index, and whether `skill_search` returned it earlier in the attempt). MCP `_meta` never reaches the model, so the model-visible result and model history stay byte-identical; only the `agent.toolCall.output` event projection keeps the fact. Codemode results never carry it, and it is dropped rather than let a result cross the 1 MiB model-visible cap. `@opengeni/contracts` exports `SkillUse`, `SkillUseSource`, `SkillReadKind`, `SKILL_USE_META_KEY`, and `skillUseFromToolOutput` (the writer schema is closed; the reader drops fields a newer writer adds instead of the whole fact); `@opengeni/runtime` exports `skillCatalogEntryIds` and `modelToolResultFits`.
- b28d5fa: Reading a session's stored bundled Skill selection now drops ids this build does not know instead of failing the whole session read. Dropping only narrows the stored selection; API input still rejects unknown ids, and keyed create replay still compares the exact stored selection. The bundled `document-parsing` guide now ships the upstream AnyDoc MIT license and a `SOURCES.md` attribution, the runtime package notices cover both AnyDoc-derived guidance copies, and the `skill_install` description no longer claims that `skill_search` returns library ids.
- bcd9988: Give the model the current time without a tool call, and ask supported models for shorter answers. Each claimed user message now carries a separate `[Message sent <weekday> <date> <HH:MM> UTC]` part taken from the turn's durable acceptance time, and each delivered machine-input batch states its `deliveredAt` and every member's `createdAt` (scheduled occurrences add `Delivered:` and `Created:` lines). The times are persisted with the history row, never computed at inference time, and never enter `Agent.instructions`. Agent turns on the Codex subscription, direct OpenAI Responses and Azure OpenAI Responses routes send `text.verbosity: "low"` for GPT-5-family and later models; the new optional `textVerbosity` agent option is omitted everywhere else, so Gateway, OpenRouter, SuperGrok, chat and other compatible routes are unchanged. `reasoning.summary` is unchanged. Realtime voice-call history now keeps a user message's separate parts on separate lines.
- d1f4724: Every accepted turn now records the product surface its request entered through: `web`, `slack`, `api_key`, `embedded`, `scheduled`, `agent`, `voice`, `site`, `automation`, `mcp`, or `system`. Slack, realtime voice, automations and maintenance name their surface; other requests derive it once from the verified access path (a managed or local browser session is `web`, an API or configured key is `api_key`, signed delegation or an external actor is `embedded`, workspace MCP OAuth is `mcp`, an agent attempt is `agent`, and a validated Site origin is `site`, including follow-up Send and Steer from the Site bridge). A scheduled occurrence records `scheduled` and another agent's message records `agent`, so scheduled runs no longer look like generic system work; other machine turns inherit the session's latest surface. `origin` is unchanged. Embedding hosts that call core directly can pass `surface` to `createSessionForRequest` and `acceptSessionUserMessage`.

  The durable host export carries `surface` and `modelProvider` (the provider family from the turn's execution policy, with operator-configured providers reported as `registry`) on session events and usage facts, and `toolFamily` on `agent.toolCall.created` (a first-party tool name, `integration:<reviewed domain>`, or `custom`). The worker stamps `toolFamily` on the tool-call event payload. All values come from fixed lists and carry no content. Rolling migration 0533 adds the immutable, checked `session_turns.surface` column, the three export columns, and the `host_export_claim_analytics_sidecars` companion, which inherits the claim function's exporter grants. Published export function signatures are unchanged.

- efa453c: `skill_read` and `skill_checkout` now answer an identifier that resolves to no Skill with the available Skills (id and name only, bounded to 25 entries and 4 KiB, entries resembling the requested identifier first, the rest via `skill_search`) instead of only "Skill is not available in this session", so the model can retry with a valid id.
- Updated dependencies [3dc46a8]
- Updated dependencies [01f50bf]
- Updated dependencies [3f9c757]
- Updated dependencies [304ddc5]
- Updated dependencies [3f9c757]
- Updated dependencies [378327b]
- Updated dependencies [872391f]
- Updated dependencies [a6644b6]
- Updated dependencies [aad6598]
- Updated dependencies [87f5393]
- Updated dependencies [6146167]
- Updated dependencies [8d2bcdf]
- Updated dependencies [8019cac]
- Updated dependencies [e14db2a]
- Updated dependencies [e917ce3]
- Updated dependencies [a5e93ba]
- Updated dependencies [cb25b14]
- Updated dependencies [a6644b6]
- Updated dependencies [a6644b6]
- Updated dependencies [d480872]
- Updated dependencies [3f9c757]
- Updated dependencies [056997b]
- Updated dependencies [c4d0d1a]
- Updated dependencies [3b58ff8]
- Updated dependencies [a6644b6]
- Updated dependencies [a6644b6]
- Updated dependencies [9732749]
- Updated dependencies [6f28afd]
- Updated dependencies [32598eb]
- Updated dependencies [a6854a7]
- Updated dependencies [b591ea1]
- Updated dependencies [5ab0b13]
- Updated dependencies [a6644b6]
- Updated dependencies [a1b6b8e]
- Updated dependencies [a82657f]
- Updated dependencies [3f9c757]
- Updated dependencies [cabfc5e]
- Updated dependencies [f68b176]
- Updated dependencies [3f9c757]
- Updated dependencies [8669490]
- Updated dependencies [126a395]
- Updated dependencies [359382e]
- Updated dependencies [2088678]
- Updated dependencies [8d19289]
- Updated dependencies [7a08660]
- Updated dependencies [57f030c]
- Updated dependencies [3f9c757]
- Updated dependencies [3f9c757]
- Updated dependencies [3f9c757]
- Updated dependencies [f986809]
- Updated dependencies [1ea4c69]
- Updated dependencies [11151c6]
- Updated dependencies [12bc3de]
- Updated dependencies [1ffeb7c]
- Updated dependencies [30414a0]
- Updated dependencies [a6644b6]
- Updated dependencies [740bebd]
- Updated dependencies [514f8ea]
- Updated dependencies [8a9d19e]
- Updated dependencies [b28d5fa]
- Updated dependencies [b37af05]
- Updated dependencies [e193b13]
- Updated dependencies [14990d0]
- Updated dependencies [95c700a]
- Updated dependencies [22e8ebf]
- Updated dependencies [b99fd06]
- Updated dependencies [bcd9988]
- Updated dependencies [b5a77df]
- Updated dependencies [d1f4724]
- Updated dependencies [6f4be14]
- Updated dependencies [c823664]
  - @opengeni/runtime@4.3.0
  - @opengeni/contracts@5.4.0
  - @opengeni/sdk@7.4.0
  - @opengeni/events@0.4.35
  - @opengeni/db@6.2.0
  - @opengeni/config@3.1.1
  - @opengeni/jev@0.2.0
  - @opengeni/codex@0.2.29
  - @opengeni/core@5.0.0
  - @opengeni/storage@0.2.136
  - @opengeni/observability@0.8.35
  - @opengeni/tool-gateway@0.1.16
  - @opengeni/github@0.8.0
  - @opengeni/codemode@0.6.5
  - @opengeni/documents@0.8.37

## 2.1.1

### Patch Changes

- 2563950: Add a database runtime kill switch for the one-time verified signup trial credit (rolling migration 0521). A grant now needs both `OPENGENI_VERIFIED_SIGNUP_TRIAL_CREDITS_ENABLED` and the newest row of the append-only `opengeni_private.verified_signup_trial_switch_revisions` table, which starts enabled. Operators flip it with the owner-only audited `set_verified_signup_trial_credits_enabled(enabled, operator, reason)` function. The change applies to the next setup transaction on every API replica, with no deploy or restart. Runtime roles can only read the switch. `readVerifiedSignupTrialSwitch` exposes the switch state, and the control worker publishes it as `opengeni_verified_signup_trial_credits_runtime_enabled`, next to `opengeni_verified_signup_trial_credits_deployment_enabled` for the master opt-in.
- Updated dependencies [74e0dfb]
- Updated dependencies [1fa1216]
- Updated dependencies [1842911]
- Updated dependencies [d83d5d0]
- Updated dependencies [9d0c1bb]
- Updated dependencies [585f2c1]
- Updated dependencies [ec707de]
- Updated dependencies [a63a029]
- Updated dependencies [b9482ea]
- Updated dependencies [4124c7c]
- Updated dependencies [82fa577]
- Updated dependencies [3aab8f9]
- Updated dependencies [2563950]
  - @opengeni/config@3.1.0
  - @opengeni/runtime@4.2.0
  - @opengeni/contracts@5.3.0
  - @opengeni/sdk@7.3.0
  - @opengeni/db@6.1.1
  - @opengeni/observability@0.8.34
  - @opengeni/core@4.0.5
  - @opengeni/documents@0.8.36
  - @opengeni/github@0.7.18
  - @opengeni/storage@0.2.135
  - @opengeni/codemode@0.6.4
  - @opengeni/codex@0.2.28
  - @opengeni/events@0.4.34
  - @opengeni/tool-gateway@0.1.15

## 2.1.0

### Minor Changes

- 1a427e0: Add the optional Jev-backed `code_search` agent tool. It finds where something is implemented, configured or decided in the workspace in one call and returns verbatim, line-numbered passages with a coverage status. It is controlled by `OPENGENI_CODE_SEARCH_MODE` (`off` by default, `opt_in`, `default_on`, or `experiment` for a fixed per-session half), the `OPENGENI_JEV_*` settings, and a per-workspace `codeSearchEnabled` setting (`null` follows the deployment). Each session freezes its decision when it is created (`sessions.code_search_enabled`, rolling migration 0520, exposed as `codeSearchEnabled` on the session), and children keep their parent's, so later setting changes never add the tool to a running session's cached prompt; only the deployment switch-off and a workspace Off, and undoing them, reach running sessions. Each call records Jev usage per workspace. The Jev key stays on the server (API and worker processes) and never reaches a sandbox or Connected Machine, which only run allowlisted read-only ripgrep and file reads. Windows Connected Machines do not get the tool. `tool_search` now lists every tool the query names exactly before BM25 results.

### Patch Changes

- f3d178b: A model tool call to `knowledge_search` (first-party and Docs MCP) or `knowledge_prepare_save` now receives a compact copy of the result: the same JSON without timestamps, rank score, revision lineage, session and review-batch IDs, default-valued flags, a collection descriptor's `revisionId`, or a `revision.preview` that is empty or already begins a content excerpt starting at offset 0. Every entry and collection ID, `version`, `revision.id`, scope, publication status, title, kind, group and parent ID, description, excerpt, index status and cursor is kept, and a preview with unique text is kept in full. Codemode scripts and every other programmatic caller still receive the exact result. The projection runs at the existing per-caller seam (`projectAttemptToolResultForCaller`, which gains an optional tool identity), after the MCP transport has bounded the exact result; a result still over 1 MiB for the model spills its exact bytes. It affects only new tool outputs and passes any result that does not strictly match the contract through unchanged. On fixtures sized to staging medians a search result shrinks by 44% and a save preparation by 35%.
- 9cdeef1: Git credential provisioning scripts (the repository clone setup and both token refresh commands) now refuse to run unless the sandbox lifecycle hook marks the command as targeting a sandbox. Executed directly on a developer or host machine they exit with status 78 before touching `$HOME/.opengeni` or the global Git configuration, instead of replacing that user's credential helpers. The runtime's clone and renewal hooks add the marker, so sandbox behavior is unchanged.
- cbb7aa4: Let a normally completed, closed turn owner reach bounded Modal deadline and repeated-provider-error capture without an interruption-only quiescence receipt. Failed or interrupted owners still require physical quiescence proof; checkpoint publication and other-writer fences are unchanged.
- 48a8774: Generate automatic session titles on chat-completions providers, such as OpenRouter connections, through one direct request outside the agent runner instead of a runner-only traced call that always failed. Routes without a resolved provider client now take the same direct path. The title request uses the model's lowest runnable reasoning effort and a larger output budget, a response stopped by the output limit keeps only whole words, and inline `<think>` reasoning before the answer is dropped. Automatic titles no longer keep a dangling closing quote or markdown mark from a wrapped title such as `"Pod Crash Debugging"` or `**Pod Crash Debugging**`. The managed OpenRouter free route (`isManagedOpenRouterFreeRoute`: the deployment-funded OpenRouter provider serving a `:free` variant) sends no title request, because it would spend the deployment key's shared per-minute and per-day request limits that users' turns need; those sessions keep the prompt preview until a turn on another route titles them.
- fa12bd4: Keep detached NATS subscription loops from rejecting the process: a poison message or throwing consumer is dropped and logged, and a subscription error such as a permissions violation ends only that subscription instead of reaching the API's fatal unhandled-rejection boundary. A session or workspace-control SSE stream whose live subscription ends fails retryably so the client replays from Postgres, and the auth-callout, Codemode request, and agent-event responders resubscribe with bounded backoff; every unexpected end is counted in `opengeni_nats_subscription_terminations_total` and alerts. Long-lived NATS connections keep reconnecting through repeated auth errors. A freshly created sandbox that misses its command-readiness budget is terminated and replaced at most once per turn attempt after a jittered pause, with outcomes in `opengeni_sandbox_readiness_replacements_total`, and Codex/xAI capacity-wait wakes are spread by a bounded replay-safe jitter so a capacity reset no longer resumes every waiting turn at once.
- 36e1764: An exhausted model-provider quota no longer retries. A daily or monthly allowance (for example OpenRouter's `free-models-per-day` cap or a requests/tokens-per-day limit), a used-up quota (`insufficient_quota`), an account out of credits (HTTP 402), or a 429 whose provider retry hint exceeds 15 minutes now fails the turn at once with the new `provider_quota_exhausted` code, `retryable: false`, a `quotaScope`, plain-language copy, and the provider's text as `detail`, instead of five paced same-turn recoveries. Ordinary per-minute rate limits, and quota wording whose provider retry hint is a minute or less, remain `provider_rate_limited` and retryable. `@opengeni/runtime` exports the classifier (`classifyProviderQuotaError`), and model clients that let the OpenAI SDK retry classify the exact SDK error for a 429 and mark an exhausted one `x-should-retry: false`, so the SDK does not replay it either and both decisions always agree. Google's generic `RESOURCE_EXHAUSTED` status and snake_case per-minute metric ids (Vertex `requests_per_minute_per_project`) stay retryable. A quota-refused compaction request records the same `quotaScope` marker, and failed session detail projects it. Codex and SuperGrok subscription transports keep their credential-rotation and capacity-wait semantics.
- Updated dependencies [f3d178b]
- Updated dependencies [084616e]
- Updated dependencies [9cdeef1]
- Updated dependencies [b6d65a1]
- Updated dependencies [1a427e0]
- Updated dependencies [d582db0]
- Updated dependencies [cbb7aa4]
- Updated dependencies [9cd1d23]
- Updated dependencies [6fd328b]
- Updated dependencies [9b9c6df]
- Updated dependencies [6eb431b]
- Updated dependencies [f11a3e3]
- Updated dependencies [48a8774]
- Updated dependencies [a307c83]
- Updated dependencies [51aa35e]
- Updated dependencies [e422b62]
- Updated dependencies [fa12bd4]
- Updated dependencies [36e1764]
- Updated dependencies [f2ee81e]
- Updated dependencies [f48191e]
- Updated dependencies [c1756ef]
- Updated dependencies [bd365b7]
  - @opengeni/runtime@4.1.0
  - @opengeni/contracts@5.2.0
  - @opengeni/sdk@7.2.0
  - @opengeni/config@3.0.0
  - @opengeni/db@6.1.0
  - @opengeni/github@0.7.17
  - @opengeni/core@4.0.4
  - @opengeni/storage@0.2.134
  - @opengeni/events@0.4.33
  - @opengeni/observability@0.8.33
  - @opengeni/codemode@0.6.3
  - @opengeni/codex@0.2.27
  - @opengeni/documents@0.8.35
  - @opengeni/tool-gateway@0.1.14

## 2.0.3

### Patch Changes

- Updated dependencies [6de2d5d]
- Updated dependencies [f4192b2]
  - @opengeni/runtime@4.0.3
  - @opengeni/db@6.0.3
  - @opengeni/core@4.0.3
  - @opengeni/documents@0.8.34
  - @opengeni/events@0.4.32

## 2.0.2

### Patch Changes

- 31cf6ac: Preserve accepted Codex Astra turns across the implicit prompt-caching metadata
  rollout. Recover typed model-definition setup mismatches with bounded same-turn
  retries and truthful failure diagnostics, without changing accepted model authority
  or replaying completed external work.
- Updated dependencies [31cf6ac]
- Updated dependencies [3d33f17]
- Updated dependencies [c41aecd]
- Updated dependencies [23f4717]
- Updated dependencies [8ae84ec]
- Updated dependencies [d0b5efd]
- Updated dependencies [c41aecd]
- Updated dependencies [e65a4ac]
- Updated dependencies [7217a79]
- Updated dependencies [22b2dd5]
  - @opengeni/config@2.1.1
  - @opengeni/sdk@7.1.1
  - @opengeni/contracts@5.1.1
  - @opengeni/core@4.0.2
  - @opengeni/codex@0.2.26
  - @opengeni/runtime@4.0.2
  - @opengeni/db@6.0.2
  - @opengeni/documents@0.8.33
  - @opengeni/github@0.7.16
  - @opengeni/storage@0.2.133
  - @opengeni/codemode@0.6.2
  - @opengeni/events@0.4.31
  - @opengeni/observability@0.8.32
  - @opengeni/tool-gateway@0.1.13

## 2.0.1

### Patch Changes

- 701ea95: Preserve the original shell command when adopting background processes, so running command rows and completion notices show the command instead of execCommand. Keep long command rows ellipsized and expose their saved preview on hover and expansion.
- a11d810: Allow Codex catalog entries to retire from new selection while retaining exact already-accepted execution under unchanged live authorization checks.
- Updated dependencies [701ea95]
- Updated dependencies [e9c4379]
- Updated dependencies [a642885]
- Updated dependencies [793a6c9]
- Updated dependencies [d92af11]
- Updated dependencies [f60ca2b]
- Updated dependencies [56ddcfb]
- Updated dependencies [a11d810]
- Updated dependencies [86c710a]
- Updated dependencies [38b9857]
- Updated dependencies [ab3adb3]
- Updated dependencies [2f8bc58]
- Updated dependencies [a11d810]
- Updated dependencies [90e089a]
- Updated dependencies [a184108]
- Updated dependencies [b1ad0c6]
- Updated dependencies [a463199]
- Updated dependencies [5fbb333]
  - @opengeni/runtime@4.0.1
  - @opengeni/codex@0.2.25
  - @opengeni/config@2.1.0
  - @opengeni/db@6.0.1
  - @opengeni/contracts@5.1.0
  - @opengeni/sdk@7.1.0
  - @opengeni/core@4.0.1
  - @opengeni/documents@0.8.32
  - @opengeni/github@0.7.15
  - @opengeni/storage@0.2.132
  - @opengeni/events@0.4.30
  - @opengeni/codemode@0.6.1
  - @opengeni/observability@0.8.31
  - @opengeni/tool-gateway@0.1.12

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

### Minor Changes

- 6d0a4de: Include opengeni-client in the default Skill catalog in local, self-hosted and
  managed deployments. The repository guide is the sole authored source; generated
  runtime assets include every reference and require no Pack, installation, network
  fetch or sandbox to read. Explicit bundledSkillIds selections still narrow it.

  Improve adaptive resource discovery, UI selection, runtime behavior, tool data
  semantics, and outcome-based verification without prescribing a fixed product
  architecture or answer format.

- c64a94f: Support simultaneous authorized personal and workspace MCP account attachments with immutable account-qualified routing, sender isolation, and scheduled execution binding. Move attachment controls inside Connectors with readable ownership labels; keep account setup on the Capabilities page.

### Patch Changes

- a6d3e4a: Route persistent behavior to scoped workspace instructions or applicable Skills
  instead of retrieval-only Knowledge. Make the routing and safe instruction-edit
  guidance unconditional, reinforce it in save tools and Skill guidance, and retain
  the existing scope and Agent learning controls.
- 348e54d: Use Sandbox Environment terminology in user-facing controls, errors, tool descriptions, and runtime guidance. Existing rig routes, tool names, IDs, permissions, and stored definitions remain unchanged.
- c6f98cc: Preserve bounded provider error classifications and opaque lease correlation for drain capture failures, without exposing provider messages or allowing logging failures to interrupt recovery cleanup.
- fabf288: Make an active worker execution searchable through its completed claim span without exporting raw identifiers or adding metric cardinality.
- c702159: Stop retrying permanent runtime database posture and configuration failures as
  connection errors. Validate local startup prerequisites, prevent overlapping
  launchers from rotating live database credentials, and check database posture
  before building the development sandbox.
- 9a7931c: Observe the fixed Modal materialization visibility probe through its own
  cancelable provider cursor instead of borrowing the parent mutation's retained
  command handle. Preserve actual failures and unconfirmed deadline evidence
  without retrying materialization or agent work.
- 8d918ed: Prepare operator compaction from canonical history without requiring a user message or internal update batch.
- 9d5bb1c: Persist the periodic workspace capture attempt clock so failed snapshots respect the configured interval instead of blocking commands again on the next heartbeat. Forced recovery captures still bypass periodic cadence without bypassing ownership or active-capture fences.
- 9d9b94b: Keep the published dependency closure aligned with the updated plugin removal
  contracts. The SDK exposes named removal outcomes and optional preview-token
  confirmation alongside the existing installation-version check.
- 0a41330: Reuse the fully prepared model request for remote compaction, including sandbox instructions, filtered tools, and model settings. Prepare operator and pre-turn compaction through the same model boundary without sending ordinary inference. Capture compaction requests in model diagnostics.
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
- a19f12f: Continue completed Connected Machine command output replay across partial batches using one integrity checkpoint, instead of repeatedly restarting before the terminal frame. Preserve capture failures, no-progress deferral, exact operation identity, and verified terminal settlement.
- d3672c0: Measure workspace capture gate waits on every routed sandbox operation, including
  mid-turn and API-direct operations, without changing provider-call accounting or
  admission guarantees. Record physical warm capture and publication duration at
  actual settlement, including captures that outlive the initiating caller.
- d84b1a3: Preserve sandbox visibility-check command evidence in durable turn failures and
  expose bounded, explained failure categories on the Runtime Failures dashboard.
- e261718: Preserve bounded provider error classifications in workspace snapshot diagnostics without logging provider messages, request identifiers or payloads.
- 04593f2: Keep compacted attachment catalogs stable across turns by avoiding duplicate current-file references in older history.
- 23d4542: Allow repeatedly unobservable, explicitly stopping managed commands to enter the existing checkpoint-before-termination recovery after owner quiescence and idle grace. Preserve running commands, all other writer fences, failed-checkpoint recovery, and real late exit proof.
- f90d628: Keep supervised commands out of legacy observation-error containment, including
  stale enrollment, checkpoint publication and published-capture teardown retries.
  Fence older control writers at the database boundary before enabling supervision.
- 0ea365c: Route user-facing reports, including secondary audit outputs, to native document
  Artifacts before authoring. Persist explicit report requirements and require
  server-verified current-head inspection evidence at goal completion, preserving
  ordinary chat, internal worker findings, code navigation and explicitly requested
  local-file workflows. Keep unavailable or failed report delivery incomplete
  instead of silently substituting sandbox links.
- d854a61: Keep the worker heartbeat cleanup from releasing a closed turn's holder before its bounded warm capture settles, avoiding premature drain and cold restore.
- b384b43: Record workflow wake transport and durable admission outcomes separately, with bounded blocker metrics and useful public log fields.
- Updated dependencies [b1adc9f]
- Updated dependencies [a6d3e4a]
- Updated dependencies [4ddab4a]
- Updated dependencies [6d0a4de]
- Updated dependencies [59bad3f]
- Updated dependencies [c64a94f]
- Updated dependencies [c387603]
- Updated dependencies [3b73fc0]
- Updated dependencies [1c924ed]
- Updated dependencies [c31a951]
- Updated dependencies [f90d628]
- Updated dependencies [348e54d]
- Updated dependencies [c6f98cc]
- Updated dependencies [aa09567]
- Updated dependencies [d1ab270]
- Updated dependencies [f90d628]
- Updated dependencies [c3f1705]
- Updated dependencies [9de8e51]
- Updated dependencies [0bf014d]
- Updated dependencies [c702159]
- Updated dependencies [a74ea02]
- Updated dependencies [3977932]
- Updated dependencies [f90d628]
- Updated dependencies [9a7931c]
- Updated dependencies [c8bb974]
- Updated dependencies [406a62e]
- Updated dependencies [3fa175e]
- Updated dependencies [332a02d]
- Updated dependencies [132b945]
- Updated dependencies [779b16b]
- Updated dependencies [9d5bb1c]
- Updated dependencies [1cb688d]
- Updated dependencies [9d9b94b]
- Updated dependencies [0a41330]
- Updated dependencies [621201d]
- Updated dependencies [e261b39]
- Updated dependencies [d9190f7]
- Updated dependencies [f90d628]
- Updated dependencies [a6251eb]
- Updated dependencies [ac006ef]
- Updated dependencies [1bfb6a4]
- Updated dependencies [6f82814]
- Updated dependencies [1641006]
- Updated dependencies [f90d628]
- Updated dependencies [d3672c0]
- Updated dependencies [d84b1a3]
- Updated dependencies [c9e2743]
- Updated dependencies [7e2436a]
- Updated dependencies [0bf014d]
- Updated dependencies [6ed7dfb]
- Updated dependencies [b0a5a54]
- Updated dependencies [e261718]
- Updated dependencies [bfc92c2]
- Updated dependencies [1d6e49a]
- Updated dependencies [bd6319b]
- Updated dependencies [23d4542]
- Updated dependencies [f90d628]
- Updated dependencies [c2b66d5]
- Updated dependencies [9d9b94b]
- Updated dependencies [c66ba31]
- Updated dependencies [f7c9169]
- Updated dependencies [0ea365c]
- Updated dependencies [a74ea02]
- Updated dependencies [b384b43]
  - @opengeni/core@4.0.0
  - @opengeni/runtime@4.0.0
  - @opengeni/db@6.0.0
  - @opengeni/contracts@5.0.0
  - @opengeni/sdk@7.0.0
  - @opengeni/codex@0.2.24
  - @opengeni/observability@0.8.30
  - @opengeni/config@2.0.0
  - @opengeni/codemode@0.6.0
  - @opengeni/documents@0.8.31
  - @opengeni/events@0.4.29
  - @opengeni/github@0.7.14
  - @opengeni/storage@0.2.131
  - @opengeni/tool-gateway@0.1.11

## 1.0.1

### Patch Changes

- Updated dependencies [084e56b]
- Updated dependencies [de5569f]
- Updated dependencies [7746251]
- Updated dependencies [37f16c2]
- Updated dependencies [85cafd0]
  - @opengeni/capabilities@0.3.4
  - @opengeni/core@3.0.1
  - @opengeni/db@5.0.1
  - @opengeni/contracts@4.1.0
  - @opengeni/runtime@3.0.1
  - @opengeni/sdk@6.1.0
  - @opengeni/documents@0.8.30
  - @opengeni/events@0.4.28
  - @opengeni/codemode@0.5.9
  - @opengeni/config@1.2.2
  - @opengeni/github@0.7.13
  - @opengeni/observability@0.8.29
  - @opengeni/storage@0.2.130
  - @opengeni/tool-gateway@0.1.10

## 1.0.0

### Major Changes

- efeaa9c: Replace autonomous Memory and reviewed Knowledge authoring with structured Knowledge entries, exact revisions, evidence, groups and nonblocking review. Add centralized Agent learning defaults with chat and scheduled-task overrides, private original-file ownership, canonical source preparation and rebuildable retrieval. Retire legacy Memory/learning mutation APIs and SDK methods; migration 0461 requires a drained maintenance cutover and the matching runtime. See docs/knowledge.md and docs/deployment.md.

### Patch Changes

- Updated dependencies [50ac837]
- Updated dependencies [ad9dc2f]
- Updated dependencies [750060c]
- Updated dependencies [71fd840]
- Updated dependencies [da4a85f]
- Updated dependencies [123cf57]
- Updated dependencies [efeaa9c]
  - @opengeni/contracts@4.0.0
  - @opengeni/config@1.2.1
  - @opengeni/core@3.0.0
  - @opengeni/db@5.0.0
  - @opengeni/sdk@6.0.0
  - @opengeni/runtime@3.0.0
  - @opengeni/codemode@0.5.8
  - @opengeni/codex@0.2.23
  - @opengeni/documents@0.8.29
  - @opengeni/events@0.4.27
  - @opengeni/github@0.7.12
  - @opengeni/observability@0.8.28
  - @opengeni/storage@0.2.129
  - @opengeni/tool-gateway@0.1.9

## 0.29.0

### Minor Changes

- e41027c: Add opt-in MCP operation outcome recovery through a configured read-only provider receipt tool. Persist exact operation identity before dispatch, retain original invocation outcomes separately from late receipts, and revalidate current authority across accepted attempts without replaying mutations. Preserve arbitrary SDK call IDs as correlation rather than replacing UUID operation identity.

  Apply the additive operation-ledger migration and runtime-role provisioning, and upgrade all claim-capable workers to the membership-first lock order before enabling provider mappings. Providers must implement the documented observation contract; unsupported providers and historical operations without captured authority are not automatically recoverable.

### Patch Changes

- 22a9e4d: Bound sandbox acquisition and workspace mutation waits across repeated archive capture attempts. Honor the first observed capture's persisted timeout once, without letting expired or renewed claims replenish the caller's deadline; retain all capture and writer fences.

  Release an exact unpublished drain capture after its provider promise rejects, including after a local timeout, so waiting turns can resume the intact live sandbox. Unresolved captures, published archives, successors, and provider teardown remain fenced.

  Fresh claims allocate a new provider request identity; uninterrupted replacements retain it, preventing stale snapshot replay after an intervening writer re-arms the lease.

- d08dbb6: Support capability-gated transactional large-file edits on Connected Machines,
  with bounded transfers, verified outcomes, and live authorization checks. Keep
  legacy agent writes compatible and report oversized outbound requests accurately
  instead of marking a healthy agent offline. Native agent support is required;
  unsupported filesystem semantics fail closed.
- Updated dependencies [4e2b59d]
- Updated dependencies [4661bbd]
- Updated dependencies [8a60104]
- Updated dependencies [a1bb8db]
- Updated dependencies [4e2b59d]
- Updated dependencies [e41027c]
- Updated dependencies [1598498]
- Updated dependencies [488a69b]
- Updated dependencies [935af4e]
- Updated dependencies [22a9e4d]
- Updated dependencies [d08dbb6]
  - @opengeni/db@4.4.0
  - @opengeni/runtime@2.6.0
  - @opengeni/contracts@3.1.0
  - @opengeni/config@1.2.0
  - @opengeni/tool-gateway@0.1.8
  - @opengeni/codemode@0.5.7
  - @opengeni/core@2.10.0
  - @opengeni/agent-proto@0.6.0
  - @opengeni/documents@0.8.28
  - @opengeni/events@0.4.26
  - @opengeni/github@0.7.11
  - @opengeni/observability@0.8.27
  - @opengeni/storage@0.2.128

## 0.28.4

### Patch Changes

- e1a50ba: Spool Linux host-backed workspace archives through capture, object storage, and cold restore instead of materializing whole JSON/base64 payloads. Isolate each upload at a fresh physical locator and verify stored bytes without assuming conditional-PUT support. Preserve legacy locators, archive format, configured restore limits, and lease capture/publication authority; retain candidates after ambiguous publication outcomes.
- a96c1cc: Track turn-progress gauges per physical attempt and always clear them when the activity finalizes, preventing recoverable replacements from leaving false stuck-turn alerts.
- Updated dependencies [e1a50ba]
  - @opengeni/runtime@2.5.3
  - @opengeni/storage@0.2.127
  - @opengeni/contracts@3.0.2
  - @opengeni/db@4.3.3
  - @opengeni/core@2.9.4
  - @opengeni/documents@0.8.27
  - @opengeni/codemode@0.5.6
  - @opengeni/config@1.1.2
  - @opengeni/events@0.4.25
  - @opengeni/github@0.7.10
  - @opengeni/observability@0.8.26

## 0.28.3

### Patch Changes

- f427a76: Clarify that goal continuations should continue investigating or addressing unfinished work within the agent's current authority instead of repeating an incomplete-status final. The guidance applies whether or not the input-wait tool is available and preserves the existing completion, waiting, and blocked audits.
- b85058e: Keep proactive compaction token reports scoped to the current SDK stream after an in-activity retry. Ignore pre-stream reports and translate fresh report revisions without resetting usage identities or deduplication.
- Updated dependencies [a9cc903]
  - @opengeni/db@4.3.2
  - @opengeni/core@2.9.3
  - @opengeni/documents@0.8.26
  - @opengeni/events@0.4.24

## 0.28.2

### Patch Changes

- Updated dependencies [6a60a58]
  - @opengeni/db@4.3.1
  - @opengeni/runtime@2.5.2
  - @opengeni/contracts@3.0.1
  - @opengeni/core@2.9.2
  - @opengeni/documents@0.8.25
  - @opengeni/events@0.4.23
  - @opengeni/codemode@0.5.5
  - @opengeni/config@1.1.1
  - @opengeni/github@0.7.9
  - @opengeni/observability@0.8.25
  - @opengeni/storage@0.2.126

## 0.28.1

### Patch Changes

- be17b8e: Remove the SDK Skill loader capability and use eager sandbox-free Skill reading
  with a turn-prepared descriptor index. Keep on-demand checkout and repository
  Skill discovery separate, and render Skill tool calls consistently in the timeline.
- Updated dependencies [be17b8e]
  - @opengeni/runtime@2.5.1
  - @opengeni/core@2.9.1

## 0.28.0

### Minor Changes

- cffd21b: Use authenticated canonical users instead of session end-user labels. Session
  creation rejects caller-supplied identity scope; list filters use scopeSubjectId.
  Chat user mode uses asUser and explicit workspace membership, while collaborators
  address the same session ID. Reopen legacy user-namespaced chats by session ID.

  Retire active session Memory in favor of task notes. Historical session Memory
  remains stored and old selectors hydrate as off, never workspace. User Memory
  uses the verified active-turn user. Preserve frozen scheduled agent-reach policy.
  Migration 0457 requires the documented maintenance cutover and matching writers.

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
  - @opengeni/core@2.9.0
  - @opengeni/db@4.3.0
  - @opengeni/config@1.1.0
  - @opengeni/runtime@2.5.0
  - @opengeni/codemode@0.5.4
  - @opengeni/documents@0.8.24
  - @opengeni/events@0.4.22
  - @opengeni/github@0.7.8
  - @opengeni/observability@0.8.24
  - @opengeni/storage@0.2.125

## 0.27.5

### Patch Changes

- Updated dependencies [5b17932]
  - @opengeni/runtime@2.4.5
  - @opengeni/core@2.8.5

## 0.27.4

### Patch Changes

- Updated dependencies [5249b0d]
  - @opengeni/runtime@2.4.4
  - @opengeni/core@2.8.4

## 0.27.3

### Patch Changes

- Updated dependencies [1b0f4f2]
- Updated dependencies [87fbd92]
- Updated dependencies [8a55774]
- Updated dependencies [5835c27]
- Updated dependencies [eb21b93]
  - @opengeni/contracts@2.15.2
  - @opengeni/db@4.2.2
  - @opengeni/events@0.4.21
  - @opengeni/runtime@2.4.3
  - @opengeni/codemode@0.5.3
  - @opengeni/config@1.0.4
  - @opengeni/core@2.8.3
  - @opengeni/documents@0.8.23
  - @opengeni/github@0.7.7
  - @opengeni/observability@0.8.23
  - @opengeni/storage@0.2.124

## 0.27.2

### Patch Changes

- 69924e8: Preserve structured model-history ordering through PostgreSQL replay and pending-tool recovery. Retain authorized uploaded images across turns and compaction input, preserve images in retained messages, and include their projected token cost in compaction retention budgets. Migration requires draining writers.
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
- Updated dependencies [69924e8]
- Updated dependencies [d1cb266]
- Updated dependencies [9233c88]
- Updated dependencies [2fa33e4]
  - @opengeni/contracts@2.15.1
  - @opengeni/db@4.2.1
  - @opengeni/runtime@2.4.2
  - @opengeni/events@0.4.20
  - @opengeni/config@1.0.3
  - @opengeni/core@2.8.2
  - @opengeni/codemode@0.5.2
  - @opengeni/documents@0.8.22
  - @opengeni/github@0.7.6
  - @opengeni/observability@0.8.22
  - @opengeni/storage@0.2.123

## 0.27.1

### Patch Changes

- 392c575: Retain Modal command handles, provider execution identities, output, and exact exit status across provider-client reconstruction. Persist stream pages before acknowledging their cursors, and treat unavailable historical locators as unknown rather than proof of process loss. Execution status is provider-owned and never read from sandbox-writable files.
- f3bd0d0: Preserve unknown Modal command observations instead of falsely settling local SDK handle loss as physical process loss. Retain exact command holders with explicit deferred/quarantine diagnostics while allowing the original owner's terminal proof to settle normally.
- f04243d: Preserve durable wake acknowledgment receipts through API and worker signalers. Report pending admission and unconfirmed legacy signal delivery separately from acknowledged revisions, so transport acceptance cannot be mistaken for agent execution progress. Existing wake retries and admission fences remain authoritative.
- Updated dependencies [231b103]
- Updated dependencies [392c575]
- Updated dependencies [befd389]
- Updated dependencies [9827c25]
- Updated dependencies [f3bd0d0]
- Updated dependencies [c915b0f]
- Updated dependencies [7e73418]
- Updated dependencies [5904fd1]
- Updated dependencies [29551cb]
- Updated dependencies [14dd6fe]
- Updated dependencies [f04243d]
  - @opengeni/db@4.2.0
  - @opengeni/contracts@2.15.0
  - @opengeni/runtime@2.4.1
  - @opengeni/core@2.8.1
  - @opengeni/codemode@0.5.1
  - @opengeni/documents@0.8.21
  - @opengeni/events@0.4.19
  - @opengeni/config@1.0.2
  - @opengeni/github@0.7.5
  - @opengeni/observability@0.8.21
  - @opengeni/storage@0.2.122

## 0.27.0

### Minor Changes

- fa12951: Separate command interaction from session history. Add bounded retained-output command reads and use the same operation for command waits. Terminal reads observe completion and suppress only still-pending completion notifications; running reads, claimed notifications, and historical tool results remain unchanged.

  Make session history conversation-first with complete-message pagination and explicit results, tools, and debug views. Preserve cursor detail selection, provide oversized-message continuation, and keep queued prompts distinct from processed conversation. Update concise model guidance for the new surfaces.

  `command_wait` now uses `waitSeconds`, an output cursor, and the same flat result as `command_read`; clients using the previous command wrapper must update. Apply the additive command-observation migration before starting the new readers.

- 0a81cc8: Add durable workspace pause/resume timers with duration controls, countdowns,
  manual cancellation, and idempotent worker execution. Migration 0420 requires a
  maintenance deployment: drain old writers and deploy matching API/workers.

### Patch Changes

- 22a6704: Correct oversized session-message continuation with bounded source slicing, preserve typed runner terminal failures during command observation, and keep retained command output readable when live refresh encounters a recognized temporary transport failure. Refresh fallback rechecks API authorization and explicitly marks unavailable freshness; it does not mask integrity or authorization errors.
- 8db607e: Make GitHub connector writes capability-first when no explicit workspace action policy matches, while preserving explicit Allow, Ask, and Block decisions.
- d8b0012: Keep parked child waits and active goals from reporting successful completion to their parent. Preserve durable wake deadlines and actual terminal result delivery.
- ac7e07c: Retire background-command tracking after a connected agent instance is replaced, explicitly stopped, or revoked. Preserve historical records without waking old sessions, drain cleanup batches promptly, and scope session stopping counts to the requested trees.
- c04711c: Retain PostgreSQL SQLSTATE and existing database identifier diagnostics for otherwise unclassified turn failures, without changing their error text or retry behavior.
- ba9e5a4: Preserve the exact causal human on child lifecycle follow-up turns so personal session resources remain admissible, isolate child/goal causal claims from complete Agent Steer identities and malformed authority-bearing updates, keep atomic pre-claim database failures—including replay-compatible disposition-only results—retryable instead of terminally discarding pending work, and provide a root-only, failure-epoch-fenced repair whose idempotency receipt binds the exact recovery authority for sessions terminalized by older workers.
- c69ad5f: Preserve externally managed history across opaque compaction checkpoints and verify conversation persistence before continuation. Reject shifted history prefixes and conflicting saved items instead of silently losing completed work.
- 6e167eb: Preserve the supplied admission failure message and classified cause on the durable session failure event when no turn could be claimed.
- 3673900: Preserve receipt wakeups received during quiescence reconciliation so an interrupted session admits its queued replacement. Retain historical workflow behavior behind a Temporal patch marker.
- 732bece: Park sandbox rotation recovery until durable lease progress, and wake the exact waiting turn when provider loss, failed warming, reaping, or teardown release ends its rotation wait.
- b1d3673: Add the `@opengeni/sdk/chat` facade (`OpenGeni`, `Chat`, `createChatHandler`, Vercel AI SDK and OpenAI adapters) and the `@opengeni/react/chat` drop-in component. Sessions gain `agentAccess`, an opaque `endUser` label, and `memoryScope`, enforced in the session-authorization seam so one workspace per customer can hold isolated, per-user, or shared chats. Organization API keys gain `access: "read"` and `GET /v1/organizations/:id/sessions`. Close the tool-widening paths: child tool selection, agent tool-policy updates, scheduled-task sessions, and the Codemode SDK proxy can no longer exceed the creating session.

  Private-memory identities use bounded hashes of exact source/user tuples. Correction, archival, and replacement enforce the private writable scope. Chat reload restores unresolved approvals and questions, and the chat component uses the complete human-input form with multiple selections and Other answers.

  Session-scoped discovery preserves the embedding host's allowlist. Responses streams emit the complete message/content lifecycle with stable per-response IDs, including incomplete settlement for human waits and cancellation. Streaming text preserves the same paragraph separators as the final reply.

- d8a70ec: Unify first-party and integration tools behind one workspace gateway for MCP, model execution, Codemode, SDK, and browser clients; require host-confirmed SDK approval for human-gated model calls, keep Codemode claims live through gateway preparation, and deduplicate reclaimed tool-created events; add opt-in resource-bound MCP OAuth; ship governed self-contained HTML Sites with retained source, version rollback, an exact-version direct-call tool allowlist, and a native Site-authoring Skill; and default Modal self-hosts to OpenGeni's public digest-pinned desktop runtime image.
- Updated dependencies [7dac7e3]
- Updated dependencies [22a6704]
- Updated dependencies [4536385]
- Updated dependencies [7dac7e3]
- Updated dependencies [8db607e]
- Updated dependencies [582dc62]
- Updated dependencies [d8b0012]
- Updated dependencies [fa2b99a]
- Updated dependencies [694c1ff]
- Updated dependencies [5cc0aac]
- Updated dependencies [341a7f6]
- Updated dependencies [fa12951]
- Updated dependencies [c1dc59b]
- Updated dependencies [c1dc59b]
- Updated dependencies [ac7e07c]
- Updated dependencies [09de906]
- Updated dependencies [cc1bfe0]
- Updated dependencies [52cf486]
- Updated dependencies [d8a70ec]
- Updated dependencies [1fc0889]
- Updated dependencies [ba9e5a4]
- Updated dependencies [d06450c]
- Updated dependencies [d9dbd5d]
- Updated dependencies [c69ad5f]
- Updated dependencies [123a72a]
- Updated dependencies [1c4b707]
- Updated dependencies [cc1bfe0]
- Updated dependencies [c90f3fc]
- Updated dependencies [414946c]
- Updated dependencies [712967e]
- Updated dependencies [0c39126]
- Updated dependencies [ba890d1]
- Updated dependencies [0c39126]
- Updated dependencies [b1d479b]
- Updated dependencies [7772511]
- Updated dependencies [64c7c5c]
- Updated dependencies [ccbf227]
- Updated dependencies [6e167eb]
- Updated dependencies [575af5b]
- Updated dependencies [66326b3]
- Updated dependencies [b43a821]
- Updated dependencies [b272df2]
- Updated dependencies [eac6a61]
- Updated dependencies [6de9fe3]
- Updated dependencies [732bece]
- Updated dependencies [19c51e2]
- Updated dependencies [baa1c36]
- Updated dependencies [380bba5]
- Updated dependencies [cda46e8]
- Updated dependencies [c1dc59b]
- Updated dependencies [b1d3673]
- Updated dependencies [2fb17fd]
- Updated dependencies [3a29372]
- Updated dependencies [107aa14]
- Updated dependencies [92cdc31]
- Updated dependencies [9e412ef]
- Updated dependencies [d8a70ec]
- Updated dependencies [0a81cc8]
  - @opengeni/runtime@2.4.0
  - @opengeni/contracts@2.14.0
  - @opengeni/db@4.1.0
  - @opengeni/core@2.8.0
  - @opengeni/codex@0.2.22
  - @opengeni/config@1.0.1
  - @opengeni/network@0.3.1
  - @opengeni/codemode@0.5.0
  - @opengeni/storage@0.2.121
  - @opengeni/xai-subscription@0.1.4
  - @opengeni/documents@0.8.20
  - @opengeni/events@0.4.18
  - @opengeni/github@0.7.4
  - @opengeni/observability@0.8.20
  - @opengeni/capabilities@0.3.3

## 0.26.0

### Minor Changes

- 6b65383: Replace goal-scoped long waits with self-only session-level `wait_for_input`, add provider-neutral `command_wait`, and deliver terminal background-command proof as exactly-once durable agent input with workflow wakes for nonterminal sessions while preserving event-only audit for terminal sessions.

### Patch Changes

- 6f84c02: Make durable Codex credential leasing unconditional, preserve rotation-off as an active-account-only capacity policy, and recover definitive credential failures through same-turn failover or durable capacity waiting.
- Updated dependencies [876396d]
- Updated dependencies [6b65383]
- Updated dependencies [6f84c02]
  - @opengeni/network@0.3.0
  - @opengeni/contracts@2.13.0
  - @opengeni/db@4.0.0
  - @opengeni/runtime@2.3.0
  - @opengeni/core@2.7.5
  - @opengeni/config@1.0.0
  - @opengeni/capabilities@0.3.2
  - @opengeni/codex@0.2.21
  - @opengeni/github@0.7.3
  - @opengeni/xai-subscription@0.1.3
  - @opengeni/codemode@0.4.27
  - @opengeni/documents@0.8.19
  - @opengeni/events@0.4.17
  - @opengeni/observability@0.8.19
  - @opengeni/storage@0.2.120

## 0.25.1

### Patch Changes

- Updated dependencies [599a64e]
  - @opengeni/runtime@2.2.1
  - @opengeni/core@2.7.4

## 0.25.0

### Minor Changes

- b420912: Show the exact model-visible system instructions, tools, skills, and token counts in the session Debug inspector.

### Patch Changes

- Updated dependencies [d63ee0f]
- Updated dependencies [b420912]
- Updated dependencies [fab39d2]
- Updated dependencies [d8f84ac]
  - @opengeni/contracts@2.12.0
  - @opengeni/core@2.7.3
  - @opengeni/runtime@2.2.0
  - @opengeni/db@3.9.0
  - @opengeni/codemode@0.4.26
  - @opengeni/config@0.23.3
  - @opengeni/documents@0.8.18
  - @opengeni/events@0.4.16
  - @opengeni/github@0.7.2
  - @opengeni/observability@0.8.18
  - @opengeni/storage@0.2.119

## 0.24.2

### Patch Changes

- 0214875: Price model usage with a 5% default markup and dedicated cache-write rates, and show provider estimates, equivalent OpenGeni credit prices, and actual credit-path prices separately in Insights.
- 7c5897f: Preempt sandbox writers and persistent interaction holders at the provider-deadline rotation lead boundary so the zero-holder reaper can capture the exact workspace generation before provider destruction.
- 9c45eae: Keep pending sessions distinguishable with a sensitive-safe opening-prompt preview or short session reference, and let bounded parallel semantic title generation finish after quick responses instead of cancelling it at turn settlement.
- ae19409: Enforce idle-boundary admission for skip-overlap scheduled sessions.
- Updated dependencies [38de50d]
- Updated dependencies [8b42f58]
- Updated dependencies [0214875]
- Updated dependencies [7c5897f]
- Updated dependencies [e2a668b]
- Updated dependencies [9c45eae]
- Updated dependencies [ae19409]
  - @opengeni/contracts@2.11.1
  - @opengeni/db@3.8.2
  - @opengeni/config@0.23.2
  - @opengeni/core@2.7.2
  - @opengeni/runtime@2.1.2
  - @opengeni/codemode@0.4.25
  - @opengeni/documents@0.8.17
  - @opengeni/events@0.4.15
  - @opengeni/github@0.7.1
  - @opengeni/observability@0.8.17
  - @opengeni/storage@0.2.118

## 0.24.1

### Patch Changes

- a5ca001: Keep provider-deadline interaction cleanup visible under FORCE RLS for lease-free controllers, prevent unrelated overdue leases from starving the bounded deadline batch, and clean already-draining Modal leases at their deadline.
- 387e9b3: Make context-compaction alerting follow durable model-aware starts, initialize
  closed trigger metrics before their first event, and retain exact-attempt
  pending visibility across concurrency, terminal skips, and worker restarts.
- Updated dependencies [a5ca001]
- Updated dependencies [8f81b57]
  - @opengeni/db@3.8.1
  - @opengeni/contracts@2.11.0
  - @opengeni/github@0.7.0
  - @opengeni/runtime@2.1.1
  - @opengeni/core@2.7.1
  - @opengeni/documents@0.8.16
  - @opengeni/events@0.4.14
  - @opengeni/codemode@0.4.24
  - @opengeni/config@0.23.1
  - @opengeni/observability@0.8.16
  - @opengeni/storage@0.2.117

## 0.24.0

### Minor Changes

- 2d0fad4: Add deployment-defined model catalogs and cost policy, workspace-managed Gateway and OpenRouter credentials plus custom models, a separate deployment-managed OpenRouter rail, live catalog refresh, the `list_models` agent tool, and model-picker/API/SDK support for the new catalog surfaces.

### Patch Changes

- 6934f99: Prevent an active-goal status update from immediately spawning a continuation that repeats the same unchanged external wait. Status turns now establish an available goal hold when progress is genuinely blocked, while continuation turns avoid restating an already-reported wait before calling `goal_wait`.
- fcb5662: Read generated-image references through the generic full-file storage API so valid images larger than one MiB cannot fail the owning turn.
- 9e21a09: Generate pending semantic session titles in a bounded parallel model request so the main assistant response no longer waits on a title tool round trip, while retaining the serialized compatibility path for custom runtimes.
- bcacd54: Release durable BrowserSession and ComputerSession holders when a requested finite-lifetime Modal lease reaches its hard provider deadline, preserve honest operation outcomes, and expose interaction-blocked rotation telemetry.
- c356468: Add explicit host authority provenance for opaque MCP connection references so embedding hosts can resolve any binding identity, including UUID values, without native delegation, catalog, attachment reauthorization, or reconnect flows reinterpreting it. Preserve the legacy non-UUID host-binding lane during rolling upgrades, retain host provenance after successful credential resolution, make auth-needed events inert in legacy browsers, and gate newly marked refs behind a default-off two-phase fleet activation.
- 5ef0757: Allow zero-holder sandbox drains to use a separate extended provider snapshot timeout without lengthening ordinary periodic or turn-end snapshot finalization, while keeping current and historical Modal rotation admission inside provider-deadline headroom and making opted-in lifecycle waiters honor an in-flight child's persisted bounded capture deadline across rolling configuration changes.
- Updated dependencies [f5e2dfc]
- Updated dependencies [8e2f71d]
- Updated dependencies [6934f99]
- Updated dependencies [aa19556]
- Updated dependencies [2d0fad4]
- Updated dependencies [9fe5c5b]
- Updated dependencies [9e21a09]
- Updated dependencies [bcacd54]
- Updated dependencies [c356468]
- Updated dependencies [5ef0757]
- Updated dependencies [9af1666]
  - @opengeni/db@3.8.0
  - @opengeni/runtime@2.1.0
  - @opengeni/config@0.23.0
  - @opengeni/contracts@2.10.0
  - @opengeni/core@2.7.0
  - @opengeni/events@0.4.13
  - @opengeni/documents@0.8.15
  - @opengeni/github@0.6.8
  - @opengeni/storage@0.2.116
  - @opengeni/codemode@0.4.23
  - @opengeni/observability@0.8.15

## 0.23.4

### Patch Changes

- 3589136: Release abandoned shared rig setup ownership as soon as the superseded turn proves its sandbox writers are physically quiesced.
- Updated dependencies [3589136]
  - @opengeni/db@3.7.4
  - @opengeni/core@2.6.4
  - @opengeni/documents@0.8.14
  - @opengeni/events@0.4.12

## 0.23.3

### Patch Changes

- 463c709: Reset provider recovery backoff after a fenced successful model request so intermittent outages cannot exhaust a long-running turn's consecutive retry budget.
- Updated dependencies [463c709]
  - @opengeni/db@3.7.3
  - @opengeni/core@2.6.3
  - @opengeni/documents@0.8.13
  - @opengeni/events@0.4.11

## 0.23.2

### Patch Changes

- 59b286a: Add optional Modal CPU and memory reservations and preserve them through sandbox creation, exact resume, and snapshot replacement.
- 9b844c8: Recover Modal command starts that fail on task-router DNS before connecting, while leaving generic unavailable, HTTP-status-bearing, mixed-tool, and sandbox-shutdown failures non-retryable.
- 4fb337b: Reconcile stale Codex quota cooldowns from authoritative live usage without clearing generic rate limits or concurrently newer refusals.
- Updated dependencies [59b286a]
- Updated dependencies [3a7fe2f]
- Updated dependencies [7e67729]
- Updated dependencies [9b844c8]
- Updated dependencies [4fb337b]
- Updated dependencies [478f572]
- Updated dependencies [5b9acd1]
  - @opengeni/config@0.22.5
  - @opengeni/runtime@2.0.1
  - @opengeni/db@3.7.2
  - @opengeni/core@2.6.2
  - @opengeni/codex@0.2.20
  - @opengeni/contracts@2.9.2
  - @opengeni/documents@0.8.12
  - @opengeni/github@0.6.7
  - @opengeni/storage@0.2.115
  - @opengeni/events@0.4.10
  - @opengeni/codemode@0.4.22
  - @opengeni/observability@0.8.14

## 0.23.1

### Patch Changes

- c3b43a5: Expose bounded durable recovery-backlog metrics from every control worker and alert when closed recoverable attempts remain without active ownership or a settled session projection.
- e41285f: Overlap optional MCP preparation with first inference even when artifact tooling is enabled, keep optional eager integrations off the first-token critical path, reuse immutable large-history projections incrementally, and expose fenced event-append phase latency without changing durable ordering.
- 1f289a0: Attach machine input that arrived during a structured human-input wait to the resumed logical turn after its open tool-call result, while leaving post-resume arrivals for the next turn.
- 96624a7: Move agent computer interaction to managed ComputerSession tools. The legacy runtime desktop API remains exported only as a deprecated, fail-closed migration shell; because direct sandbox desktop control and model-bound tools are no longer functional, release `@opengeni/runtime` as the next major. Managed observations now carry bounded native image content for visual model input while preserving viewer control, explicit manual/on-verify recording, and historical contract parsing.
- Updated dependencies [c3b43a5]
- Updated dependencies [fab355b]
- Updated dependencies [b471a90]
- Updated dependencies [973b1dd]
- Updated dependencies [e41285f]
- Updated dependencies [1f289a0]
- Updated dependencies [c9ac869]
- Updated dependencies [96624a7]
- Updated dependencies [fab355b]
- Updated dependencies [fab355b]
- Updated dependencies [4bacdd3]
- Updated dependencies [72de39c]
  - @opengeni/db@3.7.1
  - @opengeni/contracts@2.9.1
  - @opengeni/runtime@2.0.0
  - @opengeni/events@0.4.9
  - @opengeni/config@0.22.4
  - @opengeni/core@2.6.1
  - @opengeni/documents@0.8.11
  - @opengeni/codemode@0.4.21
  - @opengeni/github@0.6.6
  - @opengeni/observability@0.8.13
  - @opengeni/storage@0.2.114

## 0.23.0

### Minor Changes

- ddce5cc: Allow scheduled generated sessions and nested workers to target an exact Connected Machine, and fail closed without leaving an unstarted generated session behind when that route cannot be established.

### Patch Changes

- 3ef2488: Coordinate immutable Rig setup once per exact sandbox lease epoch and provider instance while keeping credentials, repositories, and files turn-private.
- Updated dependencies [699477a]
- Updated dependencies [ec1aebc]
- Updated dependencies [3ef2488]
- Updated dependencies [ddce5cc]
- Updated dependencies [132c8d3]
- Updated dependencies [88b6b48]
  - @opengeni/contracts@2.9.0
  - @opengeni/core@2.6.0
  - @opengeni/db@3.7.0
  - @opengeni/runtime@1.5.0
  - @opengeni/codemode@0.4.20
  - @opengeni/config@0.22.3
  - @opengeni/documents@0.8.10
  - @opengeni/events@0.4.8
  - @opengeni/github@0.6.5
  - @opengeni/observability@0.8.12
  - @opengeni/storage@0.2.113

## 0.22.12

### Patch Changes

- 3c75347: Keep Agents SDK MCP lifecycle failures inside owned promises and reserve shared-worker process termination policy for OpenGeni.
- 237ef39: Keep detached SDK and transport promise rejections from restarting shared worker pods and causing cross-session lease loss.
- da6708a: Keep detached duplicates of already-handled MCP lifecycle failures from restarting turn workers.
- Updated dependencies [3c75347]
- Updated dependencies [551cead]
- Updated dependencies [06460ae]
- Updated dependencies [227c54c]
- Updated dependencies [06fda28]
- Updated dependencies [499cc48]
- Updated dependencies [37faec3]
  - @opengeni/runtime@1.4.6
  - @opengeni/db@3.6.3
  - @opengeni/core@2.5.7
  - @opengeni/github@0.6.4
  - @opengeni/documents@0.8.9
  - @opengeni/events@0.4.7

## 0.22.11

### Patch Changes

- f13d721: Record durable worker-death recovery and exhaustion outcomes, alert on release-owned turn-worker restarts and crash loops, and surface alert, scrape, probe, restart, and recovery health at the top of the runtime dashboard.
- becd349: Return browser HTTP/1 event streams as capped, known-length batches so multiple tabs cannot retain ambiguous streaming requests and starve ordinary API reads.
- 34a05ca: Deliver browser HTTP/1 events as immediate, vendor-typed snapshots read from the durable event store, without opening a timed live subscription or closing the reusable socket. Preserve cursor-based replay while preventing replaced documents from starving ordinary API reads across tabs and account changes.
  - @opengeni/runtime@1.4.5
  - @opengeni/core@2.5.6

## 0.22.10

### Patch Changes

- c705de3: Bound session-control settlement reads to the requested session subtrees, avoid redundant workspace refreshes for session-scoped control events, and add low-cardinality MCP lifecycle telemetry with failure, latency, and runtime reliability alerts and dashboards.
- e4655a7: Make common Documents uploads reliable by replacing ImageMagick-dependent image conversion, shipping Office conversion and local OCR prerequisites in the stock workloads, recognizing ordinary text files with generic MIME types, and surfacing indexing failures during upload.
- Updated dependencies [595939e]
- Updated dependencies [8dc432d]
- Updated dependencies [c705de3]
- Updated dependencies [e4655a7]
- Updated dependencies [246b71f]
- Updated dependencies [95d3971]
- Updated dependencies [80d7594]
  - @opengeni/config@0.22.2
  - @opengeni/contracts@2.8.0
  - @opengeni/core@2.5.5
  - @opengeni/db@3.6.2
  - @opengeni/runtime@1.4.4
  - @opengeni/documents@0.8.8
  - @opengeni/github@0.6.3
  - @opengeni/storage@0.2.112
  - @opengeni/codemode@0.4.19
  - @opengeni/events@0.4.6
  - @opengeni/observability@0.8.11

## 0.22.9

### Patch Changes

- 9069509: Reconcile goal continuations against authoritative state, pursue the full verified objective within each turn, and avoid repeating already-satisfied state mutations.
- 17d253b: Complete personal GitHub identity support across managed, self-hosted, and local modes. Add a compact connect-and-repository UI, exact local-human authority persistence, Docker-safe credential brokering, durable child and goal propagation, and reviewed GitHub tools for pull-request reviews and merges without exposing provider tokens to agents.
- 88c1155: Recover the same logical turn when sandbox deadline rotation aborts an SDK stream instead of committing an empty successful turn.
- Updated dependencies [17d253b]
- Updated dependencies [ff4af61]
- Updated dependencies [c116379]
- Updated dependencies [c116379]
  - @opengeni/config@0.22.1
  - @opengeni/core@2.5.4
  - @opengeni/db@3.6.1
  - @opengeni/runtime@1.4.3
  - @opengeni/contracts@2.7.1
  - @opengeni/documents@0.8.7
  - @opengeni/github@0.6.2
  - @opengeni/storage@0.2.111
  - @opengeni/events@0.4.5
  - @opengeni/codemode@0.4.18
  - @opengeni/observability@0.8.10

## 0.22.8

### Patch Changes

- 35db41b: Preserve the exact provider retry count when an operational database outage interrupts same-turn recovery, preventing stale replacement attempts from reopening an already-consumed retry generation.
- Updated dependencies [7238fa4]
  - @opengeni/config@0.22.0
  - @opengeni/contracts@2.7.0
  - @opengeni/db@3.6.0
  - @opengeni/core@2.5.3
  - @opengeni/documents@0.8.6
  - @opengeni/github@0.6.1
  - @opengeni/runtime@1.4.2
  - @opengeni/storage@0.2.110
  - @opengeni/codemode@0.4.17
  - @opengeni/events@0.4.4
  - @opengeni/observability@0.8.9

## 0.22.7

### Patch Changes

- f8c7b3b: Keep a turn active when its post-compaction continuation ends without a terminal model response, recovering from the durable compacted checkpoint instead of emitting an empty completion and advancing queued prompts.
- Updated dependencies [18afc44]
- Updated dependencies [bc88a28]
- Updated dependencies [3a004ff]
  - @opengeni/db@3.5.2
  - @opengeni/core@2.5.2
  - @opengeni/documents@0.8.5
  - @opengeni/events@0.4.3

## 0.22.6

### Patch Changes

- Updated dependencies [da0c2d2]
- Updated dependencies [09beefa]
- Updated dependencies [92f227f]
  - @opengeni/db@3.5.1
  - @opengeni/observability@0.8.8
  - @opengeni/core@2.5.1
  - @opengeni/documents@0.8.4
  - @opengeni/events@0.4.2

## 0.22.5

### Patch Changes

- a7912ea: Add a one-click, owner-authorized OpenGeni Lens GitHub App installation flow for the PR Review Pack, backed by durable single-use OAuth authority, shared signed-webhook routing, and exact-repository least-privilege installation tokens. Keep bring-your-own GitHub App, GitLab, and Azure DevOps registration as the provider-neutral advanced path.
- 3dfec4a: Checkpoint complete tool-call history before any follow-up model request reaches its provider dispatch boundary.
- 96422ad: Quarantine repeatedly unresolvable retained-process provider bindings onto a long fail-closed recheck interval without releasing workspace blockers.
- aaeffe9: Skip human-bound preference snapshot probes for service-only turns while preserving causal-human and legacy subject snapshots.
- df38990: Recover the exact claimed turn after operational database failure before turn-start completion instead of terminally failing it.
- a521e65: Preserve provider-reported tool-search call identities across durable receipts, runtime events, and replay sanitization.
- Updated dependencies [a7912ea]
- Updated dependencies [d7ab403]
- Updated dependencies [9ef491b]
- Updated dependencies [5d4edd4]
- Updated dependencies [986f5fe]
- Updated dependencies [03d1c6e]
- Updated dependencies [f6375f2]
- Updated dependencies [6e12f3a]
- Updated dependencies [a521e65]
  - @opengeni/config@0.21.0
  - @opengeni/contracts@2.6.0
  - @opengeni/core@2.5.0
  - @opengeni/db@3.5.0
  - @opengeni/github@0.6.0
  - @opengeni/documents@0.8.3
  - @opengeni/runtime@1.4.1
  - @opengeni/storage@0.2.109
  - @opengeni/codemode@0.4.16
  - @opengeni/events@0.4.1
  - @opengeni/observability@0.8.7

## 0.22.4

### Patch Changes

- 76d6396: Generate concise topic-oriented session titles with a prompt-free fallback, automatic-title safety normalization, custom-role and old-image rolling-compatible least-privilege database posture, and UI projections that never use raw initial prompts as display names. Durable title fanout now requires a versioned subscriber-recovery capability: managed NATS and supported embedded brokers coalesce one Postgres catch-up after reconnect, while legacy buses without that contract fail readiness/worker startup before durable rows can be acknowledged.
- b5071cf: Require every Rig to layer setup and checks on the deployment-managed platform sandbox, reject new explicit Rig image overrides, keep provider-native image ids out of durable lease identity, and verify Browser, Terminal, and Computer services before publishing a Rig provider image.
- Updated dependencies [76d6396]
- Updated dependencies [b5071cf]
  - @opengeni/contracts@2.5.0
  - @opengeni/db@3.4.0
  - @opengeni/events@0.4.0
  - @opengeni/runtime@1.4.0
  - @opengeni/core@2.4.0
  - @opengeni/codemode@0.4.15
  - @opengeni/config@0.20.1
  - @opengeni/documents@0.8.2
  - @opengeni/github@0.5.5
  - @opengeni/observability@0.8.6
  - @opengeni/storage@0.2.108

## 0.22.3

### Patch Changes

- 8fabf12: Send first-party function tools through the Chat Completions tool transport for
  Chat-based providers, including OpenCode, instead of encoding them as
  Responses-only hosted tools.
- Updated dependencies [8fabf12]
- Updated dependencies [8fabf12]
  - @opengeni/db@3.3.1
  - @opengeni/core@2.3.1
  - @opengeni/documents@0.8.1
  - @opengeni/events@0.3.126

## 0.22.2

### Patch Changes

- Updated dependencies [47b88d3]
- Updated dependencies [d47da57]
- Updated dependencies [c5e4684]
- Updated dependencies [977fa0f]
- Updated dependencies [ba29352]
- Updated dependencies [9d251cb]
- Updated dependencies [dc10a36]
- Updated dependencies [dc6cfff]
- Updated dependencies [c10f396]
  - @opengeni/contracts@2.4.0
  - @opengeni/core@2.3.0
  - @opengeni/db@3.3.0
  - @opengeni/documents@0.8.0
  - @opengeni/config@0.20.0
  - @opengeni/runtime@1.3.2
  - @opengeni/codemode@0.4.14
  - @opengeni/events@0.3.125
  - @opengeni/github@0.5.4
  - @opengeni/observability@0.8.5
  - @opengeni/storage@0.2.107

## 0.22.1

### Patch Changes

- 65bc1bc: Apply the documented connectivity backoff sequence to retryable MCP request timeouts, including the workflow checkpoint fallback, while preserving the exact durable count and finite same-turn recovery boundary.
- 92324b5: Preserve lazy tool preparation while fencing every actual local tool call on the shared attempt preparation promise. Codemode now distinguishes a catalog that is still preparing from invalid or stale attempt authority, and repeated same-turn provider or MCP recovery stops after five automatic replacements with explicit terminal exhaustion evidence.
- 56c2384: Handle deferred tool-preparation rejection immediately so an early MCP lifecycle failure cannot surface as a process-level unhandled rejection before the lazy runtime reports the exact error at the tool boundary.
- Updated dependencies [1b21135]
- Updated dependencies [f30555c]
- Updated dependencies [a78124f]
- Updated dependencies [4d83368]
- Updated dependencies [47ccfab]
- Updated dependencies [cb116e0]
- Updated dependencies [b74e557]
- Updated dependencies [16387c3]
- Updated dependencies [b2cd0f0]
- Updated dependencies [fc80fdf]
- Updated dependencies [1789977]
- Updated dependencies [4e48785]
- Updated dependencies [e720d3e]
- Updated dependencies [3e3b09a]
- Updated dependencies [64d8d2c]
- Updated dependencies [ad6acbe]
- Updated dependencies [92324b5]
  - @opengeni/contracts@2.3.0
  - @opengeni/db@3.2.0
  - @opengeni/core@2.2.0
  - @opengeni/runtime@1.3.1
  - @opengeni/observability@0.8.4
  - @opengeni/documents@0.7.0
  - @opengeni/network@0.2.3
  - @opengeni/codemode@0.4.13
  - @opengeni/config@0.19.1
  - @opengeni/events@0.3.124
  - @opengeni/github@0.5.3
  - @opengeni/storage@0.2.106
  - @opengeni/capabilities@0.3.1
  - @opengeni/codex@0.2.19
  - @opengeni/xai-subscription@0.1.2

## 0.22.0

### Minor Changes

- 4be2055: The first-party `opengeni` MCP server gains `session_human_input_respond` (`sessions:control`, `session.human_input.write`): a live attempt answers or skips another session's structured human-input request, recorded as `agent_attempt:<attemptId>`, and signals that session's workflow exactly like the REST route. `session_wait` reports `ownPendingImmediateUpdates` and `ownPendingDeferredUpdateKinds`; only immediate-class own input ends the wait. The API and both workers install `OPENGENI_CHILD_LIFECYCLE_NOTICES_ENABLED` into `@opengeni/db` at boot. The worker delivers a child's `child_requires_action` outbox row to the parent right after the `requires_action` settlement (generalized `deliverChildLifecycleOutboxToParent`; the reaper covers crashes) and the goal-continuation prompt explains every child notice kind, offering `opengeni__session_human_input_respond` only when it is in the session's effective first-party selection.
- e6ffdc7: The agent-facing `goal_set` MCP tool no longer accepts `maxAutoContinuations` (the ceiling stays on `CreateSessionRequest.goal` and scheduled tasks), and the operator PATCH resume emits `goal.resumed{reason:"api"}`. The worker passes the configured idle-backoff policy to the goal materializer and treats a `deferred` result like `held`: the workflow closes and the delayed wake-outbox row (or any new input) restarts it, with no Temporal timer.

### Patch Changes

- 72f8fc6: Give sandboxes a scoped GitHub App installation token for every bound repository, public or private. Before credential minting and the runtime clone plan, the turn worker resolves bare `github.com` repository resources (API callers, older sessions, agent-spawned children inheriting a parent's resources) against the workspace's auditable installation allowlists through a bounded metadata-read lookup memoized per process, and stamps the ids for that turn when exactly one allowlist matches; a bound-but-unusable repository stays an anonymous clone and posts one visible `credential.auth_needed` warning per session and URI. Connected Machines are unaffected and resolution never fails the turn.
- 3398c2f: Retain the failed MCP request method, JSON-RPC phase, and bounded exact cause chain in durable recovery diagnostics without changing retry behavior or source error identity.
- Updated dependencies [4be2055]
- Updated dependencies [4be2055]
- Updated dependencies [4be2055]
- Updated dependencies [4be2055]
- Updated dependencies [1fc235b]
- Updated dependencies [de3f376]
- Updated dependencies [c5c7e5a]
- Updated dependencies [a9cd9e7]
- Updated dependencies [72f8fc6]
- Updated dependencies [72f8fc6]
- Updated dependencies [e6ffdc7]
- Updated dependencies [e6ffdc7]
- Updated dependencies [e6ffdc7]
- Updated dependencies [0b3b8df]
- Updated dependencies [5e9795c]
- Updated dependencies [bbd19e0]
- Updated dependencies [3398c2f]
- Updated dependencies [acd38d1]
- Updated dependencies [e91d89e]
- Updated dependencies [8e2361b]
- Updated dependencies [5d664d8]
- Updated dependencies [45bffc3]
  - @opengeni/config@0.19.0
  - @opengeni/contracts@2.2.0
  - @opengeni/core@2.1.0
  - @opengeni/db@3.1.0
  - @opengeni/runtime@1.3.0
  - @opengeni/github@0.5.2
  - @opengeni/documents@0.6.9
  - @opengeni/storage@0.2.105
  - @opengeni/codemode@0.4.12
  - @opengeni/events@0.3.123
  - @opengeni/observability@0.8.3

## 0.21.1

### Patch Changes

- Updated dependencies [b2dd2f7]
- Updated dependencies [ab81e47]
  - @opengeni/db@3.0.1
  - @opengeni/core@2.0.1
  - @opengeni/config@0.18.1
  - @opengeni/contracts@2.1.1
  - @opengeni/documents@0.6.8
  - @opengeni/events@0.3.122
  - @opengeni/github@0.5.1
  - @opengeni/runtime@1.2.1
  - @opengeni/storage@0.2.104
  - @opengeni/codemode@0.4.11
  - @opengeni/observability@0.8.2

## 0.21.0

### Minor Changes

- fbc760e: Add the first-party `goal_wait` MCP tool and a durable goal continuation hold.
  An orchestrator whose active goal depends on child sessions or an external
  event records a bounded hold (reason plus mandatory deadline, at most 7 days)
  with a `goal.held` timeline fact instead of busy-polling. The continuation
  materializer returns `held` while the declaring turn is still the latest
  finished turn and the deadline is ahead: it never consumes the goal wake
  revision and re-arms a delayed workflow wake at the deadline on every idle
  evaluation. Pending machine input wins with `queue`, and any newer finished
  turn, a passed deadline, or a human/API/agent goal mutation clears the hold.
  The goal projection reports a current hold as `blocked` / `held_for_input`
  with `nextAttemptAt` at the deadline (rolling migration 0317).
- 650d6f9: Add an optional OpenSandbox Kubernetes sandbox backend with exact ID-addressed
  resume, renewable provider TTL, portable workspace archives, private server
  proxy support, pinned upstream deployment artifacts, and Azure sandbox-pool
  capacity isolation. Existing backend defaults, including Modal, remain
  unchanged unless `opensandbox` is selected explicitly.
- 29a44c2: Spill oversized model-visible tool results to a workspace File instead of failing the tool or stuffing huge JSON into history. Codemode keeps the 16 MiB journal cap.

### Patch Changes

- cc2fa1b: Keep a live sandbox turn holder alive through a provider-deadline rotation: the resume-side holder-liveness loop releases only when the holder itself is gone or its attempt is superseded (`heartbeatLeaseHolderStatus` separates holder liveness from lease extension), the turn-side rotation checkpoint reinstates its exact lost holder at the same epoch/instance before the warm capture, mutation admission under a requested rotation reports `rotation_in_progress` instead of `lease_fenced` and starts that checkpoint, `write_stdin` to a retained PTY renders admission faults as the tool result instead of failing the turn, and `sandbox.box.terminated` carries the drain reason.
- a55f122: Recover a managed-home session's Connected-Machine-to-home route change as a safe same-logical-turn handoff. The worker durably checkpoints completed model/tool truth, closes only unresolved tool calls, and continues in a fresh home-primary attempt instead of failing the session, while preserving the no-phantom-home and no-ambiguous-replay guarantees.
- 72736ef: Take the canonical turn/attempt lock prefix before retaining a screenshot, retry that idempotent prepare on deadlock, and keep leftover persistence failures from failing the tool.
- 5b509be: Advertise cwd-relative sandbox file paths to the model, and return the SDK execCommand banner (exit code + stdout/stderr) from Connected Machines.
- Updated dependencies [7d15265]
- Updated dependencies [3e1ad07]
- Updated dependencies [e57ce11]
- Updated dependencies [438e476]
- Updated dependencies [3825727]
- Updated dependencies [1cd0eb0]
- Updated dependencies [ebb3669]
- Updated dependencies [dc8c73f]
- Updated dependencies [3999dd5]
- Updated dependencies [9b4d5d5]
- Updated dependencies [492fb71]
- Updated dependencies [66593eb]
- Updated dependencies [fbc760e]
- Updated dependencies [650d6f9]
- Updated dependencies [cc2fa1b]
- Updated dependencies [e9ff652]
- Updated dependencies [3141b5d]
- Updated dependencies [650d6f9]
- Updated dependencies [fe54954]
- Updated dependencies [8cb165d]
- Updated dependencies [f7497fd]
- Updated dependencies [ff011e6]
- Updated dependencies [ba0be3d]
- Updated dependencies [fba437f]
- Updated dependencies [9530e19]
- Updated dependencies [d8ba09d]
- Updated dependencies [f51adf8]
- Updated dependencies [009b947]
- Updated dependencies [72736ef]
- Updated dependencies [5b509be]
- Updated dependencies [6909443]
- Updated dependencies [c7cafb1]
- Updated dependencies [5a651c8]
- Updated dependencies [29a44c2]
- Updated dependencies [c83c590]
- Updated dependencies [48b9f09]
- Updated dependencies [3b6b30e]
  - @opengeni/runtime@1.2.0
  - @opengeni/contracts@2.1.0
  - @opengeni/db@3.0.0
  - @opengeni/core@2.0.0
  - @opengeni/config@0.18.0
  - @opengeni/codex@0.2.18
  - @opengeni/github@0.5.0
  - @opengeni/capabilities@0.3.0
  - @opengeni/codemode@0.4.10
  - @opengeni/documents@0.6.7
  - @opengeni/events@0.3.121
  - @opengeni/observability@0.8.1
  - @opengeni/storage@0.2.103

## 0.20.13

### Patch Changes

- 6f61d6e: Mint public `wss` live-view proxy URLs behind TLS terminators. Drain existing sandbox leases even when ownership is off. Treat ownership-disabled stream-capabilities as no live sandbox.
- f275cc7: Treat a resolved object PUT as the write. Expected-present reads retry not-found. Screenshot history re-resolves from the artifact row instead of a sticky unavailable receipt.
- a65f695: Stop inlining documents as Codex `input_file` (ZDR 400). Keep attaching-turn sandbox copies. Connected Machines sign MinIO with the public endpoint, not Docker DNS.
- Updated dependencies [81d2da0]
- Updated dependencies [3e60b2a]
- Updated dependencies [f275cc7]
- Updated dependencies [b230459]
- Updated dependencies [8fa9820]
- Updated dependencies [323db7f]
- Updated dependencies [4f9b2a9]
- Updated dependencies [2a70d94]
- Updated dependencies [3d451bf]
- Updated dependencies [18474f1]
- Updated dependencies [c19fad8]
- Updated dependencies [093c17f]
  - @opengeni/config@0.17.1
  - @opengeni/db@2.1.0
  - @opengeni/storage@0.2.102
  - @opengeni/documents@0.6.6
  - @opengeni/core@1.5.1
  - @opengeni/runtime@1.1.3
  - @opengeni/github@0.4.65
  - @opengeni/events@0.3.120

## 0.20.12

### Patch Changes

- f4afa19: Expose computer-use as ordinary `computer_*` function tools on every proven visual route. Stop advertising OpenAI's hosted computer tool.
- f4afa19: Resume requires_action only from the open suffix plus paired history. Pause stores the sentinel instead of a leftover SDK RunState heap.
- Updated dependencies [5dc88ef]
- Updated dependencies [1c78ed0]
- Updated dependencies [f4afa19]
- Updated dependencies [f4afa19]
- Updated dependencies [d581eef]
- Updated dependencies [994a743]
- Updated dependencies [a7df809]
- Updated dependencies [51123b4]
- Updated dependencies [8583779]
- Updated dependencies [a99ef33]
- Updated dependencies [79ee99b]
- Updated dependencies [368ee6c]
- Updated dependencies [2cb04e0]
- Updated dependencies [f4afa19]
- Updated dependencies [4541ab2]
- Updated dependencies [747222a]
- Updated dependencies [7bc1cd1]
- Updated dependencies [6d22ab5]
  - @opengeni/db@2.0.0
  - @opengeni/contracts@2.0.0
  - @opengeni/core@1.5.0
  - @opengeni/runtime@1.1.2
  - @opengeni/config@0.17.0
  - @opengeni/observability@0.8.0
  - @opengeni/documents@0.6.5
  - @opengeni/events@0.3.119
  - @opengeni/codemode@0.4.9
  - @opengeni/github@0.4.64
  - @opengeni/storage@0.2.101

## 0.20.11

### Patch Changes

- Updated dependencies [a03b86f]
  - @opengeni/db@1.5.0
  - @opengeni/core@1.4.1
  - @opengeni/documents@0.6.4
  - @opengeni/events@0.3.118

## 0.20.10

### Patch Changes

- 0a6c577: Keep periodic workspace snapshots off the first provider-request critical path, clarify the overlapping runtime/model-preparation timing in the session timeline, and promote the complete signed Agent 0.1.16 bundle as the default stable installer target.
- Updated dependencies [0a6c577]
- Updated dependencies [f804057]
- Updated dependencies [6937eaf]
- Updated dependencies [e6c2fee]
- Updated dependencies [b05130a]
- Updated dependencies [418b531]
- Updated dependencies [55e0417]
  - @opengeni/config@0.16.8
  - @opengeni/db@1.4.0
  - @opengeni/storage@0.2.100
  - @opengeni/contracts@1.4.0
  - @opengeni/core@1.4.0
  - @opengeni/documents@0.6.3
  - @opengeni/github@0.4.63
  - @opengeni/runtime@1.1.1
  - @opengeni/events@0.3.117
  - @opengeni/codemode@0.4.8
  - @opengeni/observability@0.7.11

## 0.20.9

### Patch Changes

- Updated dependencies [4c2d958]
- Updated dependencies [4c2d958]
- Updated dependencies [4c2d958]
  - @opengeni/contracts@1.3.0
  - @opengeni/core@1.3.0
  - @opengeni/db@1.3.0
  - @opengeni/runtime@1.1.0
  - @opengeni/codemode@0.4.7
  - @opengeni/config@0.16.7
  - @opengeni/documents@0.6.2
  - @opengeni/events@0.3.116
  - @opengeni/github@0.4.62
  - @opengeni/observability@0.7.10
  - @opengeni/storage@0.2.99

## 0.20.8

### Patch Changes

- Updated dependencies [a65505d]
  - @opengeni/db@1.2.0
  - @opengeni/core@1.2.1
  - @opengeni/documents@0.6.1
  - @opengeni/events@0.3.115

## 0.20.7

### Patch Changes

- 91d5caf: Add a provider-neutral operational instruction contract for consistent agent collaboration, execution safety, file editing, and skill usage across every OpenGeni persona. Keep persistent system instructions prompt-cache stable, project goal continuations once as canonical user messages, let authoritative human input supersede a pending continuation, and remove the unreliable inferred-progress pause.
- 987742d: Skip the redundant in-box rig marker probe when a live Modal session reports
  the exact immutable image that already passed the rig's content, source,
  provider-binding, and independent cold-boot verification. Missing or mismatched
  image identity retains the existing fail-closed marker and setup path.
- 987742d: Reduce turn-start overhead without reducing admitted history, rig variables, or
  user-visible content. Active history loads in one admitted query, automatic
  compaction skips duplicate history work below threshold, unchanged Codex
  credential pointers avoid redundant session-activity writes, rig defaults
  load at bounded concurrency for admitted worker attempts, and the attempt-scoped
  MCP wrapper no longer reuses a broader process-global tool list.

  Improve large-session interaction by measuring rich-message disclosure without
  a second React commit, showing truthful pending queue actions immediately, and
  replacing the false zero-step placeholder with the session's real lifecycle.

- d168b8f: Allow exact scheduled service turns to materialize organization- and workspace-scoped Variable Sets while preserving causal-human and personal-grant checks for user-scoped sets.
- 6860c5f: Add organization, workspace, and owner-private scopes for Rigs and Connected Machines. Personal machine use and Rig materialization now revalidate exact-attempt grants, membership, workspace access, authority epochs, and generations before runtime access.
- c297fc0: Freeze Company Brain mode and bounded legacy instructions when a turn is
  accepted, then bind them to a content-free first-attempt selection receipt whose
  candidate and rendered-budget subsets make replacement recovery shrink-only.
- 6c45ceb: Start fresh progressive-disclosure turns with only local tools, `tool_search`,
  and MCP servers explicitly marked eager by the session. Prepare every other
  strict or optional MCP concurrently, join the exact catalog only when searched
  or invoked, and keep worker first-party MCP traffic on an internal endpoint
  instead of a sandbox-facing public route while preserving the distinct root,
  documents, and files MCP paths.
- Updated dependencies [1aa02d4]
- Updated dependencies [ca75ed9]
- Updated dependencies [c297fc0]
- Updated dependencies [91d5caf]
- Updated dependencies [c297fc0]
- Updated dependencies [c297fc0]
- Updated dependencies [02e21fa]
- Updated dependencies [c297fc0]
- Updated dependencies [987742d]
- Updated dependencies [987742d]
- Updated dependencies [db758f3]
- Updated dependencies [e9aabaa]
- Updated dependencies [1f860f0]
- Updated dependencies [6a8954f]
- Updated dependencies [c297fc0]
- Updated dependencies [22c0c21]
- Updated dependencies [5cd7b46]
- Updated dependencies [4eb7abd]
- Updated dependencies [89d4ab3]
- Updated dependencies [304462e]
- Updated dependencies [7454580]
- Updated dependencies [16cbd7b]
- Updated dependencies [30ba620]
- Updated dependencies [d168b8f]
- Updated dependencies [6860c5f]
- Updated dependencies [f72563d]
- Updated dependencies [c297fc0]
- Updated dependencies [c297fc0]
- Updated dependencies [6c45ceb]
- Updated dependencies [c297fc0]
- Updated dependencies [ea52ff2]
- Updated dependencies [cac85bc]
  - @opengeni/config@0.16.6
  - @opengeni/contracts@1.2.0
  - @opengeni/core@1.2.0
  - @opengeni/db@1.1.0
  - @opengeni/documents@0.6.0
  - @opengeni/runtime@1.0.3
  - @opengeni/github@0.4.61
  - @opengeni/storage@0.2.98
  - @opengeni/codemode@0.4.6
  - @opengeni/events@0.3.114
  - @opengeni/observability@0.7.9

## 0.20.6

### Patch Changes

- Updated dependencies [b06071c]
  - @opengeni/capabilities@0.2.3

## 0.20.5

### Patch Changes

- Updated dependencies [a77e804]
  - @opengeni/capabilities@0.2.2

## 0.20.4

### Patch Changes

- 90c0c3e: Persist bounded, content-free Company Brain prompt contribution estimates on authoritative model-call facts and expose their source breakdown and coverage in Workspace Insights.
- e98daf6: Measure physical MCP tool calls by bounded structural outcome and lock the existing provider-declared error path with an HTTP-200 SDK/durability regression.
- ec00479: Add provider-free Google Drive release-readiness receipts, configurable persisted sync budgets, bounded request retry and timeout handling, and scoped sync health telemetry, dashboards, and alerts.
- ffbbf4c: Add organization, workspace, and owner-private Variable Set scopes with independent metadata, plaintext-read, write, attachment, and runtime-use authority. Runtime secret materialization now revalidates the exact live attempt and personal grant immediately before ciphertext egress while audits remain value-free.
- 1ab8023: Deduplicate scheduled alert deliveries onto one atomic responder session per scheduled task and canonical alert occurrence while preserving separate roots for distinct tasks and reopened occurrences.
- 79f57b5: Close terminal SuperGrok SSE streams deterministically; abort any accepted stream after a configurable interval without a complete valid event; and expose metadata-only durable lifecycle audits, bounded metrics, dashboard panels, and timeout alerting without replaying partial work.
- c3f0598: Materialize authorized connector attachments as exact, hash-verified sandbox files while keeping provider bytes and private download URLs out of model, Codemode, and durable event output.
- d2f172c: Add fail-closed, metadata-only capability, exact rig-version health, exact alert-selector data-source checks, and source/claim authority fencing for scheduled incident telemetry responders before expensive retrieval.
- Updated dependencies [79f57b5]
- Updated dependencies [a551666]
- Updated dependencies [31231dc]
- Updated dependencies [90c0c3e]
- Updated dependencies [9c4e0b8]
- Updated dependencies [e0e0102]
- Updated dependencies [4d1ed07]
- Updated dependencies [ce3b370]
- Updated dependencies [e98daf6]
- Updated dependencies [b2af2df]
- Updated dependencies [e9e1016]
- Updated dependencies [d7dfc01]
- Updated dependencies [ec00479]
- Updated dependencies [ffbbf4c]
- Updated dependencies [3843825]
- Updated dependencies [1ab8023]
- Updated dependencies [d34dd9a]
- Updated dependencies [79f57b5]
- Updated dependencies [eeb7cb6]
- Updated dependencies [886682d]
- Updated dependencies [234a5e7]
- Updated dependencies [c3f0598]
- Updated dependencies [79f57b5]
- Updated dependencies [d2f172c]
- Updated dependencies [04b1a1f]
- Updated dependencies [c056063]
  - @opengeni/codemode@0.4.5
  - @opengeni/capabilities@0.2.1
  - @opengeni/db@1.0.2
  - @opengeni/observability@0.7.8
  - @opengeni/contracts@1.1.0
  - @opengeni/core@1.1.0
  - @opengeni/agent-proto@0.5.1
  - @opengeni/config@0.16.5
  - @opengeni/events@0.3.113
  - @opengeni/runtime@1.0.2
  - @opengeni/xai-subscription@0.1.1
  - @opengeni/documents@0.5.42
  - @opengeni/github@0.4.60
  - @opengeni/storage@0.2.97

## 0.20.3

### Patch Changes

- Updated dependencies [448117d]
  - @opengeni/contracts@1.0.1
  - @opengeni/core@1.0.1
  - @opengeni/db@1.0.1
  - @opengeni/documents@0.5.41
  - @opengeni/runtime@1.0.1
  - @opengeni/codemode@0.4.4
  - @opengeni/config@0.16.4
  - @opengeni/events@0.3.112
  - @opengeni/github@0.4.59
  - @opengeni/observability@0.7.7
  - @opengeni/storage@0.2.96

## 0.20.2

### Patch Changes

- 11913b7: Add separately consented Google Drive editable-artifact publishing with an explicit writable destination, connector-action approval policy, Google-native conversion, and retry-safe provider reconciliation.
- Updated dependencies [083387e]
- Updated dependencies [11913b7]
  - @opengeni/contracts@1.0.0
  - @opengeni/core@1.0.0
  - @opengeni/db@1.0.0
  - @opengeni/runtime@1.0.0
  - @opengeni/codemode@0.4.3
  - @opengeni/config@0.16.3
  - @opengeni/documents@0.5.40
  - @opengeni/events@0.3.111
  - @opengeni/github@0.4.58
  - @opengeni/observability@0.7.6
  - @opengeni/storage@0.2.95

## 0.20.1

### Patch Changes

- 944be7f: Reduce and attribute turn startup latency with lazy sandbox defaults for local development, bounded validator reuse, parallel durable input reads, exact stale-Docker recovery, and low-cardinality worker, runtime, credential, and provider preparation diagnostics.
- 499c70c: Retry transient pre-inference attempt claims atomically, durably re-wake a
  logical turn when its activity failed before creating an attempt, and preserve
  the requested backoff deadline once older workflow-wake revisions are delivered.
  Still-open legacy workflow histories and every effectively active durable work
  shape whose prior wake was delivered now retain the same recovery obligation:
  queued/recovering turns, accepted approval responses, released capacity waits,
  manual compaction, and pending internal updates. Held, paused, live-attempt, and
  already-pending wake states remain untouched.
  Terminal failure retries also close the workflow without synthesizing an
  active-goal continuation.
- Updated dependencies [944be7f]
- Updated dependencies [499c70c]
  - @opengeni/codemode@0.4.2
  - @opengeni/codex@0.2.17
  - @opengeni/runtime@0.23.1
  - @opengeni/db@0.36.1
  - @opengeni/config@0.16.2
  - @opengeni/core@0.28.1
  - @opengeni/documents@0.5.39
  - @opengeni/events@0.3.110
  - @opengeni/github@0.4.57
  - @opengeni/storage@0.2.94

## 0.20.0

### Minor Changes

- 478d7fe: Persist exact accepted-turn goal authority, separate semantic goal revisions
  from execution progress, and add policy-controlled rewrite proposals with API,
  SDK, MCP, and runtime support.

### Patch Changes

- d86610d: Prevent deterministic model-generated worker-spawn failures, hide exhausted nested-agent creation, and show bounded structured session orchestration diagnostics in worker timeline rows while preserving the advanced public REST/SDK create contract.
- Updated dependencies [d86610d]
- Updated dependencies [d86610d]
- Updated dependencies [6435af7]
- Updated dependencies [478d7fe]
- Updated dependencies [d86610d]
- Updated dependencies [d86610d]
- Updated dependencies [d86610d]
- Updated dependencies [478d7fe]
- Updated dependencies [478d7fe]
- Updated dependencies [478d7fe]
  - @opengeni/contracts@0.50.0
  - @opengeni/core@0.28.0
  - @opengeni/runtime@0.23.0
  - @opengeni/db@0.36.0
  - @opengeni/config@0.16.1
  - @opengeni/documents@0.5.38
  - @opengeni/codemode@0.4.1
  - @opengeni/events@0.3.109
  - @opengeni/github@0.4.56
  - @opengeni/observability@0.7.5
  - @opengeni/storage@0.2.93

## 0.19.3

### Patch Changes

- Updated dependencies [b0b2bed]
- Updated dependencies [a01170c]
  - @opengeni/agent-proto@0.5.0
  - @opengeni/codemode@0.4.0
  - @opengeni/config@0.16.0
  - @opengeni/contracts@0.49.0
  - @opengeni/runtime@0.22.0
  - @opengeni/db@0.35.1
  - @opengeni/core@0.27.2
  - @opengeni/documents@0.5.37
  - @opengeni/github@0.4.55
  - @opengeni/storage@0.2.92
  - @opengeni/events@0.3.108
  - @opengeni/observability@0.7.4

## 0.19.2

### Patch Changes

- Updated dependencies [61e0b89]
  - @opengeni/runtime@0.21.2
  - @opengeni/core@0.27.1

## 0.19.1

### Patch Changes

- 8beed26: Reclaim combined heap and external allocations after completed turn activity stacks unwind.
- Updated dependencies [8beed26]
- Updated dependencies [8beed26]
- Updated dependencies [8beed26]
- Updated dependencies [8beed26]
  - @opengeni/contracts@0.48.0
  - @opengeni/db@0.35.0
  - @opengeni/core@0.27.0
  - @opengeni/codemode@0.3.3
  - @opengeni/config@0.15.1
  - @opengeni/documents@0.5.36
  - @opengeni/events@0.3.107
  - @opengeni/github@0.4.54
  - @opengeni/observability@0.7.3
  - @opengeni/runtime@0.21.1
  - @opengeni/storage@0.2.91

## 0.19.0

### Minor Changes

- 1e78f58: Replace provider presets and nullable integration identities with immutable Integration Definitions. Curated and workspace-authored integrations now share one definition-based contract, provenance model, OAuth callback, SDK route, runtime projection, and maintenance migration with no legacy API alias or fallback authority.
- 1e78f58: Replace implicit optional Skill bundles and parallel Pack/session materialization paths with one explicit, provenance-bearing runtime Skill activation model. Curated Skills now require workspace installation, Pack ownership, or exact session selection; native artifact and video Skills remain available only with their matching executable tool surfaces.

### Patch Changes

- 1c4ac69: Preserve complete MCP tool results through the runtime, durable database settlement, and worker recovery path without changing model-visible output, including nested prefixed servers, compact approval snapshots, and bounded live-memory retention after durable capture.
- Updated dependencies [1e78f58]
- Updated dependencies [1c4ac69]
- Updated dependencies [1e78f58]
- Updated dependencies [746bbbe]
- Updated dependencies [1e78f58]
- Updated dependencies [9849e25]
- Updated dependencies [1e78f58]
  - @opengeni/capabilities@0.2.0
  - @opengeni/config@0.15.0
  - @opengeni/contracts@0.47.0
  - @opengeni/db@0.34.0
  - @opengeni/runtime@0.21.0
  - @opengeni/core@0.26.0
  - @opengeni/documents@0.5.35
  - @opengeni/github@0.4.53
  - @opengeni/storage@0.2.90
  - @opengeni/codemode@0.3.2
  - @opengeni/events@0.3.106
  - @opengeni/observability@0.7.2

## 0.18.1

### Patch Changes

- 73d34d6: Fence provider model-request terminal outcomes and expose bounded request lifecycle diagnostics for headers, first byte, and semantic completion.
- Updated dependencies [73d34d6]
- Updated dependencies [3d74340]
  - @opengeni/codex@0.2.16
  - @opengeni/contracts@0.46.0
  - @opengeni/db@0.33.0
  - @opengeni/config@0.14.1
  - @opengeni/core@0.25.1
  - @opengeni/runtime@0.20.1
  - @opengeni/codemode@0.3.1
  - @opengeni/documents@0.5.34
  - @opengeni/events@0.3.105
  - @opengeni/github@0.4.52
  - @opengeni/observability@0.7.1
  - @opengeni/storage@0.2.89

## 0.18.0

### Minor Changes

- d2def0c: Add the complete browser-native and semantic computer interaction system across managed sandboxes, Connected Machines, attached Chrome, and external browser placements. Ship durable browser identities, authentication repair, network routing, downloads/uploads, shared causal control, public SDK and React workbench surfaces, and one exact MCP/Codemode execution catalog with native Connected Machine access.

### Patch Changes

- Updated dependencies [d2def0c]
- Updated dependencies [314c7ba]
- Updated dependencies [5215c0e]
- Updated dependencies [d15d3e8]
- Updated dependencies [d241d13]
- Updated dependencies [3f81608]
- Updated dependencies [733c22f]
- Updated dependencies [42a1242]
  - @opengeni/codemode@0.3.0
  - @opengeni/config@0.14.0
  - @opengeni/contracts@0.45.0
  - @opengeni/core@0.25.0
  - @opengeni/db@0.32.0
  - @opengeni/observability@0.7.0
  - @opengeni/runtime@0.20.0
  - @opengeni/documents@0.5.33
  - @opengeni/github@0.4.51
  - @opengeni/storage@0.2.88
  - @opengeni/events@0.3.104

## 0.17.2

### Patch Changes

- 98e807e: Keep the normal remote context-compaction request unchanged, then recover once from an exact context-length rejection by temporarily reducing only tool-result bodies. Preserve the full durable history unless the retry returns a valid compaction checkpoint.
- Updated dependencies [d73a2a9]
- Updated dependencies [b57d61f]
- Updated dependencies [5c5ea4a]
- Updated dependencies [98e807e]
  - @opengeni/capabilities@0.1.1
  - @opengeni/contracts@0.44.1
  - @opengeni/runtime@0.19.2
  - @opengeni/core@0.24.1
  - @opengeni/db@0.31.1
  - @opengeni/codemode@0.2.2
  - @opengeni/config@0.13.2
  - @opengeni/documents@0.5.32
  - @opengeni/events@0.3.103
  - @opengeni/github@0.4.50
  - @opengeni/observability@0.6.2
  - @opengeni/storage@0.2.87

## 0.17.1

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
- Updated dependencies [87e9ae6]
- Updated dependencies [8b6803a]
- Updated dependencies [aeb07f4]
- Updated dependencies [ff7203c]
  - @opengeni/config@0.13.1
  - @opengeni/core@0.24.0
  - @opengeni/db@0.31.0
  - @opengeni/contracts@0.44.0
  - @opengeni/runtime@0.19.1
  - @opengeni/documents@0.5.31
  - @opengeni/github@0.4.49
  - @opengeni/storage@0.2.86
  - @opengeni/events@0.3.102
  - @opengeni/codemode@0.2.1
  - @opengeni/observability@0.6.1

## 0.17.0

### Minor Changes

- dcfe6eb: Add canonical attempt-scoped CodeMode, browser and computer interaction, and durable collaborative editable artifacts. Agents and humans now share one artifact head through the same application authority; direct MCP and CodeMode support bounded inspection, fenced edits, trusted Office import, and asynchronous export to workspace files. The session UI gains a first-class Artifacts workspace, and React interaction viewers move to an explicit lazy-loadable subpath.

### Patch Changes

- 2f4ce5e: Add durable Seedance video generation with workspace model and funding policy,
  secure media references, retained video artifacts, sandbox materialization,
  OpenGeni-credit and workspace-gateway funding, and SDK/React playback surfaces.
- 96965c2: Retain explicit image-tool outputs before they enter live agent history, preventing inline image bytes from reaching durable session history during SDK event/state ordering skew.
- eade67f: Allow Modal cold filesystem-snapshot restores up to 60 seconds to become command-ready before failing lease warm-up.
- bd5514e: Add explicitly enabled provider-neutral knowledge-source schedules with durable wake provenance, generation-fenced execution checkpoints and index obligations, fail-closed ACL activation seams, no-agent execution, layered pause state, shared schedule administration, and Google Drive source lifecycle integration.
- Updated dependencies [b46f4de]
- Updated dependencies [2f4ce5e]
- Updated dependencies [d55a093]
- Updated dependencies [7954468]
- Updated dependencies [dcfe6eb]
- Updated dependencies [cccc2b3]
- Updated dependencies [d1db1d3]
- Updated dependencies [96965c2]
- Updated dependencies [a8e44ae]
- Updated dependencies [ad9123b]
- Updated dependencies [eade67f]
- Updated dependencies [31666e2]
- Updated dependencies [bd5514e]
- Updated dependencies [90eea29]
- Updated dependencies [a858835]
- Updated dependencies [5fcad0a]
  - @opengeni/contracts@0.43.0
  - @opengeni/db@0.30.0
  - @opengeni/config@0.13.0
  - @opengeni/core@0.23.0
  - @opengeni/network@0.2.2
  - @opengeni/runtime@0.19.0
  - @opengeni/agent-proto@0.4.0
  - @opengeni/codemode@0.2.0
  - @opengeni/observability@0.6.0
  - @opengeni/documents@0.5.30
  - @opengeni/events@0.3.101
  - @opengeni/github@0.4.48
  - @opengeni/storage@0.2.85
  - @opengeni/codex@0.2.15

## 0.16.49

### Patch Changes

- 2cd6dce: Build and reuse version-bound immutable provider images after clean rig verification, with content-hash invalidation and runtime-setup fallback for missing or unsupported providers.
- Updated dependencies [98b94e8]
- Updated dependencies [2cd6dce]
  - @opengeni/core@0.22.2
  - @opengeni/contracts@0.42.1
  - @opengeni/db@0.29.1
  - @opengeni/runtime@0.18.39
  - @opengeni/config@0.12.10
  - @opengeni/documents@0.5.29
  - @opengeni/events@0.3.100
  - @opengeni/github@0.4.47
  - @opengeni/observability@0.5.16
  - @opengeni/storage@0.2.84

## 0.16.48

### Patch Changes

- df985c0: Keep turn-activity heartbeats and the Temporal SDK cancellation throttle at 500
  milliseconds so Pause and Steer retain the full four-second physical-cancellation
  budget for writer drain and receipt-gated replacement admission.
- Updated dependencies [df985c0]
  - @opengeni/core@0.22.1

## 0.16.47

### Patch Changes

- Updated dependencies [7b2d5ff]
- Updated dependencies [d1189ba]
  - @opengeni/contracts@0.42.0
  - @opengeni/core@0.22.0
  - @opengeni/db@0.29.0
  - @opengeni/config@0.12.9
  - @opengeni/documents@0.5.28
  - @opengeni/events@0.3.99
  - @opengeni/github@0.4.46
  - @opengeni/observability@0.5.15
  - @opengeni/runtime@0.18.38
  - @opengeni/storage@0.2.83

## 0.16.46

### Patch Changes

- Updated dependencies [bea1e89]
  - @opengeni/runtime@0.18.37
  - @opengeni/core@0.21.27

## 0.16.45

### Patch Changes

- Updated dependencies [ef78ecf]
  - @opengeni/contracts@0.41.4
  - @opengeni/runtime@0.18.36
  - @opengeni/config@0.12.8
  - @opengeni/core@0.21.26
  - @opengeni/db@0.28.18
  - @opengeni/documents@0.5.27
  - @opengeni/events@0.3.98
  - @opengeni/github@0.4.45
  - @opengeni/observability@0.5.14
  - @opengeni/storage@0.2.82

## 0.16.44

### Patch Changes

- 1385585: Bound active turn memory, make worker admission cgroup-aware, and replace paused-prompt queue pressure with eligible Temporal backlog and slot saturation metrics.
- Updated dependencies [8485ff5]
- Updated dependencies [dfcf698]
- Updated dependencies [1385585]
  - @opengeni/runtime@0.18.35
  - @opengeni/db@0.28.17
  - @opengeni/contracts@0.41.3
  - @opengeni/observability@0.5.13
  - @opengeni/core@0.21.25
  - @opengeni/documents@0.5.26
  - @opengeni/events@0.3.97
  - @opengeni/config@0.12.7
  - @opengeni/github@0.4.44
  - @opengeni/storage@0.2.81

## 0.16.43

### Patch Changes

- Updated dependencies [435a4f2]
  - @opengeni/runtime@0.18.34
  - @opengeni/core@0.21.24

## 0.16.42

### Patch Changes

- Updated dependencies [e627d88]
  - @opengeni/observability@0.5.12
  - @opengeni/core@0.21.23

## 0.16.41

### Patch Changes

- e2edfbc: Add provider-aware image generation with permanent verified artifacts,
  prompt-cache-safe history, sandbox materialization, and SDK/React rendering.
- 7f70d33: Bound long-running service memory, upgrade the OpenAI Agents SDK to 0.14.3, and preserve exact provider, streaming, and durable-resume semantics.
- Updated dependencies [e2edfbc]
- Updated dependencies [db82911]
- Updated dependencies [7f70d33]
  - @opengeni/codex@0.2.14
  - @opengeni/config@0.12.6
  - @opengeni/contracts@0.41.2
  - @opengeni/db@0.28.16
  - @opengeni/network@0.2.1
  - @opengeni/runtime@0.18.33
  - @opengeni/core@0.21.22
  - @opengeni/documents@0.5.25
  - @opengeni/github@0.4.43
  - @opengeni/storage@0.2.80
  - @opengeni/events@0.3.96
  - @opengeni/observability@0.5.11

## 0.16.40

### Patch Changes

- 56f612b: Isolate read handles from process-capable handles, replace Modal's transport in place when its command-router URL rotates, rebuild the exact lease-fenced handle once for side-effect-free reads after a typed provider outage, and correlate handle recovery safely across API and reaper logs.
- Updated dependencies [56f612b]
  - @opengeni/observability@0.5.10
  - @opengeni/runtime@0.18.32
  - @opengeni/core@0.21.21

## 0.16.39

### Patch Changes

- Updated dependencies [5806484]
  - @opengeni/db@0.28.15
  - @opengeni/core@0.21.20
  - @opengeni/documents@0.5.24
  - @opengeni/events@0.3.95

## 0.16.38

### Patch Changes

- Updated dependencies [b59e5bd]
  - @opengeni/runtime@0.18.31
  - @opengeni/core@0.21.19

## 0.16.37

### Patch Changes

- 81a51ac: Settle abandoned turn workspace admissions only after the exact attempt's physical writers drain, while preserving eager cancellation holder release and late sandbox provisioning safety. Add privacy-preserving sandbox lease correlation keys to rendered lifecycle logs.
- Updated dependencies [81a51ac]
  - @opengeni/db@0.28.14
  - @opengeni/observability@0.5.9
  - @opengeni/core@0.21.18
  - @opengeni/documents@0.5.23
  - @opengeni/events@0.3.94

## 0.16.36

### Patch Changes

- 2727236: Make sandbox draining crash-safe with durable capture and teardown ownership, idempotent Modal snapshots, scoped operator holds, parallel Temporal reaping, exact lifecycle errors, and verified Local/Docker workspace recovery.
- c8eb465: Add explicit provider-contained lazy-tool transports: preserve Codex native search, use native client tool search for direct OpenAI/Azure Responses, and use a cache-stable ordinary search/invoke dispatcher for other function-calling providers.
- Updated dependencies [2727236]
- Updated dependencies [c8eb465]
  - @opengeni/config@0.12.5
  - @opengeni/contracts@0.41.1
  - @opengeni/core@0.21.17
  - @opengeni/db@0.28.13
  - @opengeni/runtime@0.18.30
  - @opengeni/documents@0.5.22
  - @opengeni/github@0.4.42
  - @opengeni/storage@0.2.79
  - @opengeni/events@0.3.93
  - @opengeni/observability@0.5.8

## 0.16.35

### Patch Changes

- Updated dependencies [e1daf06]
  - @opengeni/events@0.3.92
  - @opengeni/core@0.21.16

## 0.16.34

### Patch Changes

- bb9a346: Add token and cache coverage plus nullable provider-rate cost comparisons to Workspace Insights, preserving exact Gateway billing while keeping incomplete configured telemetry unpriced.
- 1e0a768: Keep each sandbox-reaper activity alive through its durable provider-capture fence and cleanup with elapsed-prelude admission and configuration-derived multi-drain capacity.
- Updated dependencies [bb9a346]
  - @opengeni/config@0.12.4
  - @opengeni/contracts@0.41.0
  - @opengeni/core@0.21.15
  - @opengeni/db@0.28.12
  - @opengeni/runtime@0.18.29
  - @opengeni/documents@0.5.21
  - @opengeni/github@0.4.41
  - @opengeni/storage@0.2.78
  - @opengeni/events@0.3.91
  - @opengeni/observability@0.5.7

## 0.16.33

### Patch Changes

- Updated dependencies [a2099b1]
  - @opengeni/runtime@0.18.28
  - @opengeni/core@0.21.14

## 0.16.32

### Patch Changes

- Updated dependencies [74e7a31]
  - @opengeni/runtime@0.18.27
  - @opengeni/core@0.21.13

## 0.16.31

### Patch Changes

- Updated dependencies [909daef]
- Updated dependencies [dec7ada]
  - @opengeni/runtime@0.18.26
  - @opengeni/config@0.12.3
  - @opengeni/core@0.21.12
  - @opengeni/db@0.28.11
  - @opengeni/documents@0.5.20
  - @opengeni/github@0.4.40
  - @opengeni/storage@0.2.77
  - @opengeni/events@0.3.90

## 0.16.30

### Patch Changes

- 86bd95c: Preserve committed-only workspace captures and load multi-repository Git changes in bounded batches.
- 7ac558e: Continuously enforce resource-based turn-worker memory headroom through the existing graceful checkpoint and drain lifecycle.
- Updated dependencies [7d13f51]
- Updated dependencies [7ac558e]
  - @opengeni/config@0.12.2
  - @opengeni/core@0.21.11
  - @opengeni/db@0.28.10
  - @opengeni/documents@0.5.19
  - @opengeni/github@0.4.39
  - @opengeni/runtime@0.18.25
  - @opengeni/storage@0.2.76
  - @opengeni/events@0.3.89

## 0.16.29

### Patch Changes

- fed43cf: Make embedded Files and Changes durable and responsive: capture complete branch comparisons, batch file-frontier and multi-repository Git reads behind one sandbox lease, preserve live stream responsiveness during reconciliation, harden portable sandbox reads, and polish the workbench's file tree, resizable panes, machine/terminal states, and embedded composer geometry.
- Updated dependencies [fed43cf]
- Updated dependencies [410835e]
  - @opengeni/contracts@0.40.0
  - @opengeni/runtime@0.18.24
  - @opengeni/storage@0.2.75
  - @opengeni/config@0.12.1
  - @opengeni/core@0.21.10
  - @opengeni/db@0.28.9
  - @opengeni/documents@0.5.18
  - @opengeni/events@0.3.88
  - @opengeni/github@0.4.38
  - @opengeni/observability@0.5.6

## 0.16.28

### Patch Changes

- 200586a: Allow workspace administrators to disable structured agent human-input requests while preserving ordinary user messages.
- 5dfb93d: Make Connected Machine command duration unbounded by default over replayable op-stream execution, preserve explicit positive deadlines for constrained deployments, wire and finalize streaming across direct and swapped machine routes, remove the generated service's aggregate memory throttle while retaining accounting and OOM isolation, and bound transient reordering memory by bytes without limiting command resources or output.
- Updated dependencies [f8eb9f9]
- Updated dependencies [5dfb93d]
- Updated dependencies [200586a]
- Updated dependencies [5dfb93d]
- Updated dependencies [5dfb93d]
  - @opengeni/config@0.12.0
  - @opengeni/runtime@0.18.23
  - @opengeni/contracts@0.39.5
  - @opengeni/core@0.21.9
  - @opengeni/db@0.28.8
  - @opengeni/documents@0.5.17
  - @opengeni/github@0.4.37
  - @opengeni/storage@0.2.74
  - @opengeni/events@0.3.87
  - @opengeni/observability@0.5.5

## 0.16.27

### Patch Changes

- Updated dependencies [377180c]
  - @opengeni/db@0.28.7
  - @opengeni/core@0.21.8
  - @opengeni/documents@0.5.16
  - @opengeni/events@0.3.86

## 0.16.26

### Patch Changes

- 2c83ce5: Normalize JavaScript-only undefined object fields from SDK tool receipts, approval snapshots, and durable event projections before lossless JSON persistence.
- Updated dependencies [43fa8f4]
- Updated dependencies [70ced80]
- Updated dependencies [2c83ce5]
  - @opengeni/core@0.21.7
  - @opengeni/runtime@0.18.22
  - @opengeni/contracts@0.39.4
  - @opengeni/db@0.28.6
  - @opengeni/config@0.11.5
  - @opengeni/documents@0.5.15
  - @opengeni/events@0.3.85
  - @opengeni/github@0.4.36
  - @opengeni/observability@0.5.4
  - @opengeni/storage@0.2.73

## 0.16.25

### Patch Changes

- Updated dependencies [43d45c6]
  - @opengeni/codex@0.2.13
  - @opengeni/config@0.11.4
  - @opengeni/core@0.21.6
  - @opengeni/db@0.28.5
  - @opengeni/runtime@0.18.21
  - @opengeni/documents@0.5.14
  - @opengeni/github@0.4.35
  - @opengeni/storage@0.2.72
  - @opengeni/events@0.3.84

## 0.16.24

### Patch Changes

- ece124b: Normalize JavaScript-only undefined object fields from SDK history before durable JSON persistence while rejecting other non-JSON values with an exact path.
- 7a84e1b: Retry transient retained-process promotion transactions and hand ambiguous yielded processes to exact-route turn finalization so they cannot strand sandbox leases.
- 5d8bb99: Allow scheduled tasks to target and durably wake one authorized existing session without creating a helper session or replacing its goal.
- 34c5cdb: Retain validated computer screenshots as authenticated, integrity-checked session artifacts with bounded event/history receipts, SDK range assembly, and React rendering while preserving historical inline-image compatibility.

  Fence screenshot cleanup and quota accounting across parent deletion, duplicate settlement, expiry, compensation, and garbage-collection races so provider objects are deleted only after durable lifecycle ownership and quota is released exactly once.

- Updated dependencies [b783f12]
- Updated dependencies [fc7cc08]
- Updated dependencies [ece124b]
- Updated dependencies [7a84e1b]
- Updated dependencies [5d8bb99]
- Updated dependencies [238fb7e]
- Updated dependencies [af24281]
- Updated dependencies [34c5cdb]
  - @opengeni/runtime@0.18.20
  - @opengeni/core@0.21.5
  - @opengeni/db@0.28.4
  - @opengeni/contracts@0.39.3
  - @opengeni/config@0.11.3
  - @opengeni/documents@0.5.13
  - @opengeni/events@0.3.83
  - @opengeni/github@0.4.34
  - @opengeni/observability@0.5.3
  - @opengeni/storage@0.2.71

## 0.16.23

### Patch Changes

- 7dbd057: Preserve provider-defined repository clone paths and centralize provider-declared `.git` alias semantics across resource identity and credential routing.
- 30a0b9a: Preserve internal content exactly, replace heuristic rewriting with lossless persistence, and keep public telemetry on reviewed structural projections.
- 1503151: Keep capped rotation-off Codex sessions in one durable capacity wait and suppress wakes for identical usage snapshots.
- Updated dependencies [1fbb6e7]
- Updated dependencies [7dbd057]
- Updated dependencies [78a1577]
- Updated dependencies [30a0b9a]
- Updated dependencies [c3876d4]
- Updated dependencies [23de73b]
- Updated dependencies [1503151]
- Updated dependencies [0b23696]
- Updated dependencies [4c7b956]
- Updated dependencies [42c04ce]
- Updated dependencies [a296081]
  - @opengeni/runtime@0.18.19
  - @opengeni/contracts@0.39.2
  - @opengeni/core@0.21.4
  - @opengeni/observability@0.5.2
  - @opengeni/codex@0.2.12
  - @opengeni/db@0.28.3
  - @opengeni/events@0.3.82
  - @opengeni/config@0.11.2
  - @opengeni/documents@0.5.12
  - @opengeni/github@0.4.33
  - @opengeni/storage@0.2.70

## 0.16.22

### Patch Changes

- 5d1d0c2: Make browser live streams visibility-aware, share one routed session feed,
  bound reconciliation and heartbeat recovery, coalesce overlapping reads, and
  expose the append, publish, and SSE connection lifecycle in metrics.
- Updated dependencies [110d255]
- Updated dependencies [41f7ae3]
- Updated dependencies [5d1d0c2]
- Updated dependencies [ce823ce]
  - @opengeni/db@0.28.2
  - @opengeni/core@0.21.3
  - @opengeni/runtime@0.18.18
  - @opengeni/events@0.3.81
  - @opengeni/contracts@0.39.1
  - @opengeni/documents@0.5.11
  - @opengeni/config@0.11.1
  - @opengeni/github@0.4.32
  - @opengeni/observability@0.5.1
  - @opengeni/storage@0.2.69

## 0.16.21

### Patch Changes

- Updated dependencies [33166b0]
  - @opengeni/observability@0.5.0
  - @opengeni/core@0.21.2

## 0.16.20

### Patch Changes

- 55f6ad0: Use one terminal-response ordinal for provider context binding, and clear the
  durable input-token signal when the latest provider response supplies no usable
  usage instead of retaining an older response's count.
- Updated dependencies [55f6ad0]
- Updated dependencies [18eea76]
  - @opengeni/db@0.28.1
  - @opengeni/runtime@0.18.17
  - @opengeni/core@0.21.1
  - @opengeni/documents@0.5.10
  - @opengeni/events@0.3.80

## 0.16.19

### Patch Changes

- 6eb0b23: Add production resumable composer transcription with exact-subject durable
  manifests, idempotent SHA-256 chunk uploads, bounded ffmpeg segmentation, one
  recording-wide provider pin, persisted retryable segment results, deterministic
  assembly, cross-browser SDK recovery, object-ledger cleanup, and expiry purging
  of transcript metadata after every provider object is confirmed deleted. Legacy
  one-shot voice input remains compatible.
- 5b6d36e: Use provider-reported usage rather than whole-request approximations for automatic context compaction, preserve provider-only input-token state across context rewrites, and label timeline counts as estimated conversation-history tokens.
- Updated dependencies [49c7f9c]
- Updated dependencies [5b6d36e]
- Updated dependencies [6eb0b23]
- Updated dependencies [5b6d36e]
  - @opengeni/db@0.28.0
  - @opengeni/config@0.11.0
  - @opengeni/contracts@0.39.0
  - @opengeni/core@0.21.0
  - @opengeni/runtime@0.18.16
  - @opengeni/documents@0.5.9
  - @opengeni/events@0.3.79
  - @opengeni/github@0.4.31
  - @opengeni/storage@0.2.68
  - @opengeni/observability@0.4.17

## 0.16.18

### Patch Changes

- Updated dependencies [cbf165a]
  - @opengeni/db@0.27.12
  - @opengeni/core@0.20.17
  - @opengeni/documents@0.5.8
  - @opengeni/events@0.3.78

## 0.16.17

### Patch Changes

- Updated dependencies [8135dbb]
- Updated dependencies [17643a5]
  - @opengeni/config@0.10.14
  - @opengeni/db@0.27.11
  - @opengeni/core@0.20.16
  - @opengeni/documents@0.5.7
  - @opengeni/github@0.4.30
  - @opengeni/runtime@0.18.15
  - @opengeni/storage@0.2.67
  - @opengeni/events@0.3.77

## 0.16.16

### Patch Changes

- c6c9acb: Recover required MCP setup when a transient socket failure is wrapped by the MCP SDK, while preserving only secret-safe transport classification.
- Updated dependencies [c6c9acb]
  - @opengeni/runtime@0.18.14
  - @opengeni/core@0.20.15

## 0.16.15

### Patch Changes

- 69bc207: Keep Codex history canonical across subscriptions and providers, separate optional owner-designated Codex Apps authority from inference allocation, and fence Apps authorization through each remote request.
- Updated dependencies [69bc207]
- Updated dependencies [144fd9e]
- Updated dependencies [c0f8e40]
  - @opengeni/codex@0.2.11
  - @opengeni/core@0.20.14
  - @opengeni/db@0.27.10
  - @opengeni/runtime@0.18.13
  - @opengeni/contracts@0.38.3
  - @opengeni/config@0.10.13
  - @opengeni/documents@0.5.6
  - @opengeni/events@0.3.76
  - @opengeni/github@0.4.29
  - @opengeni/observability@0.4.16
  - @opengeni/storage@0.2.66

## 0.16.14

### Patch Changes

- Updated dependencies [8105c25]
  - @opengeni/runtime@0.18.12
  - @opengeni/core@0.20.13

## 0.16.13

### Patch Changes

- Updated dependencies [4502474]
- Updated dependencies [1ea5e62]
- Updated dependencies [ee79969]
  - @opengeni/contracts@0.38.2
  - @opengeni/core@0.20.12
  - @opengeni/db@0.27.9
  - @opengeni/runtime@0.18.11
  - @opengeni/config@0.10.12
  - @opengeni/documents@0.5.5
  - @opengeni/events@0.3.75
  - @opengeni/github@0.4.28
  - @opengeni/observability@0.4.15
  - @opengeni/storage@0.2.65

## 0.16.12

### Patch Changes

- dfa3aef: Preserve Steer priority through provider recovery and repair interrupted attempts durably.
- Updated dependencies [dfa3aef]
  - @opengeni/core@0.20.11
  - @opengeni/db@0.27.8
  - @opengeni/documents@0.5.4
  - @opengeni/events@0.3.74

## 0.16.11

### Patch Changes

- Updated dependencies [c29fd4c]
  - @opengeni/core@0.20.10
  - @opengeni/db@0.27.7
  - @opengeni/documents@0.5.3
  - @opengeni/events@0.3.73

## 0.16.10

### Patch Changes

- Updated dependencies [664c1d8]
  - @opengeni/core@0.20.9
  - @opengeni/db@0.27.6
  - @opengeni/runtime@0.18.10
  - @opengeni/documents@0.5.2
  - @opengeni/events@0.3.72

## 0.16.9

### Patch Changes

- Updated dependencies [c9d8b69]
  - @opengeni/contracts@0.38.1
  - @opengeni/db@0.27.5
  - @opengeni/config@0.10.11
  - @opengeni/core@0.20.8
  - @opengeni/documents@0.5.1
  - @opengeni/events@0.3.71
  - @opengeni/github@0.4.27
  - @opengeni/observability@0.4.14
  - @opengeni/runtime@0.18.9
  - @opengeni/storage@0.2.64

## 0.16.8

### Patch Changes

- Updated dependencies [b6e39fc]
- Updated dependencies [bef5920]
  - @opengeni/db@0.27.4
  - @opengeni/config@0.10.10
  - @opengeni/contracts@0.38.0
  - @opengeni/documents@0.5.0
  - @opengeni/core@0.20.7
  - @opengeni/events@0.3.70
  - @opengeni/github@0.4.26
  - @opengeni/runtime@0.18.8
  - @opengeni/storage@0.2.63
  - @opengeni/observability@0.4.13

## 0.16.7

### Patch Changes

- Updated dependencies [d5df927]
- Updated dependencies [4976e1c]
  - @opengeni/documents@0.4.1
  - @opengeni/core@0.20.6
  - @opengeni/db@0.27.3
  - @opengeni/runtime@0.18.7
  - @opengeni/events@0.3.69

## 0.16.6

### Patch Changes

- Updated dependencies [fd13ba9]
  - @opengeni/contracts@0.37.0
  - @opengeni/documents@0.4.0
  - @opengeni/config@0.10.9
  - @opengeni/core@0.20.5
  - @opengeni/db@0.27.2
  - @opengeni/events@0.3.68
  - @opengeni/github@0.4.25
  - @opengeni/observability@0.4.12
  - @opengeni/runtime@0.18.6
  - @opengeni/storage@0.2.62

## 0.16.5

### Patch Changes

- Updated dependencies [abe0de6]
  - @opengeni/config@0.10.8
  - @opengeni/contracts@0.36.1
  - @opengeni/core@0.20.4
  - @opengeni/db@0.27.1
  - @opengeni/documents@0.3.4
  - @opengeni/github@0.4.24
  - @opengeni/runtime@0.18.5
  - @opengeni/storage@0.2.61
  - @opengeni/events@0.3.67
  - @opengeni/observability@0.4.11

## 0.16.4

### Patch Changes

- Updated dependencies [00f7d3b]
  - @opengeni/contracts@0.36.0
  - @opengeni/db@0.27.0
  - @opengeni/config@0.10.7
  - @opengeni/core@0.20.3
  - @opengeni/documents@0.3.3
  - @opengeni/events@0.3.66
  - @opengeni/github@0.4.23
  - @opengeni/observability@0.4.10
  - @opengeni/runtime@0.18.4
  - @opengeni/storage@0.2.60

## 0.16.3

### Patch Changes

- Updated dependencies [b121e7c]
  - @opengeni/contracts@0.35.0
  - @opengeni/db@0.26.0
  - @opengeni/config@0.10.6
  - @opengeni/core@0.20.2
  - @opengeni/documents@0.3.2
  - @opengeni/events@0.3.65
  - @opengeni/github@0.4.22
  - @opengeni/observability@0.4.9
  - @opengeni/runtime@0.18.3
  - @opengeni/storage@0.2.59

## 0.16.2

### Patch Changes

- Updated dependencies [b83af7a]
  - @opengeni/contracts@0.34.0
  - @opengeni/db@0.25.0
  - @opengeni/config@0.10.5
  - @opengeni/core@0.20.1
  - @opengeni/documents@0.3.1
  - @opengeni/events@0.3.64
  - @opengeni/github@0.4.21
  - @opengeni/observability@0.4.8
  - @opengeni/runtime@0.18.2
  - @opengeni/storage@0.2.58

## 0.16.1

### Patch Changes

- d1f0c3d: Add immutable organization, workspace, and initiating-user personal authority to Documents and chunks; filter retrieval by exact account and authority before ranking; require exact account-admin authority for organization publication; and preserve authority through a drained API, worker, and indexing-workflow cutover.
- 088d7cb: Replay historical three-field document indexing workflows by resolving the immutable stored authority tuple under exact account and workspace RLS before parser, embedding, status, or chunk writes.
- 74bd3a5: Project image content and image-only tools from the model capability catalogue without mutating durable session history.
- Updated dependencies [d1f0c3d]
- Updated dependencies [1d0f2ae]
- Updated dependencies [088d7cb]
- Updated dependencies [74bd3a5]
- Updated dependencies [3e4842d]
  - @opengeni/contracts@0.33.0
  - @opengeni/documents@0.3.0
  - @opengeni/core@0.20.0
  - @opengeni/db@0.24.0
  - @opengeni/config@0.10.4
  - @opengeni/runtime@0.18.1
  - @opengeni/events@0.3.63
  - @opengeni/github@0.4.20
  - @opengeni/observability@0.4.7
  - @opengeni/storage@0.2.57

## 0.16.0

### Minor Changes

- e03397d: Freeze workspace instruction policies and structured preference descriptors at
  the accepted logical-turn boundary, add immutable per-session policy roles, and
  compose the resulting exact-attempt governance into agent and compaction prompts.

### Patch Changes

- 4f15920: Add an authorized, server-mediated connected-Codex GPT-Live V3 WebRTC SDP path with credential-safe negotiation and browser lifecycle helpers.
- Updated dependencies [13b961e]
- Updated dependencies [ecc4288]
- Updated dependencies [e03397d]
- Updated dependencies [4f15920]
- Updated dependencies [acfcf38]
- Updated dependencies [3baaebd]
  - @opengeni/contracts@0.32.0
  - @opengeni/core@0.19.0
  - @opengeni/db@0.23.0
  - @opengeni/runtime@0.18.0
  - @opengeni/codex@0.2.10
  - @opengeni/config@0.10.3
  - @opengeni/documents@0.2.72
  - @opengeni/events@0.3.62
  - @opengeni/github@0.4.19
  - @opengeni/observability@0.4.6
  - @opengeni/storage@0.2.56

## 0.15.2

### Patch Changes

- b4982fa: Pin DeepSeek V4 Flash and Kimi K3 to ordered, approved Vercel AI Gateway
  provider routes, meter managed usage from Gateway-reported cost, and preserve
  Kimi Responses tool continuity without exposing provider details in the UI.
- Updated dependencies [e62495f]
- Updated dependencies [b4982fa]
- Updated dependencies [b4982fa]
- Updated dependencies [70e6d56]
  - @opengeni/contracts@0.31.2
  - @opengeni/core@0.18.2
  - @opengeni/config@0.10.2
  - @opengeni/runtime@0.17.2
  - @opengeni/db@0.22.3
  - @opengeni/documents@0.2.71
  - @opengeni/events@0.3.61
  - @opengeni/github@0.4.18
  - @opengeni/observability@0.4.5
  - @opengeni/storage@0.2.55

## 0.15.1

### Patch Changes

- 9c4d73d: Add curated OpenGeni-credit and workspace-key Vercel AI Gateway model paths for
  DeepSeek V4 Flash and Kimi K3, including exact provider routing, cache-aware
  pricing and metering, Responses tool continuity, provider-blind catalog UX, and
  stable remote-compaction cache prefixes.
- Updated dependencies [9c4d73d]
  - @opengeni/config@0.10.1
  - @opengeni/contracts@0.31.1
  - @opengeni/core@0.18.1
  - @opengeni/db@0.22.2
  - @opengeni/runtime@0.17.1
  - @opengeni/documents@0.2.70
  - @opengeni/github@0.4.17
  - @opengeni/storage@0.2.54
  - @opengeni/events@0.3.60
  - @opengeni/observability@0.4.4

## 0.15.0

### Minor Changes

- 8b3e46f: Allow a digest-pinned capability-pack sandbox image to bind an immutable Modal image ID. OpenGeni now preserves the logical OCI digest on the lease, starts the provider-native image through `ModalImageSelector.fromId`, records the actual ID in the Modal session envelope, clears lower-precedence IDs when a rig overrides the image, and keeps catalog image metadata aligned with the runtime manifest.

### Patch Changes

- Updated dependencies [8b3e46f]
  - @opengeni/config@0.10.0
  - @opengeni/contracts@0.31.0
  - @opengeni/core@0.18.0
  - @opengeni/runtime@0.17.0
  - @opengeni/db@0.22.1
  - @opengeni/documents@0.2.69
  - @opengeni/github@0.4.16
  - @opengeni/storage@0.2.53
  - @opengeni/events@0.3.59
  - @opengeni/observability@0.4.3

## 0.14.3

### Patch Changes

- e07eb52: Enforce frozen Allow, Ask, and Block connector action policies before provider execution while persisting metadata-only approval, decision, and outcome evidence.
- Updated dependencies [e07eb52]
- Updated dependencies [c4a0031]
- Updated dependencies [4fcb6af]
  - @opengeni/db@0.22.0
  - @opengeni/runtime@0.16.3
  - @opengeni/core@0.17.3
  - @opengeni/documents@0.2.68
  - @opengeni/events@0.3.58

## 0.14.2

### Patch Changes

- Updated dependencies [6500589]
  - @opengeni/documents@0.2.67
  - @opengeni/core@0.17.2

## 0.14.1

### Patch Changes

- Updated dependencies [2321119]
  - @opengeni/contracts@0.30.0
  - @opengeni/db@0.21.0
  - @opengeni/config@0.9.3
  - @opengeni/core@0.17.1
  - @opengeni/documents@0.2.66
  - @opengeni/events@0.3.57
  - @opengeni/github@0.4.15
  - @opengeni/observability@0.4.2
  - @opengeni/runtime@0.16.2
  - @opengeni/storage@0.2.52

## 0.14.0

### Minor Changes

- dd71248: Make workspace-owned MCP OAuth connections the default, add explicit personal
  connection ownership, and preserve exact delegated personal authority across
  turns, child sessions, goals, schedules, retries, and recovery with safe
  tool-level degradation when a personal connection is unavailable.

### Patch Changes

- Updated dependencies [f4fa05c]
- Updated dependencies [dd71248]
- Updated dependencies [03ed7eb]
  - @opengeni/runtime@0.16.1
  - @opengeni/contracts@0.29.0
  - @opengeni/core@0.17.0
  - @opengeni/db@0.20.0
  - @opengeni/config@0.9.2
  - @opengeni/documents@0.2.65
  - @opengeni/events@0.3.56
  - @opengeni/github@0.4.14
  - @opengeni/observability@0.4.1
  - @opengeni/storage@0.2.51

## 0.13.11

### Patch Changes

- Updated dependencies [38ba6bc]
  - @opengeni/observability@0.4.0
  - @opengeni/runtime@0.16.0
  - @opengeni/core@0.16.3

## 0.13.10

### Patch Changes

- 0206eb6: Pass pack- and rig-resolved sandbox image settings into eager and lazy provider creation.
- Updated dependencies [1a2d41f]
  - @opengeni/db@0.19.0
  - @opengeni/core@0.16.2
  - @opengeni/documents@0.2.64
  - @opengeni/events@0.3.55

## 0.13.9

### Patch Changes

- Updated dependencies [659b3ff]
  - @opengeni/contracts@0.28.1
  - @opengeni/db@0.18.1
  - @opengeni/config@0.9.1
  - @opengeni/core@0.16.1
  - @opengeni/documents@0.2.63
  - @opengeni/events@0.3.54
  - @opengeni/github@0.4.13
  - @opengeni/runtime@0.15.3
  - @opengeni/storage@0.2.50

## 0.13.8

### Patch Changes

- Updated dependencies [d4d8960]
- Updated dependencies [ec0bc02]
- Updated dependencies [3b8d653]
- Updated dependencies [5a4c559]
  - @opengeni/contracts@0.28.0
  - @opengeni/db@0.18.0
  - @opengeni/config@0.9.0
  - @opengeni/runtime@0.15.2
  - @opengeni/core@0.16.0
  - @opengeni/documents@0.2.62
  - @opengeni/events@0.3.53
  - @opengeni/github@0.4.12
  - @opengeni/storage@0.2.49

## 0.13.7

### Patch Changes

- Updated dependencies [8243ffe]
  - @opengeni/config@0.8.1
  - @opengeni/core@0.15.1
  - @opengeni/db@0.17.1
  - @opengeni/documents@0.2.61
  - @opengeni/github@0.4.11
  - @opengeni/runtime@0.15.1
  - @opengeni/storage@0.2.48
  - @opengeni/events@0.3.52

## 0.13.6

### Patch Changes

- Updated dependencies [dcc35c5]
- Updated dependencies [1ec9912]
  - @opengeni/config@0.8.0
  - @opengeni/contracts@0.27.0
  - @opengeni/core@0.15.0
  - @opengeni/db@0.17.0
  - @opengeni/runtime@0.15.0
  - @opengeni/documents@0.2.60
  - @opengeni/github@0.4.10
  - @opengeni/storage@0.2.47
  - @opengeni/events@0.3.51

## 0.13.5

### Patch Changes

- Updated dependencies [cb4d78d]
  - @opengeni/runtime@0.14.16
  - @opengeni/core@0.14.4

## 0.13.4

### Patch Changes

- Updated dependencies [c52acc0]
  - @opengeni/codex@0.2.9
  - @opengeni/config@0.7.22
  - @opengeni/contracts@0.26.1
  - @opengeni/core@0.14.3
  - @opengeni/db@0.16.2
  - @opengeni/runtime@0.14.15
  - @opengeni/documents@0.2.59
  - @opengeni/github@0.4.9
  - @opengeni/storage@0.2.46
  - @opengeni/events@0.3.50

## 0.13.3

### Patch Changes

- Updated dependencies [11cdf20]
  - @opengeni/runtime@0.14.14
  - @opengeni/core@0.14.2

## 0.13.2

### Patch Changes

- 472b4d1: Reopen turn-end workspace capture through an exact-instance, non-owning sandbox read handle and allow a production-realistic capture deadline.

## 0.13.1

### Patch Changes

- 02fb98c: Reconcile expired draining sandboxes after their exact provider instance has disappeared.
- Updated dependencies [02fb98c]
  - @opengeni/db@0.16.1
  - @opengeni/core@0.14.1
  - @opengeni/documents@0.2.58
  - @opengeni/events@0.3.49

## 0.13.0

### Minor Changes

- f413e6c: Add real Workspace Insights: durable `model_call_facts` after authoritative
  `agent.model.usage`, a `workspace:admin` insights API over usage_events + facts +
  live joins, SDK client, and a web console that drops mock rollups for honest
  UTC credit/token/cache/warm/caps reporting.

### Patch Changes

- Updated dependencies [b5175a8]
- Updated dependencies [f413e6c]
  - @opengeni/db@0.16.0
  - @opengeni/contracts@0.26.0
  - @opengeni/core@0.14.0
  - @opengeni/documents@0.2.57
  - @opengeni/events@0.3.48
  - @opengeni/config@0.7.21
  - @opengeni/github@0.4.8
  - @opengeni/runtime@0.14.13
  - @opengeni/storage@0.2.45

## 0.12.21

### Patch Changes

- 42428a2: Add per-session Codex remote compaction v2 (`remote_v2` / `portable`), with UI landmarks, Codex-only model locking, and opaque token accounting aligned to Codex CLI.
- 7b65614: Keep over-limit viewer-only sandboxes drained until a fresh serialized balance
  or monthly-cap evaluation clears a durable workspace admission gate. Viewer
  reattach can no longer re-arm a draining box or spawn a cold successor, while a
  turn-held sandbox remains viewable.
- Updated dependencies [0199108]
- Updated dependencies [42428a2]
- Updated dependencies [7b65614]
- Updated dependencies [b2e975f]
- Updated dependencies [9f3b931]
  - @opengeni/contracts@0.25.0
  - @opengeni/core@0.13.10
  - @opengeni/db@0.15.6
  - @opengeni/runtime@0.14.12
  - @opengeni/config@0.7.20
  - @opengeni/github@0.4.7
  - @opengeni/storage@0.2.44
  - @opengeni/documents@0.2.56
  - @opengeni/events@0.3.47

## 0.12.20

### Patch Changes

- 710b081: Keep sessions usable when a previously selected MCP capability is disconnected or removed. Unavailable historical refs remain visible in effective policy but are omitted from executable tools, and the agent receives a bounded turn-level warning not to claim access to the missing source.
- b7df541: Prevent provider-native checkpoint capture from racing sandbox operations while
  the provider has paused the source box. Capture now owns a durable
  lease/epoch/instance/generation claim, blocks new holders and mutations, drains
  provider-local reads before entering the exclusive snapshot call, and retains
  ownership through late provider settlement and exact stale-claim recovery.
  Modal's typed completed-exec stdin race is also normalized into a side-effect-free
  terminal poll, so an exec that exits between local lookup and the provider write
  settles its retained process instead of failing the enclosing turn.
- Updated dependencies [710b081]
- Updated dependencies [b7df541]
  - @opengeni/core@0.13.9
  - @opengeni/contracts@0.24.3
  - @opengeni/config@0.7.19
  - @opengeni/db@0.15.5
  - @opengeni/runtime@0.14.11
  - @opengeni/documents@0.2.55
  - @opengeni/events@0.3.46
  - @opengeni/github@0.4.6
  - @opengeni/storage@0.2.43

## 0.12.19

### Patch Changes

- Updated dependencies [84fb671]
- Updated dependencies [96eb64b]
  - @opengeni/db@0.15.4
  - @opengeni/config@0.7.18
  - @opengeni/contracts@0.24.2
  - @opengeni/github@0.4.5
  - @opengeni/runtime@0.14.10
  - @opengeni/storage@0.2.42
  - @opengeni/core@0.13.8
  - @opengeni/documents@0.2.54
  - @opengeni/events@0.3.45

## 0.12.18

### Patch Changes

- 510eae3: Keep restored Modal checkpoints valid across live workspace writes, serialize
  lease reaping with concurrent acquisition, and rotate image or rig changes
  through durable checkpoint capture instead of discarding provider ownership.
- Updated dependencies [510eae3]
  - @opengeni/db@0.15.3
  - @opengeni/core@0.13.7
  - @opengeni/documents@0.2.53
  - @opengeni/events@0.3.44

## 0.12.17

### Patch Changes

- 3450ee5: Estimate typed images as bounded native media only after validating PNG IHDR CRCs, preserve exact model-history prefixes across requests, and fail closed for computer use whenever hosted or structured-image transport is omitted or unproven so screenshots cannot become base64 function text.
- Updated dependencies [3450ee5]
- Updated dependencies [ddff8db]
- Updated dependencies [0a9a6eb]
  - @opengeni/runtime@0.14.9
  - @opengeni/contracts@0.24.1
  - @opengeni/db@0.15.2
  - @opengeni/documents@0.2.52
  - @opengeni/config@0.7.17
  - @opengeni/storage@0.2.41
  - @opengeni/core@0.13.6
  - @opengeni/events@0.3.43
  - @opengeni/github@0.4.4

## 0.12.16

### Patch Changes

- 6d167f4: Recover exact Codex encrypted-artifact rejections without deleting durable conversation truth, and make maintenance migration protocol activation part of the canonical migration transaction.
- Updated dependencies [6d167f4]
  - @opengeni/codex@0.2.8
  - @opengeni/db@0.15.1
  - @opengeni/config@0.7.16
  - @opengeni/core@0.13.5
  - @opengeni/runtime@0.14.8
  - @opengeni/documents@0.2.51
  - @opengeni/events@0.3.42
  - @opengeni/github@0.4.3
  - @opengeni/storage@0.2.40

## 0.12.15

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
  - @opengeni/config@0.7.15
  - @opengeni/contracts@0.24.0
  - @opengeni/db@0.15.0
  - @opengeni/runtime@0.14.7
  - @opengeni/core@0.13.4
  - @opengeni/documents@0.2.50
  - @opengeni/github@0.4.2
  - @opengeni/storage@0.2.39
  - @opengeni/events@0.3.41

## 0.12.14

### Patch Changes

- 821f664: Seed shared session-event cursors from loaded history to prevent historical replay storms, and preserve the MCP SDK's exact request-timeout classification through safe transport-error sanitization.
- Updated dependencies [848287f]
- Updated dependencies [2a7900f]
- Updated dependencies [821f664]
  - @opengeni/db@0.14.7
  - @opengeni/runtime@0.14.6
  - @opengeni/core@0.13.3
  - @opengeni/documents@0.2.49
  - @opengeni/events@0.3.40

## 0.12.13

### Patch Changes

- Updated dependencies [2aca964]
  - @opengeni/db@0.14.6
  - @opengeni/core@0.13.2
  - @opengeni/documents@0.2.48
  - @opengeni/events@0.3.39

## 0.12.12

### Patch Changes

- Updated dependencies [ad0bdc3]
  - @opengeni/contracts@0.23.1
  - @opengeni/db@0.14.5
  - @opengeni/config@0.7.14
  - @opengeni/core@0.13.1
  - @opengeni/documents@0.2.47
  - @opengeni/events@0.3.38
  - @opengeni/github@0.4.1
  - @opengeni/runtime@0.14.5
  - @opengeni/storage@0.2.38

## 0.12.11

### Patch Changes

- 1973d2a: Treat provider-native web search as an always-on runtime capability whenever
  the selected provider supports it. Session MCP selection no longer disables
  native search.
- 8478e60: Default workspace-tracking sessions to every configured MCP server while
  preserving exact explicit API allow-lists. Keep OpenGeni's internal carrier and
  default-on Files surface out of the web picker's visible choices and counts.
  Settle provider-native web searches from their own terminal status, render each
  web action truthfully, keep completed searches before the answer they informed,
  and hide unresolved private citation handles from the human timeline.
- Updated dependencies [ea38a4c]
- Updated dependencies [39b1b84]
- Updated dependencies [1973d2a]
- Updated dependencies [bcb50cf]
- Updated dependencies [8478e60]
  - @opengeni/db@0.14.4
  - @opengeni/runtime@0.14.4
  - @opengeni/core@0.13.0
  - @opengeni/documents@0.2.46
  - @opengeni/events@0.3.37

## 0.12.10

### Patch Changes

- Updated dependencies [33dc88f]
- Updated dependencies [36451c6]
  - @opengeni/contracts@0.23.0
  - @opengeni/github@0.4.0
  - @opengeni/config@0.7.13
  - @opengeni/runtime@0.14.3
  - @opengeni/core@0.12.10
  - @opengeni/db@0.14.3
  - @opengeni/documents@0.2.45
  - @opengeni/events@0.3.36
  - @opengeni/storage@0.2.37

## 0.12.9

### Patch Changes

- 1c4018e: Replace one-turn tool overrides with one durable session tool policy, expose
  OpenGeni-native tools in the same selection, default available tools on, and
  render delivered machine inputs as compact typed timeline updates instead of
  raw protocol JSON.
- Updated dependencies [47a0927]
- Updated dependencies [1c4018e]
  - @opengeni/core@0.12.9
  - @opengeni/config@0.7.12
  - @opengeni/contracts@0.22.1
  - @opengeni/db@0.14.2
  - @opengeni/documents@0.2.44
  - @opengeni/github@0.3.24
  - @opengeni/runtime@0.14.2
  - @opengeni/storage@0.2.36
  - @opengeni/events@0.3.35

## 0.12.8

### Patch Changes

- Updated dependencies [6908a7a]
  - @opengeni/db@0.14.1
  - @opengeni/core@0.12.8
  - @opengeni/documents@0.2.43
  - @opengeni/events@0.3.34

## 0.12.7

### Patch Changes

- f2eebc8: Route Codex Apps through the durable per-session MCP tool policy so exact
  allowlists cannot be widened by a runtime credential overlay.
- Updated dependencies [f2eebc8]
  - @opengeni/core@0.12.7

## 0.12.6

### Patch Changes

- b2e23f3: Resolve Connected Machine Toolspace token files against the machine user's real
  home directory instead of the selfhosted capability root.
- dfc3235: Separate first-party MCP authorization from exact per-session tool visibility, add fail-closed registration policy, and isolate file download URLs on the files MCP surface.
- Updated dependencies [29ad09b]
- Updated dependencies [b2e23f3]
- Updated dependencies [dfc3235]
  - @opengeni/contracts@0.22.0
  - @opengeni/db@0.14.0
  - @opengeni/runtime@0.14.1
  - @opengeni/config@0.7.11
  - @opengeni/core@0.12.6
  - @opengeni/documents@0.2.42
  - @opengeni/events@0.3.33
  - @opengeni/github@0.3.23
  - @opengeni/storage@0.2.35

## 0.12.5

### Patch Changes

- 519d93c: Add validated inline per-session skills and discover skills directly from already-materialized repository resources.
- Updated dependencies [519d93c]
- Updated dependencies [7b962a6]
  - @opengeni/contracts@0.21.0
  - @opengeni/runtime@0.14.0
  - @opengeni/config@0.7.10
  - @opengeni/core@0.12.5
  - @opengeni/db@0.13.4
  - @opengeni/documents@0.2.41
  - @opengeni/events@0.3.32
  - @opengeni/github@0.3.22
  - @opengeni/storage@0.2.34

## 0.12.4

### Patch Changes

- 110bb77: Enforce exact-subject ownership for personal OAuth capabilities and add secure direct OAuth installation for the separate workspace OpenGeni Slack bot.
- Updated dependencies [110bb77]
  - @opengeni/config@0.7.9
  - @opengeni/contracts@0.20.2
  - @opengeni/core@0.12.4
  - @opengeni/db@0.13.3
  - @opengeni/runtime@0.13.14
  - @opengeni/documents@0.2.40
  - @opengeni/github@0.3.21
  - @opengeni/storage@0.2.33
  - @opengeni/events@0.3.31

## 0.12.3

### Patch Changes

- Updated dependencies [8b8545e]
  - @opengeni/db@0.13.2
  - @opengeni/core@0.12.3
  - @opengeni/documents@0.2.39
  - @opengeni/events@0.3.30

## 0.12.2

### Patch Changes

- f92af07: Remove Bun-global dependencies from the worker turn path and Docker network attachment so embedded workers run identically in Node and Bun.
- Updated dependencies [f92af07]
  - @opengeni/runtime@0.13.13
  - @opengeni/core@0.12.2

## 0.12.1

### Patch Changes

- ffd246c: Keep workspace-capture Git status, diffs, and untracked files below provider retained-output limits, and publish an explicit degraded revision instead of an authoritative empty diff when repository reads fail.
- Updated dependencies [ffd246c]
  - @opengeni/contracts@0.20.1
  - @opengeni/runtime@0.13.12
  - @opengeni/config@0.7.8
  - @opengeni/core@0.12.1
  - @opengeni/db@0.13.1
  - @opengeni/documents@0.2.38
  - @opengeni/events@0.3.29
  - @opengeni/github@0.3.20
  - @opengeni/storage@0.2.32

## 0.12.0

### Minor Changes

- 5511c24: Add a secure workspace-shared OpenGeni Slack bot connection with schema-backed verified-install eligibility, immutable team/bot identity across reinstall, idempotent post-operation convergence, exact scope validation, first-party channel/history/user/post tools, explicit scheduled-task routing and rebinding, and install/reinstall/recovery UI and documentation.

### Patch Changes

- 9326255: Let a single-machine turn worker adapt activity concurrency to whole-system CPU
  and memory targets while preserving fixed per-worker concurrency elsewhere.
- Updated dependencies [06a5801]
- Updated dependencies [9326255]
- Updated dependencies [fd764e0]
- Updated dependencies [5511c24]
  - @opengeni/contracts@0.20.0
  - @opengeni/db@0.13.0
  - @opengeni/config@0.7.7
  - @opengeni/core@0.12.0
  - @opengeni/documents@0.2.37
  - @opengeni/events@0.3.28
  - @opengeni/github@0.3.19
  - @opengeni/runtime@0.13.11
  - @opengeni/storage@0.2.31

## 0.11.8

### Patch Changes

- Updated dependencies [9a8f793]
- Updated dependencies [c135339]
- Updated dependencies [543bb26]
- Updated dependencies [8356146]
  - @opengeni/contracts@0.19.4
  - @opengeni/db@0.12.6
  - @opengeni/github@0.3.18
  - @opengeni/core@0.11.8
  - @opengeni/runtime@0.13.10
  - @opengeni/config@0.7.6
  - @opengeni/documents@0.2.36
  - @opengeni/events@0.3.27
  - @opengeni/storage@0.2.30

## 0.11.7

### Patch Changes

- Updated dependencies [a0f2442]
  - @opengeni/contracts@0.19.3
  - @opengeni/config@0.7.5
  - @opengeni/core@0.11.7
  - @opengeni/db@0.12.5
  - @opengeni/documents@0.2.35
  - @opengeni/events@0.3.26
  - @opengeni/github@0.3.17
  - @opengeni/runtime@0.13.9
  - @opengeni/storage@0.2.29

## 0.11.6

### Patch Changes

- 85cb323: Restore provider-native web search for workspace-default Codex sessions while preserving explicit
  tool narrowing, child policy ceilings, version-fenced policy adoption, and structured URL citations.
- Updated dependencies [85cb323]
  - @opengeni/config@0.7.4
  - @opengeni/contracts@0.19.2
  - @opengeni/core@0.11.6
  - @opengeni/db@0.12.4
  - @opengeni/documents@0.2.34
  - @opengeni/github@0.3.16
  - @opengeni/runtime@0.13.8
  - @opengeni/storage@0.2.28
  - @opengeni/events@0.3.25

## 0.11.5

### Patch Changes

- bc6c535: Retry transient sandbox archive restore failures through both lazy provisioning and concurrent warmup waiters.
- 1386679: Make context compaction provider-portable with Codex-compatible plaintext checkpoints, drop
  foreign account-bound reasoning during subscription rotation, and preserve the exact logical turn
  through durable all-subscriptions-exhausted capacity waits.
- de20184: Redact known runtime credentials and recognized authorization, cookie, signed
  URL, assignment, and provider-token shapes before model calls, durable session
  history, events, logs, and telemetry. Disable credential-bearing shell xtrace
  and raw Agents SDK model, tool, and MCP transport payload logging.
- 41f37ee: Classify the platform's generic pre-model upstream connectivity failure as a typed, retryable same-turn recovery instead of terminating fresh no-rig sessions.
- Updated dependencies [1386679]
- Updated dependencies [b7290a3]
- Updated dependencies [dcde939]
- Updated dependencies [5685f32]
- Updated dependencies [de20184]
  - @opengeni/db@0.12.3
  - @opengeni/runtime@0.13.7
  - @opengeni/config@0.7.3
  - @opengeni/contracts@0.19.1
  - @opengeni/core@0.11.5
  - @opengeni/documents@0.2.33
  - @opengeni/events@0.3.24
  - @opengeni/github@0.3.15
  - @opengeni/storage@0.2.27

## 0.11.4

### Patch Changes

- 7c6aa7c: Keep Codex connected-app MCP tools disabled by default behind the independent
  `OPENGENI_CODEX_CONNECTED_APPS_ENABLED` deployment switch.
- Updated dependencies [7c6aa7c]
  - @opengeni/config@0.7.2
  - @opengeni/db@0.12.2
  - @opengeni/core@0.11.4
  - @opengeni/documents@0.2.32
  - @opengeni/github@0.3.14
  - @opengeni/runtime@0.13.6
  - @opengeni/storage@0.2.26
  - @opengeni/events@0.3.23

## 0.11.3

### Patch Changes

- Updated dependencies [d03ee4b]
  - @opengeni/runtime@0.13.5
  - @opengeni/core@0.11.3

## 0.11.2

### Patch Changes

- Updated dependencies [55c6559]
- Updated dependencies [ac20b93]
  - @opengeni/config@0.7.1
  - @opengeni/runtime@0.13.4
  - @opengeni/core@0.11.2
  - @opengeni/db@0.12.1
  - @opengeni/documents@0.2.31
  - @opengeni/github@0.3.13
  - @opengeni/storage@0.2.25
  - @opengeni/events@0.3.22

## 0.11.1

### Patch Changes

- Updated dependencies [43e3503]
  - @opengeni/runtime@0.13.3
  - @opengeni/core@0.11.1

## 0.11.0

### Minor Changes

- 46bac05: Enforce a configurable inclusive nested-agent depth at the transactional
  session-creation boundary with a server default of three. Persist immutable
  lineage and policy snapshots, and return idempotent typed denial evidence without
  creating run, workflow, sandbox, usage, or billing artifacts.

### Patch Changes

- c549ed8: Persist and transactionally materialize revisioned active-goal continuation
  obligations, recover their Temporal delivery without human input or model
  polling, preserve authoritative human/Steer ordering, and expose truthful
  scheduled, running, blocked, and invariant-broken continuation state to clients.
  Make agent goal updates revisioned, attempt-recoverable commands so ambiguous
  commit responses reconcile without duplicate mutation or stale overwrites.
- 7736781: Project supported ready file attachments with verified size and canonical SHA-256 metadata into typed image and file content for Responses model turns while preserving the sandbox-path fallback and durable history invariants.
- 5b57a2d: Make provisioned-sandbox recovery truthful and atomic. Provider existence,
  lease liveness, route attachment, archive availability, restore progress,
  verified workspace readiness, and epochs are exposed separately; attach/swap
  must certify readiness. Definitive provider loss is exact-instance fenced,
  concurrent observers receive typed recovery/superseded outcomes, and ambiguous
  operations are never replayed. Rematerialization selects one verified archive
  revision under the lease lock, verifies archive bytes and restored tree contents,
  and fails closed as degraded or unrecoverable instead of publishing a partial,
  mixed, previous, or clean fallback workspace.

  Unify every persistable workspace mutation under durable turn, API-direct, or
  retained-process authority. Direct requests use exact request UUID holders;
  yielded processes retain their parent admission and exact pinned provider/route
  identity until durable exit/loss settlement. Direct/process authority blocks
  archive capture, process stdin receives a distinct mutation admission, and PTY
  control cannot be rerouted by active-pointer movement.

  Make terminal execution physically synchronous: `terminalExec` always returns a
  numeric `exitCode` with `running: false`, and timeout/error paths return only
  after exact process-group absence and retained settlement. Interactive PTYs open
  only after durable promotion, close only on exact terminal proof, and report
  provider loss truthfully.

  Activate the generation/process schema through maintenance migration 0117. All
  old API/control/turn writers must stop before the one-way cutover and may not
  restart afterward; archive completeness requires the exact closed generation.

- Updated dependencies [c549ed8]
- Updated dependencies [46bac05]
- Updated dependencies [860de22]
- Updated dependencies [5b57a2d]
  - @opengeni/contracts@0.19.0
  - @opengeni/db@0.12.0
  - @opengeni/config@0.7.0
  - @opengeni/core@0.11.0
  - @opengeni/runtime@0.13.2
  - @opengeni/documents@0.2.30
  - @opengeni/events@0.3.21
  - @opengeni/github@0.3.12
  - @opengeni/storage@0.2.24

## 0.10.9

### Patch Changes

- 744a93d: Add default-off, bounded adaptive Codex fleet decision telemetry with strict deterministic replay, cache-aware and work-conserving policy simulation, secret-safe event/UI observability, and independent future policy gates.
- b32938f: Preserve the resolved model tool-output policy across pending-call recovery so
  ordinary and recovered conversation history use one byte-identical bound.
- Updated dependencies [744a93d]
- Updated dependencies [0ed0f01]
- Updated dependencies [b32938f]
  - @opengeni/config@0.6.10
  - @opengeni/contracts@0.18.1
  - @opengeni/db@0.11.0
  - @opengeni/core@0.10.1
  - @opengeni/documents@0.2.29
  - @opengeni/github@0.3.11
  - @opengeni/runtime@0.13.1
  - @opengeni/storage@0.2.23
  - @opengeni/events@0.3.20

## 0.10.8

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

- bdd531c: Make Codex subscription response timeouts recoverable without blindly replaying partially observed model work. The transport now assigns a durable request identity, records attempt-fenced start/headers/first-byte/terminal metadata, enforces explicit headers, stream-idle, and whole-request deadlines, and retries once only before any response is observed. Exhausted or partial-stream timeouts retain a typed failure class and return the durable session to its existing retryable recovery path instead of hard-failing it with the opaque OpenAI SDK `Request timed out.` error. External cancellation remains authoritative, the SDK retry budget remains disabled, and Codex subscription turns keep their existing zero-credit billing path.
- Updated dependencies [0d60720]
- Updated dependencies [bdd531c]
  - @opengeni/config@0.6.9
  - @opengeni/contracts@0.18.0
  - @opengeni/core@0.10.0
  - @opengeni/db@0.10.7
  - @opengeni/runtime@0.13.0
  - @opengeni/codex@0.2.7
  - @opengeni/documents@0.2.28
  - @opengeni/github@0.3.10
  - @opengeni/storage@0.2.22
  - @opengeni/events@0.3.19

## 0.10.7

### Patch Changes

- Updated dependencies [524599e]
  - @opengeni/config@0.6.8
  - @opengeni/contracts@0.17.3
  - @opengeni/core@0.9.7
  - @opengeni/db@0.10.6
  - @opengeni/runtime@0.12.6
  - @opengeni/documents@0.2.27
  - @opengeni/github@0.3.9
  - @opengeni/storage@0.2.21
  - @opengeni/events@0.3.18

## 0.10.6

### Patch Changes

- 229902b: Add trustworthy per-subscription Codex quota/reset-credit overview and allocator OCC controls, plus an owning-human managed-cookie-only reset redemption flow with durable ambiguity-safe provider idempotency.
- Updated dependencies [229902b]
  - @opengeni/codex@0.2.6
  - @opengeni/db@0.10.5
  - @opengeni/core@0.9.6
  - @opengeni/config@0.6.7
  - @opengeni/runtime@0.12.5
  - @opengeni/documents@0.2.26
  - @opengeni/events@0.3.17
  - @opengeni/github@0.3.8
  - @opengeni/storage@0.2.20

## 0.10.5

### Patch Changes

- cb188f9: Protect clean rig verification sandboxes with canonical exact-instance leases, make Modal orphan termination revalidate durable ownership immediately before deletion, and add a default-off two-phase rollout flag.
- Updated dependencies [4966649]
- Updated dependencies [cb188f9]
  - @opengeni/contracts@0.17.2
  - @opengeni/db@0.10.4
  - @opengeni/config@0.6.6
  - @opengeni/runtime@0.12.4
  - @opengeni/core@0.9.5
  - @opengeni/documents@0.2.25
  - @opengeni/events@0.3.16
  - @opengeni/github@0.3.7
  - @opengeni/storage@0.2.19

## 0.10.4

### Patch Changes

- 4e16410: Preserve provider-reported prompt-cache writes through source-key-authoritative production usage paths, deduplicate mirrored and retried terminal responses before response-scoped side effects, derive billing and context totals from canonical input/output and complete SDK request aggregates, distinguish unknown cache reads from real zeros with call-traffic-aware availability alerting, and reject inconsistent or unsafe token values before billing or metrics.
- Updated dependencies [2174006]
- Updated dependencies [4e16410]
  - @opengeni/runtime@0.12.3
  - @opengeni/core@0.9.4

## 0.10.3

### Patch Changes

- Updated dependencies [495c62c]
  - @opengeni/db@0.10.3
  - @opengeni/core@0.9.3
  - @opengeni/documents@0.2.24
  - @opengeni/events@0.3.15

## 0.10.2

### Patch Changes

- Updated dependencies [ff23da5]
  - @opengeni/contracts@0.17.1
  - @opengeni/db@0.10.2
  - @opengeni/events@0.3.14
  - @opengeni/storage@0.2.18
  - @opengeni/config@0.6.5
  - @opengeni/core@0.9.2
  - @opengeni/documents@0.2.23
  - @opengeni/github@0.3.6
  - @opengeni/runtime@0.12.2

## 0.10.1

### Patch Changes

- Updated dependencies [eed3438]
  - @opengeni/db@0.10.1
  - @opengeni/core@0.9.1
  - @opengeni/documents@0.2.22
  - @opengeni/events@0.3.13

## 0.10.0

### Minor Changes

- d1dee7a: Let embedding hosts read and update an existing session MCP server's approval
  policy through the public API, SDK, and React session hook. Each claimed
  attempt freezes its policy under the session lock, so updates affect the next
  attempt without reinterpreting work already running; model MCP and
  Toolspace/Code Mode consume the same exact snapshot. Toolspace tokens and
  side-effect receipts bind every proxied call to the exact active attempt, so
  Pause, Steer, recovery, and late outputs preserve one authoritative owner.

### Patch Changes

- Updated dependencies [d1dee7a]
  - @opengeni/contracts@0.17.0
  - @opengeni/config@0.6.4
  - @opengeni/core@0.9.0
  - @opengeni/db@0.10.0
  - @opengeni/documents@0.2.21
  - @opengeni/events@0.3.12
  - @opengeni/github@0.3.5
  - @opengeni/runtime@0.12.1
  - @opengeni/storage@0.2.17

## 0.9.0

### Minor Changes

- b9cec61: Let embedding hosts return exact HTTPS smart-Git broker transports for repository
  bindings whose provider credentials cannot be contained to the selected
  repositories. Keep broker bearers off manifests, Git configuration, repository
  metadata, and provider CLIs; renew bearers independently without changing the
  admitted route set.

### Patch Changes

- Updated dependencies [b9cec61]
- Updated dependencies [c978676]
  - @opengeni/contracts@0.16.0
  - @opengeni/runtime@0.12.0
  - @opengeni/config@0.6.3
  - @opengeni/core@0.8.1
  - @opengeni/db@0.9.4
  - @opengeni/documents@0.2.20
  - @opengeni/events@0.3.11
  - @opengeni/github@0.3.4
  - @opengeni/storage@0.2.16

## 0.8.3

### Patch Changes

- Updated dependencies [9f84cc9]
  - @opengeni/contracts@0.15.0
  - @opengeni/core@0.8.0
  - @opengeni/db@0.9.3
  - @opengeni/runtime@0.11.0
  - @opengeni/config@0.6.2
  - @opengeni/documents@0.2.19
  - @opengeni/events@0.3.10
  - @opengeni/github@0.3.3
  - @opengeni/storage@0.2.15

## 0.8.2

### Patch Changes

- Updated dependencies [136227e]
- Updated dependencies [3aee519]
  - @opengeni/contracts@0.14.0
  - @opengeni/core@0.7.0
  - @opengeni/runtime@0.10.0
  - @opengeni/config@0.6.1
  - @opengeni/db@0.9.2
  - @opengeni/documents@0.2.18
  - @opengeni/events@0.3.9
  - @opengeni/github@0.3.2
  - @opengeni/storage@0.2.14

## 0.8.1

### Patch Changes

- Updated dependencies [1f0ed18]
- Updated dependencies [00e1cdc]
  - @opengeni/core@0.6.1
  - @opengeni/db@0.9.1
  - @opengeni/documents@0.2.17
  - @opengeni/events@0.3.8

## 0.8.0

### Minor Changes

- 32011f1: Add an optional durable host event and usage export for embedded deployments: source-transactional bounded snapshots, immutable turn attribution and session-root lineage, named at-least-once checkpoints, multi-replica leases, replay and retention controls, explicit poison-record disposition, an isolated exporter database role, and a worker delivery pump. Standalone deployments keep capture disabled until a host registers a sink.
- 7d9717a: Ship a release-coherent pre-bundled Temporal workflow artifact and expose a
  role-aware embedded worker lifecycle with health, readiness, metrics, internal
  schedule ownership, and graceful drain. Installed hosts no longer relocate raw
  workflow TypeScript out of `node_modules`.

  Existing lower-level `createOpenGeniWorker` callers should remove copied-source
  `workflowsPath` configuration. Installed control workers use the packaged
  artifact automatically; an explicitly version-bound artifact may be supplied as
  `workflowBundle`. Turn workers reject that control-only override.

- a11a7fc: Support mixed GitHub, GitLab, and Azure DevOps repositories—including multiple
  accounts or installations for one provider—in a single session through bounded,
  host-opaque credential bindings and optional read/write access intent.

  Validate binding/provider/host echoes before token injection, isolate tokens in
  hashed binding files, select Git credentials by remote path, fail provider CLIs
  closed on ambiguous bindings, and renew each binding independently while keeping
  legacy one-binding-per-provider request and file aliases compatible.

- dda6398: Add durable structured human-input tool calls with exact-turn ownership,
  answer/skip/expiry/cancellation outcomes, restart-safe Temporal resumption,
  authorized API and SDK methods, and headless plus styled React embed surfaces.
- 736f4fe: Persist and expose one immutable subject-or-service initiator for every accepted turn, including creator-safe idempotent repair, queue-edit preservation, exact live-attempt fencing for agent-created sessions, signed agent inheritance, causally dominant Agent Steer attribution, explicit service producers, rolling legacy backfill, and database-enforced immutability.
  Bounded agent provenance now retains its first causal hop together with the
  newest hops, so deep child chains do not discard their root authority when the
  middle of the audit path is truncated.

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

- 3983021: Bind every host Git credential request to immutable session, root-session, turn,
  attempt, execution-generation, and initiator authority. The worker fails closed
  when a host broker is configured without that authority and preserves the same
  authority across identity resolution, lazy provisioning, and proactive renewal.
- 4401ce7: Add a scope-checked host MCP credential resolver to the public embedding port and use it consistently for model-visible MCP tools and Toolspace/Code Mode while preserving the standalone connection broker as the default. Requests carry both the immediate session and its workspace-scoped lineage root so embedded hosts can authorize child sessions through one durable root binding. Provider-neutral bindings now carry a provider family, provider host, opaque host binding id, and exact selected-repository set; successful credentials must echo the complete binding before headers are accepted. Incompatible endpoint authentication and unenforceable resource containment surface as explicit unavailable states instead of starting a duplicate OpenGeni provider connection.
- c389adc: Add a provider-neutral host run-credential port with frozen turn/session lineage,
  off-manifest environment and file generations, proactive renewal, attempt-safe
  cleanup with bounded generation retention, output redaction hints, and structured
  reconnect UI support. Hosts can explicitly opt a frozen target out, and the
  POSIX materializer supports both Linux `flock` and a portable directory-lock
  fallback with cross-platform base64 decoding.
- 3ce795b: Route Toolspace token seeding, renewal, agent commands, and Channel-A terminal
  commands through deterministic per-session files when several sessions share a
  sandbox group. Preserve the box manifest's stable legacy pointer for warm-box
  compatibility, remove any legacy bearer during seeding, and prevent the
  group-global ttyd process from inheriting session-bound Toolspace authority.
- ba78c88: Expose the durable host-export pump through a lightweight `@opengeni/worker-bundle/host-export` subpath so embedded API processes can project events and usage without loading Temporal's native worker runtime.
- d249403: Allow embedding hosts to preallocate a session UUID before OpenGeni admits the
  initial turn. Session creation preserves idempotent replays of the same UUID and
  returns a conflict for UUID reuse or an idempotency replay that changes identity.
  The additive create response also returns `initialTurnId`, so an embedding host
  can correlate a preallocated host run without misusing the nullable
  `activeTurnId` execution pointer.
- 94f2580: Keep sandbox Toolspace and Code Mode available during unbounded turns by
  proactively re-signing the session-bound delegated bearer and atomically
  replacing its off-manifest token file on managed and connected-machine backends.
- 5529945: Support Temporal Cloud and secured external Temporal endpoints across every API
  and worker connection. API-key authentication enables TLS automatically, while
  optional server-auth TLS, SNI override, custom root CA, and paired mTLS
  certificate settings share one validated connection policy.
- 4498714: Declare the externalized GitHub and agent-protocol packages required by the published worker bundle.
- Updated dependencies [3a2258b]
- Updated dependencies [1fcd83d]
- Updated dependencies [32011f1]
- Updated dependencies [3983021]
- Updated dependencies [4401ce7]
- Updated dependencies [c389adc]
- Updated dependencies [1f9305b]
- Updated dependencies [8c66185]
- Updated dependencies [3ce795b]
- Updated dependencies [334b63f]
- Updated dependencies [d249403]
- Updated dependencies [a11a7fc]
- Updated dependencies [94f2580]
- Updated dependencies [b9d6e58]
- Updated dependencies [44ff327]
- Updated dependencies [dda6398]
- Updated dependencies [5529945]
- Updated dependencies [e8ca4f6]
- Updated dependencies [736f4fe]
  - @opengeni/core@0.6.0
  - @opengeni/contracts@0.13.0
  - @opengeni/runtime@0.9.0
  - @opengeni/config@0.6.0
  - @opengeni/db@0.9.0
  - @opengeni/documents@0.2.16
  - @opengeni/events@0.3.7
  - @opengeni/github@0.3.1
  - @opengeni/storage@0.2.13

## 0.7.8

### Patch Changes

- 77d65f9: Use one canonical lock order for session-event persistence and retry only idempotent database transactions after deadlock or serialization failures, including generic event appends and operation-keyed Agent commands.
- Bound model-facing tool output, complete input accounting, compact session discovery,
  event and realtime projections, authorized evidence retrieval, and compaction failure
  convergence with explicit truncation and loss metadata throughout the output lifecycle.
  Session event `latest` lookups are now class-exclusive across REST, MCP, and SDK clients.
  Updated-order session discovery now uses a transactional workspace activity-revision fence,
  and the workspace-control bounds migration rewrites only historical cap violations.
- dbb6232: Support linking an existing GitHub App installation to multiple OpenGeni workspaces with independent repository allowlists.

  - Discover installations through GitHub App user OAuth, require repository-level administrator permission, and configure the OAuth callback in generated App manifests.
  - Persist workspace-scoped installation bindings and repository selections while retaining legacy `all` bindings for compatibility.
  - Enforce the current binding during repository listing, session admission, MCP token minting, and GitHub-authenticated worker turn startup.
  - Add SDK and web controls to link, rescope, and unlink a workspace without uninstalling the GitHub App or affecting another workspace.

- 3e65c23: Keep deterministic Codex subscription sharding sticky through 99% usage and
  rotate only after actual exhaustion or a definitive provider refusal. Remove the
  configurable near-exhaustion cutoff so warning presentation cannot strand usable
  subscription allowance.
- Updated dependencies [77d65f9]
- Updated dependencies
- Updated dependencies [dbb6232]
- Updated dependencies [3e65c23]
  - @opengeni/db@0.8.0
  - @opengeni/core@0.5.0
  - @opengeni/codex@0.2.5
  - @opengeni/config@0.5.3
  - @opengeni/contracts@0.12.0
  - @opengeni/events@0.3.6
  - @opengeni/runtime@0.8.2
  - @opengeni/documents@0.2.15
  - @opengeni/storage@0.2.12

## 0.7.7

### Patch Changes

- 28290a0: Make context compaction and pending tool-call recovery converge without reactivating superseded history or repeating failed internal turns.
- Updated dependencies [28290a0]
- Updated dependencies [9a7dec2]
  - @opengeni/db@0.7.5
  - @opengeni/runtime@0.8.1
  - @opengeni/core@0.4.12
  - @opengeni/documents@0.2.14
  - @opengeni/events@0.3.5

## 0.7.6

### Patch Changes

- 14ce2e3: Bound model-facing textual tool output with Codex-compatible, replay-idempotent semantics, account
  for complete current model input, make compaction failure/progress transitions
  durable and convergent, and replace recursive session discovery with a compact
  paginated projection.
- ec0697a: Ship the production-hardened captured workspace workbench, physically verified Steer/Pause cancellation across cloud, local, and self-hosted model tools, pre-model preparation, sandbox provisioning, and lifecycle/setup commands, durable quiescence admission fencing, cancellation-aware SDK reads and turn cleanup, single-round-trip pruned workspace indexing, truthful shutdown states, a responsive and accessible review dock, Unicode coverage, and package-safe CSS/SSR integration.
- Updated dependencies [14ce2e3]
- Updated dependencies [053c5df]
- Updated dependencies [ec0697a]
  - @opengeni/codex@0.2.4
  - @opengeni/config@0.5.2
  - @opengeni/db@0.7.4
  - @opengeni/runtime@0.8.0
  - @opengeni/contracts@0.11.0
  - @opengeni/core@0.4.11
  - @opengeni/documents@0.2.13
  - @opengeni/storage@0.2.11
  - @opengeni/events@0.3.4

## 0.7.5

### Patch Changes

- b9dbb63: Keep failed-child result provenance owned by the atomic turn settlement. Worker activities now read and deliver the exact committed outbox row without rewriting its turn-scoped payload or lineage.
- Updated dependencies [b9dbb63]
  - @opengeni/db@0.7.3
  - @opengeni/core@0.4.10
  - @opengeni/documents@0.2.12
  - @opengeni/events@0.3.3

## 0.7.4

### Patch Changes

- 6882ff2: Reuse the failed turn identity across database and workflow child-terminal producers so one failure cannot enqueue two parent updates. Bind the Codex subscription client header and compaction documentation to latest stable Codex CLI 0.144.5.
- Updated dependencies [6882ff2]
  - @opengeni/codex@0.2.3
  - @opengeni/config@0.5.1
  - @opengeni/core@0.4.9
  - @opengeni/db@0.7.2
  - @opengeni/runtime@0.7.1
  - @opengeni/documents@0.2.11
  - @opengeni/storage@0.2.10
  - @opengeni/events@0.3.2

## 0.7.3

### Patch Changes

- ea52b39: Recover retryable provider failures as new fenced attempts of the same accepted turn, independent of goal state, while preserving durable tool history and pause controls.
- Updated dependencies [ea52b39]
  - @opengeni/db@0.7.1
  - @opengeni/core@0.4.8
  - @opengeni/documents@0.2.10
  - @opengeni/events@0.3.1

## 0.7.2

### Patch Changes

- 477b2bb: Add a "sharded" codex rotation strategy: session-sharded account affinity. Each session is assigned a deterministic HOME account (`hash(sessionId) % healthy-accounts`) at its first codex turn, written as a `policy` pin (a new `sessions.codex_pin_source` discriminator distinguishes it from a user's `manual` pin). A session stays on its one home account for prompt-cache warmth while load spreads ~1/N across the pool.

  Both rotation guards (proactive turn-start and reactive 429) now allow a `policy`-pinned session to rebalance when its account caps — never a `manual` pin, which stays sacred. A rebalance durably REWRITES the session pin (re-sharding over the healthy survivors so capped-account cohorts spread instead of re-concentrating on one failover) rather than moving only the workspace active pointer, because credential selection returns a pinned account with no exhaustion check.

  Pin lifecycle: a `manual` pin is honored under every strategy; a `policy` pin is meaningful only while the sharded policy is active. When a workspace runs a non-sharded strategy (or rotation is disabled), a leftover policy pin is ignored and lazily cleared on the session's next turn — so the session converges to the active strategy instead of idling on a capped ex-home. The strategy is selectable alongside `most_remaining`/`round_robin`/`drain_then_next` via the existing rotation-settings API; unpinned behavior under the other strategies is unchanged.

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

- b125213: Proactively renew GitHub, GitLab, and Azure DevOps credentials during multi-day managed-sandbox turns, atomically replacing stable token files without model action or manifest mutation.
- b804fd4: Add provider-neutral git credential contracts and runtime sandbox token-file seeding for GitHub, GitLab, and Azure DevOps. Sandboxes now provision `gh`, `glab`, and `az` wrappers that read current token files at invocation time without storing token values in manifests.
- 39dae14: Make prompt-cache efficiency measurable per model call. The worker now reads `cached_tokens` from the same usage frame that feeds input-token accounting and emits two provider-labelled Prometheus series: `opengeni_model_cached_tokens_total{provider}` (cumulative prompt tokens served from the provider's cache) and `opengeni_model_cache_hit_ratio{provider}` (per-call cached/prompt ratio, bucketed around the alerting threshold). A provider that does not report cached tokens records a real 0 ratio rather than nothing — "the cache did nothing" is the signal — and never a phantom counter increment. Labels stay bounded (provider only; never a session id or account).

  Each per-call `model call usage` log line gains two log-only research dimensions: `servingAccountHash` (an opaque, non-reversible tag for the serving codex credential — the credential row id hashed, never a token) and `accountChangedFromPrevCall` (whether the serving account changed versus the session's previous call — the account-rotation-cold-starts-the-cache hypothesis). These are log-only and never leak into the durable `agent.model.usage` event, which already carries `cachedTokens`. The non-codex credit-debit ledger record additionally carries `cachedTokens` (additive).

  A new starter alert `OpenGeniCodexPromptCacheHitRatioLow` fires when the codex-subscription cache-hit ratio p50 falls below 40% over 30m while codex calls are flowing (traffic-gated with the `or vector(0)` empty-vector guard, promtool-validated).

- 5942493: Repair missing file-upload usage records on idempotent finalize retries, reclaim abandoned direct-upload objects through a fenced Temporal cleanup schedule, and preserve accessible provider-backed image previews across reloads.
- a5f58f9: Make "stop" mean stop, and stop the child-completion flood from outrunning it.

  - **Stop drains the queue.** A non-steer interrupt now cancels the active turn AND all queued turns, emitting one `turn.queue_drained` summary event. Steer still promotes exactly one steered message.
  - **A user-paused goal is sacred.** A machine child-completion turn can no longer re-activate a goal the user paused (`goal_set` is refused for such callers), and the wake text drops the "resume it now" nudge when the manager's own goal is user-paused. The caller is classified by its own signed turn identity (a new `turnId` claim on the first-party MCP token), not the session's live active pointer — so the guard cannot be raced into refusing a legitimate human `goal_set`.
  - **Child-completion notifications coalesce.** N spawned workers reaching terminal states now fold into ONE queued digest turn (one model run) instead of N turns, so the flood can no longer outrun a human's stop button. Each worker still gets its own result card.
  - **Human messages preempt machine notifications.** A person's message jumps ahead of any queued child-completion notification turns (behind the running turn and earlier human turns) — it never waits behind a flood of "worker FAILED" notices.
  - **Child-completion suppression opt-in.** A new first-party `set_child_notifications_mode` tool lets a manager switch spawned-worker completions to `passive`: they appear as timeline cards only and never queue a turn or a model run. `digest` remains the default.
  - **Honest steering copy.** The composer no longer claims steer "injects this message now"; it cancels the current step and runs the message next while the goal continues, and the stop button says it clears queued messages and pauses the goal.

- 8fef500: Instrument the token-streaming pipeline with SLIs so "streaming is sluggish" resolves to a number and its layer is attributable. New worker Prometheus series: `opengeni_stream_ttft_seconds{provider}` (time from a model (re)start to its first streamed content delta, re-armed after every non-content event so a post-tool response measures the model's restart, not our tool time), `opengeni_stream_inter_delta_gap_seconds{provider,class}` (gap between consecutive same-class deltas, reset across boundaries), `opengeni_stream_batch_flush_events` + `opengeni_stream_batch_flush_duration_seconds` (the runtime batcher's coalescing shape), `opengeni_session_event_append_seconds` (durable DB write path) and `opengeni_session_event_publish_seconds` (best-effort NATS delivery path) split so a p99 climb points at Postgres vs. NATS, plus `opengeni_model_input_tokens{provider}` and `opengeni_context_compactions_total{trigger}` (the context-pressure pair that makes "compaction never firing while contexts run hot" queryable). All labels are bounded — never a session id or raw user-supplied model string. `appendAndPublishEvents` gains an optional timing observer (no new dependency on the observability package) and `createRuntimeBatcher` an optional `onFlush` hook; both fire on success and failure.
- 4fbd8a1: Treat transient upstream model-provider failures as retryable so a goal-bearing session recovers automatically instead of going terminal. A provider 5xx (500/502/503/529), a generic "server had a bad minute" body, or a dropped/again-able network connection (ECONNRESET/ETIMEDOUT/EAI_AGAIN/…) now classifies `retryable` and routes into the existing idle + goal-continuation path (auto-continue after the backpressure delay for goal-bearing sessions; wait for the next user message otherwise). Previously only 429/rate-limit and MCP-timeout were retryable, so a generic provider 5xx fell through to a hard `session.failed` that required a manual nudge — during an upstream provider degradation window this needlessly hard-failed a fleet of live sessions. HTTP status is authoritative (every 5xx retryable, 4xx still hard-fails); the ChatGPT/Codex usage-cap 429 stays non-retryable since a retry would just re-hit the cap.
- Updated dependencies [332ac15]
- Updated dependencies [ad4502a]
- Updated dependencies [ec508d4]
- Updated dependencies [58c78c6]
- Updated dependencies [477b2bb]
- Updated dependencies [477b2bb]
- Updated dependencies [04d7595]
- Updated dependencies [0805620]
- Updated dependencies [1132866]
- Updated dependencies [faf1487]
- Updated dependencies [13d0889]
- Updated dependencies [832f84c]
- Updated dependencies [b125213]
- Updated dependencies [b804fd4]
- Updated dependencies [37ade2c]
- Updated dependencies [4a25bfc]
- Updated dependencies [4a25bfc]
- Updated dependencies [3148404]
- Updated dependencies [a0cb58f]
- Updated dependencies [e4d3569]
- Updated dependencies [63f9113]
- Updated dependencies [f4a25d9]
- Updated dependencies [810542f]
- Updated dependencies [5942493]
- Updated dependencies [726cf2c]
- Updated dependencies [0f10413]
- Updated dependencies [3148404]
- Updated dependencies [1d57c33]
- Updated dependencies [a5f58f9]
- Updated dependencies [8fef500]
- Updated dependencies [27a114c]
- Updated dependencies [9d4283d]
  - @opengeni/core@0.4.7
  - @opengeni/db@0.7.0
  - @opengeni/config@0.5.0
  - @opengeni/runtime@0.7.0
  - @opengeni/codex@0.2.2
  - @opengeni/contracts@0.10.0
  - @opengeni/documents@0.2.9
  - @opengeni/events@0.3.0
  - @opengeni/storage@0.2.9

## 0.7.1

### Patch Changes

- ac924ca: Fix Modal private-registry sandbox image handling for embedded deployments and republish the observability API surface.

  Modal registry Secrets are resolved through the authenticated OpenGeni Modal client, and Modal private-registry images are now warmed at turn time for pack-scoped sandbox images, not only at worker boot for the deployment-global image ref.

  `@opengeni/observability` is minor-bumped so the already-source-shipped `setGauge`, `incrementCounter`, `observeHistogram`, and `debug` methods are available to external consumers. The published direct dependents are patch-bumped so their 0.x caret ranges resolve to the new observability minor in a coherent install.

- Updated dependencies [ac924ca]
  - @opengeni/observability@0.3.0
  - @opengeni/runtime@0.6.1
  - @opengeni/core@0.4.6

## 0.7.0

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

### Patch Changes

- Updated dependencies [1e7a243]
  - @opengeni/config@0.4.0
  - @opengeni/runtime@0.6.0
  - @opengeni/core@0.4.5
  - @opengeni/db@0.6.1
  - @opengeni/documents@0.2.8
  - @opengeni/storage@0.2.8
  - @opengeni/events@0.2.8

## 0.6.0

### Minor Changes

- b34b912: Toolspace: selfhosted parity + generic programmatic-calling agent instructions.

  Connected-machine (selfhosted) turns now receive the toolspace token like every other backend. The git-token skip does not transfer: the platform GitHub token is inert on a user machine, but the toolspace token is the machine's only path to programmatic tool calling. It is safe to deliver because it grants no more than the machine owner's own authority — `toolspace:call` only, bound to its own session, turn TTL, budgeted, approval-tools excluded. Delivery mirrors the docker path: the token is seeded to `$OPENGENI_TOOLSPACE_TOKEN_FILE` over the machine's exec channel, off-manifest, targeting the public sandbox-routable API URL; the platform setup hooks (repository clone, az login) still never run against the user's machine.

  When a toolspace token is minted for a turn (feature enabled, any backend), the agent's composed instructions carry a short, generic substrate note: every MCP tool is also callable programmatically from the sandbox via `ogtool` (or MCP JSON-RPC to `$OPENGENI_TOOLSPACE_URL` with the bearer from `$OPENGENI_TOOLSPACE_TOKEN_FILE`), prefer programmatic calls for loops/polling/bulk filtering because those results do not consume model context, and approval-required tools must still be invoked normally. The note composes after the workspace persona + CORE but before the per-session instructions. The `@opengeni/core` and `@opengeni/api-router` bumps are the dependent-closure patch for the runtime minor.

### Patch Changes

- Updated dependencies [b34b912]
  - @opengeni/runtime@0.5.0
  - @opengeni/core@0.4.4

## 0.5.0

### Minor Changes

- 602db89: Add Toolspace programmatic tool access for sandboxes.

  The new `toolspace:call` permission is an explicit, session-bound delegated grant for sandbox code. When `OPENGENI_TOOLSPACE_ENABLED=true`, worker turns mint a narrow `ogd_` token to a sandbox token file and expose `OPENGENI_TOOLSPACE_URL`; the first-party MCP route uses that token to compose the session's safe first-party, capability-backed, and per-session MCP tools, with approval-required tools denied as MCP `isError` results.

### Patch Changes

- Updated dependencies [602db89]
  - @opengeni/contracts@0.9.0
  - @opengeni/config@0.3.0
  - @opengeni/db@0.6.0
  - @opengeni/runtime@0.4.0
  - @opengeni/core@0.4.3
  - @opengeni/documents@0.2.7
  - @opengeni/events@0.2.7
  - @opengeni/storage@0.2.7

## 0.4.2

### Patch Changes

- Updated dependencies [7bfe593]
- Updated dependencies [550b055]
- Updated dependencies [db468cc]
  - @opengeni/contracts@0.8.0
  - @opengeni/db@0.5.0
  - @opengeni/events@0.2.6
  - @opengeni/config@0.2.6
  - @opengeni/documents@0.2.6
  - @opengeni/runtime@0.3.2
  - @opengeni/storage@0.2.6

## 0.4.1

### Patch Changes

- Updated dependencies [5ca067f]
  - @opengeni/contracts@0.7.0
  - @opengeni/config@0.2.5
  - @opengeni/db@0.4.1
  - @opengeni/documents@0.2.5
  - @opengeni/events@0.2.5
  - @opengeni/runtime@0.3.1
  - @opengeni/storage@0.2.5

## 0.4.0

### Minor Changes

- e513236: Add an optional per-session `instructions` field to `CreateSessionRequest`: a first-class, system-level agent persona lever composed AFTER the per-workspace `agentInstructions` (session-specific last, non-bypassable CORE preserved). It is org-visible session metadata (returned on the session record) but is never emitted as a timeline event, so hosts can deliver per-agent-type prompts without leaking prompt content into the user-visible timeline or weakening instruction authority. Absent ⇒ byte-identical to today's composition.

### Patch Changes

- Updated dependencies [dbe3a19]
- Updated dependencies [3c223ca]
- Updated dependencies [e513236]
  - @opengeni/config@0.2.4
  - @opengeni/runtime@0.3.0
  - @opengeni/contracts@0.6.0
  - @opengeni/db@0.4.0
  - @opengeni/documents@0.2.4
  - @opengeni/storage@0.2.4
  - @opengeni/events@0.2.4

## 0.3.0

### Minor Changes

- 15deca0: Add per-session third-party MCP servers with write-only encrypted headers, metadata-only responses/events, `mcp_servers:attach` permission gating, and per-message credential rotation.

### Patch Changes

- Updated dependencies [15deca0]
  - @opengeni/contracts@0.5.0
  - @opengeni/db@0.3.0
  - @opengeni/config@0.2.3
  - @opengeni/documents@0.2.3
  - @opengeni/events@0.2.3
  - @opengeni/runtime@0.2.3
  - @opengeni/storage@0.2.3

## 0.2.3

### Patch Changes

- 711edc6: `createOpenGeniWorker` accepts an optional `workflowsPath` so embedded hosts can point Temporal's workflow bundler at a relocated copy of `workflows.ts` — the in-package default under `node_modules` is not transpiled by Temporal's webpack. Standalone behavior is unchanged when unset.

## 0.2.2

### Patch Changes

- 5962dd0: Republish the closure so published manifests reference `@opengeni/contracts@^0.4.0`. The previous `^0.3.0` ranges exclude 0.4.0 under 0.x caret semantics, causing consumers to nest a stale contracts copy that lacks the current export surface.
- Updated dependencies [5962dd0]
  - @opengeni/codex@0.2.1
  - @opengeni/config@0.2.2
  - @opengeni/db@0.2.2
  - @opengeni/documents@0.2.2
  - @opengeni/events@0.2.2
  - @opengeni/observability@0.2.1
  - @opengeni/runtime@0.2.2
  - @opengeni/storage@0.2.2

## 0.2.1

### Patch Changes

- Updated dependencies [548e307]
  - @opengeni/contracts@0.4.0
  - @opengeni/config@0.2.1
  - @opengeni/db@0.2.1
  - @opengeni/documents@0.2.1
  - @opengeni/events@0.2.1
  - @opengeni/runtime@0.2.1
  - @opengeni/storage@0.2.1

## 0.2.0

### Minor Changes

- 2170732: Publish the full Stage C `@opengeni/*` runtime closure to npm so external hosts can consume OpenGeni from published packages instead of vendored workspace tarballs.

  The release pipeline now builds every publishable package, rewrites every published `workspace:*` dependency to a concrete semver range, rewrites source entry points to dist entry points for every publishable package, and leaves only leaf-only non-runtime packages ignored.

### Patch Changes

- Updated dependencies [2170732]
  - @opengeni/codex@0.2.0
  - @opengeni/config@0.2.0
  - @opengeni/db@0.2.0
  - @opengeni/documents@0.2.0
  - @opengeni/events@0.2.0
  - @opengeni/observability@0.2.0
  - @opengeni/runtime@0.2.0
  - @opengeni/storage@0.2.0
